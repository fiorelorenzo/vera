// `assistant doctor --tenant <id> [--json] [--compose <path>] [--offline]` (LOR-373). Ten
// independent checks, none of which restarts or writes anything, plus one report:
//   (a) the tenants submodule and this tenant id resolve at all (via resolveTenant, same as
//       every other command);
//   (b) the tenant loads and validates (also resolveTenant);
//   (c) per server with header auth AND a `healthcheck` (LOR-375's four lines on the tenant
//       file): the credential's env var is non-empty in the running container, AND one real
//       `tools/call` against the server directly from the host succeeds. A header-auth server
//       with no `healthcheck` yet, or an oauth/none-auth server, is reported `skipped`, never a
//       false "pass" from a check that only proves half of what SEN-63 needs (see
//       mcp-probe.mjs's own header on why the initialize banner alone proves nothing);
//       LOR-511 extends (c): a server that also sets `gateUnclassified` (LOR-510) is then asked
//       for `tools/list`, and its row fails naming every advertised tool that `readTools`,
//       `writeTools` and `approval` all leave unclassified;
//   (d) the head's public hostname answers 200 within 10s (through the proxy or the tunnel container);
//   (e) every compose service this tenant's features enable runs and is healthy, and the install's own containers are the ones the project says;
//   (f) when `features.meilisearch` is on, the compose service's own healthcheck reports
//       "healthy" (LOR-401). Meilisearch has no MCP server, so (c) never sees it; this reads `docker compose ps`'s own health verdict
//       rather than calling the container itself, since it publishes no host port on purpose
//       (7700 answers only on the compose network) and doctor never writes anything, so it
//       never seeds a document to prove search end to end the way a human verifying this by
//       hand does;
//   (f2) when `features.subscriptionProxy` is on, the proxy container runs, answers the management key on loopback (no account is a pass) and answers on
//       no other interface (docs/servers/subscription-proxy.md);
//   (h) bedrock only: no `AWS_ACCESS_KEY_ID` anywhere a rendered env or credential ref could
//       carry one (LOR-414) - bedrock's own credential is always the instance role;
//   (i) when `features.escalation` is on, the escalation service reports no gate that has been
//       failing to deliver for over a minute (LOR-493, LOR-585): an active unit says nothing about
//       whether a handoff link or a confirmation reaches his phone, and a push no device took
//       (no subscription recorded, every one refused) is a gate nobody can answer.
// Plus, ahead of all nine, one "feature <name>: skipped (feature disabled)" line per `features`
// flag that is off (LOR-397, `planFeatureChecks`): pure, no docker/network call, so it
// runs even against a tenant with no live deployment at all.
// Exits 1 if anything actually failed (not "skipped"); resolveTenant's own CliError (exit 2)
// covers the three absent-submodule states from docs/tenants.md.
// `--offline` (LOR-408) replaces (c)/(d)/(e)/(f) and the openid check with "skipped (offline)",
// for a tenant with no live deployment at all to point at yet (a fresh install not stood
// up, a domain that does not resolve): without it, every one of those five real checks fails
// outright rather than reporting the honest "nothing to check yet" a brand-new tenant needs.
// `(a)`/`(b)` and `planFeatureChecks` stay real either way; neither ever touches the network.
import { clientsDir as installClientsDir, subscriptionProxyPort } from "@assistant/core/install.mjs";
import { DEFAULT_SUBSCRIPTION_PROXY_PORT, ProxyError, createProxyClient, readManagementKey, subscriptionProxyUrl } from "@assistant/core/subscription-proxy.mjs";
import { existsSync, readFileSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { renderEnv, CREDENTIAL_ENV_ALIASES, resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { credentialAad, readCredential } from "@assistant/core/vault.mjs";
import { FEATURE_KEYS } from "@assistant/core/tenant.mjs";
import { providerOfKind } from "@assistant/core/model-providers.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { probeHealthcheck, listTools } from "./mcp-probe.mjs";
import { unclassifiedTools } from "@assistant/core/tool-pattern.mjs";
import { checkOpenHandoffs } from "./doctor-handoffs.mjs";
import { checkAccess, operatorIdentity } from "./doctor-access.mjs";
import { identityServers } from "@assistant/core/access-export.mjs";
import { IDENTITY_HEADER } from "@assistant/core/identity.mjs";
import { checkComposeServices, checkIngress, expectedServices } from "@assistant/install/doctor-compose.mjs";
import { checkSocketPaths } from "@assistant/install/doctor-sockets.mjs";
import { installEnvFile } from "@assistant/core/install.mjs";
import { checkInstallReach } from "@assistant/core/install-reach.mjs";

/**
 * The compose file a command asks about: the one passed with `--compose`, else the product's own `deploy/compose/compose.yml` (under
 * `ASSISTANT_REPO_ROOT`, which names the product tree the install's mounts come from, else the running CLI's own tree). The install's
 * own `--project-directory` and `--env-file` go with it at each call (`composeBase` here, `up.mjs` and `doctor-compose.mjs` for theirs).
 */
export function composeFileFor({ repoRoot, compose, env = process.env } = {}) {
  return compose ?? join(env.ASSISTANT_REPO_ROOT ?? repoRoot, "deploy", "compose", "compose.yml");
}
const TUNNEL_TIMEOUT_MS = 10000;

/** Pure, no docker/network call: one line per `features` flag that is off (LOR-397), so a
 * caller (or a test, or `doctor --json`) can see which checks below were skipped
 * without a running deployment. A flag that is on produces no line here;
 * its own real check runs through the servers/units below instead. A browser with no `containerBrowser` block never gets this far: the tenant file does not load. */
export function planFeatureChecks(tenant) {
  return FEATURE_KEYS.filter((name) => !tenant.features[name]).map((name) => ({
    name,
    status: "skipped",
    reason: "feature disabled",
  }));
}

/**
 * `docker compose -f <compose>` and, when the tenant has a rendered `compose.env`, the project's own directory and interpolation file (LOR-641): a compose file kept apart
 * from its `.env`, as the install's is, is asked the way `up` asks it. Without them compose cannot interpolate the file (`ASSISTANT_DATA` is required) and fails
 * for every service, which a caller reads as "the container is not running" (LOR-768: the `subscription-proxy` row failed on an install whose proxy was up).
 */
function composeBase(compose, tenantId) {
  const state = tenantId ? join(homedir(), ".local", "state", "assistant", tenantId) : null;
  const project = state && existsSync(join(state, "compose.env")) ? ["--project-directory", state, "--env-file", join(state, "compose.env")] : [];
  return ["compose", "-f", compose, ...project];
}

const execFileAsync = promisify(execFile);

/** `docker <args>` without holding the event loop; its stdin is closed at once, as `spawnSync` left it, since `compose exec` reads it. */
function dockerAsync(args) {
  const run = execFileAsync("docker", args, { encoding: "utf8" });
  run.child.stdin?.end();
  return run;
}

/**
 * The head a check reads the environment of: the next head while an update has one running (it is the release being checked, and on an installation with no door the
 * head that was running has stopped to give up its port), else the head.
 */
async function headServiceOf(compose, tenantId) {
  try {
    const { stdout } = await dockerAsync([...composeBase(compose, tenantId), "--profile", "head-next", "ps", "--status", "running", "-q", "api-next"]);
    return stdout.trim() !== "" ? { flags: ["--profile", "head-next"], service: "api-next" } : { flags: [], service: "api" };
  } catch {
    return { flags: [], service: "api" };
  }
}

// What the shell in the head answers when the variable is empty or unset: its own status, so that `docker compose` failing (the head not running, exit 1) is not read as a missing credential.
const UNSET_STATUS = 3;

/** `docker compose exec -T <head> sh -c 'test -n "$VAR" || exit 3'`, names only: the shell in the head's container expands the variable, and neither it nor its value
 * ever comes back: only whether the container's own environment has one. Never blocks the event loop (see `checkServers`). */
async function checkEnvVar({ compose, ref, tenantId, head }) {
  // The name goes into a shell command, so a name that is not a plain variable name is refused rather than quoted.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) return { present: false, reason: `the credential name "${ref}" is not an environment variable name` };
  const { flags, service } = head ?? (await headServiceOf(compose, tenantId));
  try {
    await dockerAsync([...composeBase(compose, tenantId), ...flags, "exec", "-T", service, "sh", "-c", `test -n "$${ref}" || exit ${UNSET_STATUS}`]);
    return { present: true };
  } catch (err) {
    if (err.code === UNSET_STATUS) return { present: false, reason: `${ref} is empty or unset in the running container` };
    // Any other status, or none (ENOENT, a signal), is that the head could not be asked, which is not a verdict on the credential.
    const why = String(err.stderr ?? "").trim().split("\n")[0].slice(0, 200) || err.message;
    return { present: false, reason: `docker compose exec failed: ${why}` };
  }
}

/**
 * The environment check one doctor run hands to its servers: the head is looked up once, and the asks to the head go one at a time, so a tenant of forty
 * servers does not start forty `docker compose` processes at once on a small machine.
 */
export function makeEnvVarCheck({ compose, tenantId }) {
  let head;
  let queue = Promise.resolve();
  return ({ ref }) => {
    const turn = queue.then(async () => {
      head ??= await headServiceOf(compose, tenantId);
      return checkEnvVar({ compose, ref, tenantId, head });
    });
    queue = turn.catch(() => {});
    return turn;
  };
}

/**
 * One server's verdict. `checkEnvVarFn` is injectable so a test can exercise the credential-file
 * and real-call logic below without a running container (see cli.test.mjs); production callers
 * never pass it and get the real docker check.
 *
 * @returns {Promise<{ name: string, status: "pass"|"fail"|"skipped", reason?: string }>}
 */
export async function checkServer({ server, tenant, clientsDir, compose, checkEnvVarFn = checkEnvVar, probeTimeoutMs }) {
  // LOR-766: a Google account the install hosts answers with no credential of the head's (it is pinned to one account, on loopback). What doctor can prove from the host is that
  // the process answers the protocol and lists its tools; a call needs the account's own sign-in, and a sign-in is the person's to make, so it is not made here.
  if (server.hosted?.kind === "google-workspace") {
    const listed = await listTools({ url: server.transport.url, headers: {}, timeoutMs: probeTimeoutMs });
    return listed.ok
      ? { name: server.name, status: "pass", reason: `answers tools/list, ${listed.tools.length} tools (a call needs the account's own sign-in, which doctor does not make)` }
      : { name: server.name, status: "fail", reason: listed.reason };
  }
  if (server.auth.kind !== "header") {
    // LOR-412: a declared `healthcheck` on an OAuth server is NOT a dead field - it names
    // the real `tools/call` that proves this server (the same rule SEN-63 states: the
    // `Initialized` banner proves nothing). What doctor cannot do from the host is run it:
    // the token lives in Mongo under a user id, encrypted, and doctor logs in as nobody.
    // Say so, so a reader of `doctor --json` sees the reason, not just a bare kind.
    const why = server.healthcheck
      ? `${server.auth.kind}: doctor cannot call \`${server.healthcheck.tool}\` from the host, the per-user token lives in Mongo`
      : server.auth.kind;
    return { name: server.name, status: "skipped", reason: why };
  }
  if (!server.healthcheck) return { name: server.name, status: "skipped", reason: "no healthcheck" };

  const envCheck = await checkEnvVarFn({ compose, ref: server.auth.ref, tenantId: tenant.id });
  if (!envCheck.present) return { name: server.name, status: "fail", reason: envCheck.reason };

  if (server.transport.kind !== "streamable-http") {
    return { name: server.name, status: "skipped", reason: `a direct call needs streamable-http, not "${server.transport.kind}"` };
  }

  const credentialValue = tenant.credentials[server.auth.ref];
  const path = resolveCredentialPath(clientsDir, tenant, credentialValue);
  let value;
  try {
    // A key typed in the head is stored sealed: read it through the vault, as the render does, so the server gets the value and not the envelope.
    value = readCredential(path, { aad: credentialAad(tenant.id, server.auth.ref) }).trim();
  } catch (err) {
    return { name: server.name, status: "fail", reason: `credential file unreadable (${err.code ?? err.message})` };
  }

  // With several users the servers that keep a person's records (dispatch, watch, pages, artifacts) refuse a call that names
  // none: the probe is made as the owner, the operator of this host, with the identity the key it holds signs.
  const audience = identityServers(tenant)[server.name];
  const person = audience ? operatorIdentity(tenant, audience) : null;
  const headers = { [server.auth.header]: `${server.auth.scheme} ${value}`, ...(person ? { [IDENTITY_HEADER]: person } : {}) };
  const probe = await probeHealthcheck({ url: server.transport.url, headers, healthcheck: server.healthcheck, timeoutMs: probeTimeoutMs });
  if (!probe.pass || !server.gateUnclassified) return { name: server.name, status: probe.pass ? "pass" : "fail", reason: probe.reason };

  // LOR-511: the server is up and the credential is good; now ask what it advertises. Only a
  // server that opted into LOR-510's gate is held to "every tool is classified": for every
  // other server the unlisted tools are the bypass default the tenant chose, not an omission.
  const listed = await listTools({ url: server.transport.url, headers, timeoutMs: probeTimeoutMs });
  if (!listed.ok) return { name: server.name, status: "fail", reason: listed.reason };
  const missing = unclassifiedTools(server, listed.tools);
  if (missing.length === 0) return { name: server.name, status: "pass", reason: `tools/call ok, ${listed.tools.length} tools classified` };
  const shown = missing.slice(0, 10).map((t) => (t.readOnlyHint ? `${t.name} (readOnlyHint, add to readTools)` : t.name));
  const more = missing.length > shown.length ? ` and ${missing.length - shown.length} more` : "";
  return {
    name: server.name,
    status: "fail",
    reason: `${server.name} advertises ${missing.length} unclassified tool${missing.length === 1 ? "" : "s"}: ${shown.join(", ")}${more}; add each to readTools or writeTools`,
  };
}

/**
 * Every server's verdict, in the tenant file's order, all asked side by side. Nothing a server's check does may block the event loop (a `spawnSync`, a
 * long synchronous read): the 10 s limit of each call (`PROBE_TIMEOUT_MS`) starts when its request is made, and a loop held longer than that by the
 * checks of the servers after it makes the timers fire before the answers already waiting in the sockets are read. The closing `doctor` of an install
 * did exactly that: the environment check ran two `docker compose` calls per header-auth server with `spawnSync`, about half a second for the pair, which
 * held the loop for 20 to 27 s on a tenant of forty servers, and the first rows (the hosted Google accounts and the servers after them) came out
 * `initialize: This operation was aborted` while the servers answered in milliseconds (LOR-798).
 *
 * @param {{ tenant: object, clientsDir: string, compose: string, checkEnvVarFn?: Function, probeTimeoutMs?: number }} args
 */
export function checkServers({ tenant, clientsDir, compose, checkEnvVarFn = makeEnvVarCheck({ compose, tenantId: tenant.id }), probeTimeoutMs }) {
  return Promise.all(tenant.servers.map((server) => checkServer({ server, tenant, clientsDir, compose, checkEnvVarFn, probeTimeoutMs })));
}

export async function checkTunnel(domain, timeoutMs = TUNNEL_TIMEOUT_MS, fetchFn = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://${domain}`, { signal: controller.signal });
    if (res.status !== 200) return { status: "fail", reason: `answered ${res.status}` };
    // A 200 alone proves nothing: on 2026-11-02 the door answered the public hostname with an empty 200 for an hour behind a passing row.
    const body = await res.text();
    return /<html/i.test(body) ? { status: "pass" } : { status: "fail", reason: `answered 200 with ${body.length === 0 ? "an empty body" : "no page"}: the head is not what answers` };
  } catch (err) {
    return { status: "fail", reason: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/** The box's own first non-loopback IPv4 address, or `null` if it has none (a container with
 * no interface but loopback, for instance): `checkSubscriptionProxy` has nothing to probe then, so
 * it skips rather than guessing at an address that was never reachable to begin with. */
function publicAddress() {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return null;
}

/** A bare TCP connect attempt, nothing more: `checkSubscriptionProxy` only cares whether something
 * answers, never what. */
function defaultPortProbe(address, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: address, port, timeout: timeoutMs });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

const OPENID_ISSUER = "https://accounts.google.com";

/**
 * google-sso only (LOR-400): fetches the issuer's own OIDC discovery document and reports its
 * `authorization_endpoint`. Not applicable to any other `auth.kind`, same "skipped, not
 * applicable" convention `checkServer` uses for a non-header-auth server. A network failure
 * skips rather than fails: the issuer is third-party infrastructure this deployment does not
 * control, unlike `checkTunnel`'s own domain.
 */
export async function checkOpenIdConfig(tenant, fetchFn = fetch) {
  if (tenant.auth.kind !== "google-sso") return { name: "openid", status: "skipped", reason: "auth.kind is not google-sso" };
  try {
    const res = await fetchFn(`${OPENID_ISSUER}/.well-known/openid-configuration`);
    if (!res.ok) return { name: "openid", status: "skipped", reason: `discovery document answered ${res.status}` };
    const config = await res.json();
    if (!config.authorization_endpoint) return { name: "openid", status: "skipped", reason: "discovery document has no authorization_endpoint" };
    return { name: "openid", status: "pass", reason: config.authorization_endpoint };
  } catch (err) {
    return { name: "openid", status: "skipped", reason: `openid-configuration unreachable: ${err.message}` };
  }
}

/** LOR-493: the escalation service being active proves nothing about whether its gates reach
 * the phone. Its anchor issue was archived once and every gate then failed to reach it for two
 * weeks behind a healthy unit. `/health` lists the gates that have been failing to deliver for
 * more than a minute (the push reached no device, or the service cannot route it); any
 * one of them is a route to his phone that does not work.
 * `fetchFn` is injectable, same shape as `checkOpenIdConfig`'s. */
export async function checkEscalationGates(tenant, fetchFn = fetch, port = Number(process.env.ESCALATION_PORT) || 8321) {
  const name = "escalation-gates";
  if (!tenant.features.escalation) return { name, status: "skipped", reason: "features.escalation is off" };
  let body;
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { name, status: "fail", reason: `health answered ${res.status}` };
    body = await res.json();
  } catch (e) {
    return { name, status: "fail", reason: `escalation service unreachable: ${e.message}` };
  }
  const stuck = body.stuckGates ?? [];
  if (stuck.length === 0) return { name, status: "pass" };
  const first = stuck[0];
  return { name, status: "fail", reason: `${stuck.length} gate(s) could not be delivered to his phone, oldest since ${first.since}: ${first.error}` };
}

/** LOR-497: `assistant-skills.service` being active proves neither that its repo reaches the
 * remote nor that every voice's agent carries a skill scope. `/status` answers both, to the same
 * bearer token the tool calls use. A push that failed, a working copy left dirty, a voice whose
 * agent id is unknown (its scope is never written, so it would see every skill) and a learner
 * that is not running on a tenant with a gateway are each a fail. `fetchFn` and `tokenFn` are
 * injectable, same shape as `checkEscalationGates`. */
export async function checkSkills(tenant, { clientsDir = installClientsDir(), fetchFn = fetch, tokenFn } = {}) {
  const name = "skills";
  if (!tenant.features.skills) return { name, status: "skipped", reason: "features.skills is off" };
  let token;
  try {
    token = (tokenFn ?? (() => readFileSync(resolveCredentialPath(clientsDir, tenant, tenant.credentials.SKILLS_API_KEY), "utf8")))().trim();
  } catch (e) {
    return { name, status: "fail", reason: `no SKILLS_API_KEY file to authenticate with (${e.code ?? e.message})` };
  }
  let body;
  try {
    const res = await fetchFn(`http://127.0.0.1:${tenant.skills.port}/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { name, status: "fail", reason: `status answered ${res.status}` };
    body = await res.json();
  } catch (e) {
    return { name, status: "fail", reason: `skills service unreachable: ${e.message}` };
  }
  // Git asking for a username means the service had no credential: on a compose install it has none of its own, only the GitHub App's token through Settings (LOR-907).
  const noCredential = (error) => (/could not read Username/i.test(String(error)) ? ` (the service holds no GitHub credential: ${tenant.features.settings ? "an administrator has to install the installation's GitHub app on" : "turn on features.settings, create the GitHub app and install it on"} ${tenant.skills.repo ?? "the skills repository"}, or give the box git credentials)` : "");
  if (body.repo?.lastPushOk === false) return { name, status: "fail", reason: `the skills repo cannot push: ${body.repo.lastPushError}${noCredential(body.repo.lastPushError)}` };
  if (body.repo?.lastPullError) return { name, status: "fail", reason: `the skills repo cannot pull: ${body.repo.lastPullError}${noCredential(body.repo.lastPullError)}` };
  if (body.repo?.dirty) return { name, status: "fail", reason: "the skills working copy has uncommitted changes" };
  const unscoped = tenant.voices.filter((v) => !(body.agents ?? []).includes(v.id)).map((v) => v.id);
  if (unscoped.length) return { name, status: "fail", reason: `no agent id known for voice(s) ${unscoped.join(", ")}, so their skill scope is never written (run \`assistant sync\`)` };
  // The last scope write itself, not just the ids it was given: an id that names no agent document,
  // or a Mongo that was down, leaves that voice on the head's default of every skill.
  if (!body.scope) return { name, status: "fail", reason: "the service has not written any agent scope yet" };
  if (body.scope.error) return { name, status: "fail", reason: `the last scope write failed: ${body.scope.error}` };
  if (body.scope.missing?.length) return { name, status: "fail", reason: `no agent document for voice(s) ${body.scope.missing.join(", ")}, so their skill scope is not written (stale agents.json? run \`assistant sync --write\`)` };
  if (tenant.models.services.skills && !body.learner) return { name, status: "fail", reason: "the learner is not running" };
  // LOR-920: every person's library parses, nothing is left at the learned top level, and the move into the libraries is complete or says what is not.
  const broken = body.libraries?.broken ?? [];
  if (broken.length) return { name, status: "fail", reason: `${broken.length} library skill(s) do not parse: ${broken.slice(0, 3).map((b) => `${b.key}/${b.name} (${b.error})`).join("; ")}${broken.length > 3 ? ` and ${broken.length - 3} more` : ""}` };
  if (body.repo?.count > 0) return { name, status: "fail", reason: `${body.repo.count} learned skill(s) are still at the top level of the skills repo, where nothing reads them (the migration into the libraries reports why: \`/status\`, migration.learned)` };
  const unfinished = migrationUnfinished(body.migration);
  if (unfinished) return { name, status: "fail", reason: unfinished };
  return { name, status: "pass" };
}

/** What the skills service's move into the libraries has not finished (LOR-920), in one sentence, or null when it is complete. */
function migrationUnfinished(migration) {
  if (!migration) return "the skills service reports no migration status, so it is older than the move into the libraries (update it)";
  if (migration.complete) return null;
  const parts = [];
  if (migration.error) parts.push(migration.error);
  const left = migration.learned?.remaining ?? [];
  if (left.length) parts.push(`learned skill(s) not moved: ${left.slice(0, 3).map((r) => `${r.name} (${r.reason})`).join("; ")}`);
  if (migration.database?.error) parts.push(migration.database.error);
  const skipped = migration.rules?.skipped ?? [];
  if (skipped.length) parts.push(`prompt file(s) not copied into the owner's rules: ${skipped.map((s) => `${s.file} (${s.reason})`).join("; ")}`);
  for (const [key, person] of Object.entries(migration.database?.people ?? {})) {
    if (person.complete) continue;
    const named = [...(person.missing ?? [])].slice(0, 3).join(", ");
    parts.push(`${key}: ${named ? `no library copy of ${named}` : "the copy is not finished"}${person.error ? ` (${person.error})` : ""}`);
  }
  return `the move into the libraries is not complete: ${parts.join("; ") || "see the skills service's /status, migration"}`;
}

/** `docker compose ps <service> --format json` prints one JSON row per container, either as a
 * bare object (the common case, exactly one match) or newline-delimited when more than one
 * matches; empty output (exit 0, nothing printed) is what a service that was never started
 * looks like, never an error. Returns the container's `Health` value, or `null` when nothing
 * matched. */
function composeServiceHealth(service, compose, tenantId) {
  const result = spawnSync("docker", [...composeBase(compose, tenantId), "ps", service, "--format", "json"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const text = (result.stdout || "").trim();
  if (!text) return null;
  const rows = text.startsWith("[") ? JSON.parse(text) : text.split("\n").map((line) => JSON.parse(line));
  return rows[0]?.Health ?? null;
}

function defaultMeilisearchPs(compose, tenantId) {
  return composeServiceHealth("meilisearch", compose, tenantId);
}

/** LOR-401: `meilisearch` has no MCP server (`checkServer` only ever sees `tenant.servers`) and
 * no entry in the install's service list (`expectedServices`) - this is its own real check, called only when the flag is
 * on (off is already the "feature meilisearch: skipped" line `planFeatureChecks` prints).
 * `psFn` is injectable so a test can exercise both verdicts without a running container (see
 * `checkServer`'s own `checkEnvVarFn` for the same shape); production callers never pass it. */
export function checkMeilisearch(compose, psFn = defaultMeilisearchPs, tenantId) {
  const health = psFn(compose, tenantId);
  if (health === null) return { name: "meilisearch", status: "fail", reason: "container not running" };
  return health === "healthy"
    ? { name: "meilisearch", status: "pass" }
    : { name: "meilisearch", status: "fail", reason: `container health is "${health}"` };
}

function defaultGwsPs(compose, tenantId) {
  return composeServiceHealth("gws", compose, tenantId);
}

/** LOR-411: the gws container's own real check, same shape as `checkMeilisearch`
 * above (no MCP-server-side probe: `checkServer` reports an oauth-user server
 * as `skipped (oauth-user)` because doctor holds no user token, so the compose health verdict
 * is the only thing here that proves the authorization server is actually up). Its gate is the
 * tenant's server list, not a `features` flag - the same condition render.mjs uses to add the
 * `gws` profile - so a tenant without an oauth-user server gets no row at all rather than a
 * false "container not running" fail. `psFn` is injectable for the same reason as above. */
export function checkGws(compose, psFn = defaultGwsPs, tenantId) {
  const health = psFn(compose, tenantId);
  if (health === null) return { name: "gws", status: "fail", reason: "container not running" };
  return health === "healthy"
    ? { name: "gws", status: "pass", reason: "authorization server answers its own healthcheck; per-user isolation is docs/servers/gws.md's runbook" }
    : { name: "gws", status: "fail", reason: `container health is "${health}"` };
}

/** The compose service's `{ state, health }` (`health` is "" when the image defines no healthcheck), or `null` when nothing matched. */
function composeServiceState(service, compose, tenantId) {
  const result = spawnSync("docker", [...composeBase(compose, tenantId), "ps", service, "--format", "json"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const text = (result.stdout || "").trim();
  if (!text) return null;
  const rows = text.startsWith("[") ? JSON.parse(text) : text.split("\n").map((line) => JSON.parse(line));
  return rows[0] ? { state: rows[0].State ?? "", health: rows[0].Health ?? "" } : null;
}

/**
 * `features.subscriptionProxy`: the container is running (and healthy, where the image says), the proxy answers on loopback to the
 * management key and lists its accounts (none is a pass: nobody has signed in yet), and nothing answers on the box's other
 * interface (the proxy holds every person's plan; the head and the host services are its only callers, over loopback).
 * `psFn`, `clientFn`, `probeFn` and `address` are injectable, like `checkGws`'s `psFn`.
 */
export async function checkSubscriptionProxy(tenant, { compose, clientsDir = installClientsDir(), psFn = composeServiceState, clientFn = createProxyClient, probeFn = defaultPortProbe, address = publicAddress(), port = subscriptionProxyPort() } = {}) {
  const name = "subscription-proxy";
  const fail = (reason) => ({ name, status: "fail", reason });
  const state = psFn("subscription-proxy", compose, tenant.id);
  if (state === null) return fail("container not running");
  if (state.state !== "running") return fail(`container state is "${state.state}"`);
  if (state.health !== "" && state.health !== "healthy") return fail(`container health is "${state.health}"`);
  const managementKey = readManagementKey(join(clientsDir, tenant.id));
  if (managementKey === null) return fail("no management key file under the credential root (run `assistant render`)");
  let accounts;
  try {
    accounts = await clientFn({ port, managementKey }).accounts();
  } catch (err) {
    return fail(`the management API on ${subscriptionProxyUrl(port)} fails: ${err instanceof ProxyError ? err.message : `unreachable (${err.message})`}`);
  }
  if (address && (await probeFn(address, port))) return fail(`port ${port} answers on ${address}: the proxy must bind loopback only`);
  return { name, status: "pass", reason: `${accounts.length} account(s) signed in${address ? "" : "; no other interface to probe"}` };
}

/**
 * LOR-766: every server of the tenant names an address or a path of the install, never of the box underneath. A box that is only Docker has no
 * `gws-personal.service` on a port, no `~/.config`, no package dropped into the head's volume, so a server naming one would fail at its first call with a connection refused or a
 * missing file; this fails first, with the server's name and what it names. Pure: it reads the tenant file and nothing else.
 */
export function checkInstallServers(tenant) {
  const found = checkInstallReach(tenant);
  if (found.length === 0) return [{ name: "install-servers", status: "pass", reason: `none of the ${tenant.servers.length} servers names a port or a path of the box` }];
  return found.map(({ server, reason }) => ({ name: server, status: "fail", reason }));
}

/**
 * Bedrock's own credential is always the EC2 instance role (LOR-398), never a file (LOR-414):
 * this fails loudly if a static key ever creeps back in, either as a `tenant.credentials` ref
 * name or as something `render-env.mjs`'s own env block would write, rather than trusting that
 * nobody re-adds one by hand later. Skipped for a tenant with no bedrock provider.
 */
export function checkNoStaticAwsKey(tenant) {
  if (providerOfKind(tenant, "bedrock") === undefined) return { name: "aws-static-key", status: "skipped", reason: "models.providers has no bedrock provider" };
  const refNames = new Set(Object.keys(tenant.credentials).map((ref) => CREDENTIAL_ENV_ALIASES[ref] ?? ref));
  if (refNames.has("AWS_ACCESS_KEY_ID")) {
    return { name: "aws-static-key", status: "fail", reason: "tenant.credentials names AWS_ACCESS_KEY_ID; bedrock must use the instance role" };
  }
  if (renderEnv(tenant).includes("AWS_ACCESS_KEY_ID")) {
    return { name: "aws-static-key", status: "fail", reason: "librechat.env would carry AWS_ACCESS_KEY_ID; bedrock must use the instance role" };
  }
  return { name: "aws-static-key", status: "pass" };
}

/**
 * @param {{ repoRoot: string, tenant: string, compose?: string, json?: boolean, offline?: boolean }} args
 * @param {(line: string) => void} [log]
 */
export async function runDoctor({ repoRoot, tenant: tenantId, compose: composeArg, json = false, offline = false }, log = console.log) {
  const { tenant, tenantDir: resolvedTenantDir } = resolveTenant(tenantId);
  const compose = composeFileFor({ repoRoot, compose: composeArg });
  const clientsDir = installClientsDir();

  const skip = (name) => ({ name, status: "skipped", reason: "offline" });
  const awsStaticKey = checkNoStaticAwsKey(tenant);

  const features = planFeatureChecks(tenant);
  const servers = offline
    ? tenant.servers.map((server) => skip(server.name))
    : await checkServers({ tenant, clientsDir, compose });
  // LOR-641: the public door is the proxy (or a tunnel container) and the services are containers.
  const where = { compose, repoRoot, tenantDir: resolvedTenantDir, clientsDir, installEnv: installEnvFile() };
  const tunnel = offline
    ? { status: "skipped", reason: "offline" }
    : await checkIngress(tenant, { publicFn: checkTunnel });
  const units = offline
    ? expectedServices(tenant, where).map((name) => skip(`assistant-${name}`))
    : checkComposeServices(tenant, where);
  const gates = offline ? skip("escalation-gates") : await checkEscalationGates(tenant);
  const handoffs = offline ? skip("open-handoffs") : await checkOpenHandoffs(tenant);
  // LOR-637: the identity key, and the dispatch server refusing a call that names no one.
  const access = [offline ? skip("access") : await checkAccess(tenant, { clientsDir })];
  // LOR-497: its own key, like `search`: the service being active proves nothing about whether
  // its repo pushes or whether every voice's agent carries a skill scope.
  const skills = tenant.features.skills ? [offline ? skip("skills") : await checkSkills(tenant, { clientsDir })] : [];
  const openid = offline ? skip("openid") : await checkOpenIdConfig(tenant);

  const search = tenant.features.meilisearch ? [offline ? skip("meilisearch") : checkMeilisearch(compose, undefined, tenant.id)] : [];
  // LOR-411: gated by the server list, not a feature flag (see `checkGws`). Its own key, not
  // folded into `search`: a different service with a different reason to exist.
  const gws = tenant.servers.some((server) => server.auth.kind === "oauth-user")
    ? [offline ? skip("gws") : checkGws(compose, undefined, tenant.id)]
    : [];
  const subscriptionProxy = tenant.features.subscriptionProxy ? [offline ? skip("subscription-proxy") : await checkSubscriptionProxy(tenant, { compose, clientsDir })] : [];
  const installServers = checkInstallServers(tenant);
  // LOR-816: the paths a host firewall cuts, each asked from inside a container, the way an agent and Hindsight reach it.
  const paths = offline ? [{ name: "paths", status: "skipped", reason: "offline" }] : await checkSocketPaths(tenant, { where });
  const anyFail = [...features, ...servers, tunnel, ...units, gates, handoffs, ...access, ...skills, ...search, ...gws, ...subscriptionProxy, ...installServers, ...paths, openid, awsStaticKey].some((c) => c.status === "fail");
  const report = { features, servers, tunnel: { name: tenant.domain, ...tunnel }, units, gates, handoffs, access, skills, search, gws, subscriptionProxy, installServers, paths, openid, awsStaticKey };
  if (json) {
    log(JSON.stringify(report, null, 2));
  } else {
    for (const f of features) log(`feature ${f.name}: ${f.status} (${f.reason})`);
    for (const s of servers) log(`server ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    log(`head https://${tenant.domain}: ${tunnel.status}${tunnel.reason ? ` (${tunnel.reason})` : ""}`);
    for (const u of units) log(`unit ${u.name}: ${u.status}${u.reason ? ` (${u.reason})` : ""}`);
    log(`gates ${gates.name}: ${gates.status}${gates.reason ? ` (${gates.reason})` : ""}`);
    log(`handoffs ${handoffs.name}: ${handoffs.status}${handoffs.reason ? ` (${handoffs.reason})` : ""}`);
    for (const a of access) log(`access ${a.name}: ${a.status}${a.reason ? ` (${a.reason})` : ""}`);
    for (const s of skills) log(`skills ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const s of search) log(`search ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const g of gws) log(`gws ${g.name}: ${g.status}${g.reason ? ` (${g.reason})` : ""}`);
    for (const p of subscriptionProxy) log(`subscription-proxy ${p.name}: ${p.status}${p.reason ? ` (${p.reason})` : ""}`);
    for (const s of installServers) log(`install-server ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const p of paths) log(`${p.name}: ${p.status}${p.reason ? ` (${p.reason})` : ""}`);
    log(`openid: ${openid.status}${openid.reason ? ` (${openid.reason})` : ""}`);
    log(`aws-static-key: ${awsStaticKey.status}${awsStaticKey.reason ? ` (${awsStaticKey.reason})` : ""}`);
  }

  return { report, exitCode: anyFail ? 1 : 0 };
}
