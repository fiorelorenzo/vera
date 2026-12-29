// `veractl doctor --tenant <id> [--json] [--compose <path>] [--offline]`. Ten
// independent checks, none of which restarts or writes anything, plus one report:
//   (a) the tenants submodule and this tenant id resolve at all (via resolveTenant, same as
//       every other command);
//   (b) the tenant loads and validates (also resolveTenant);
//   (c) per server with header auth AND a `healthcheck` (four lines on the tenant
//       file): the credential's env var is non-empty in the running container, AND one real
//       `tools/call` against the server directly from the host succeeds. A header-auth server
//       with no `healthcheck` yet, or an oauth/none-auth server, is reported `skipped`, never a
//       false "pass" from a check that only proves half of what doctor needs (see
//       mcp-probe.mjs's own header on why the initialize banner alone proves nothing);
//       A later check extends (c): a server that also sets `gateUnclassified` is then asked
//       for `tools/list`, and its row fails naming every advertised tool that `readTools`,
//       `writeTools` and `approval` all leave unclassified;
//   (d) the head's public hostname answers 200 within 10s (through the proxy);
//   (e) every compose service this tenant's features enable runs and is healthy, and the install's own containers are the ones the project says;
//   (f) when `features.meilisearch` is on, the compose service's own healthcheck reports
//       "healthy". Meilisearch has no MCP server, so (c) never sees it; this reads `docker compose ps`'s own health verdict
//       rather than calling the container itself, since it publishes no host port on purpose
//       (7700 answers only on the compose network) and doctor never writes anything, so it
//       never seeds a document to prove search end to end the way a human verifying this by
//       hand does;
//   (f2) when `features.subscriptionProxy` is on, the proxy container runs, answers the management key on loopback (no account is a pass) and answers on
//       no other interface (docs/operate/subscription-proxy.md);
//   (h) bedrock only: no AWS key anywhere a rendered env or credential ref could carry one - bedrock's own
//       credential is the instance role, or short-lived credentials made from an `aws` secret the provider names,
//       and that one is checked too (the value's shape, and the file the head reads not ended);
//   (h2) bedrock only: each of the provider's models answers one call of one token, with the caller STS names (`../../providers/bedrock-check.mjs`);
//   (i) when `features.escalation` is on, the escalation service reports no gate that has been
//       failing to deliver for over a minute: a running service says nothing about
//       whether a handoff link or a confirmation reaches his phone, and a push no device took
//       (no subscription recorded, every one refused) is a gate nobody can answer.
// Plus, ahead of all nine, one "feature <name>: skipped (feature disabled)" line per `features`
// flag that is off (`planFeatureChecks`): pure, no docker/network call, so it
// runs even against a tenant with no live deployment at all.
// Exits 1 if anything actually failed (not "skipped"); resolveTenant's own CliError (exit 2)
// covers the three absent-submodule states from docs/self-host/tenants.md.
// `--offline` replaces (c)/(d)/(e)/(f) and the openid check with "skipped (offline)",
// for a tenant with no live deployment at all to point at yet (a fresh install not stood
// up, a domain that does not resolve): without it, every one of those five real checks fails
// outright rather than reporting the honest "nothing to check yet" a brand-new tenant needs.
// `(a)`/`(b)` and `planFeatureChecks` stay real either way; neither ever touches the network.
import { ASKING_SERVICES, askedRefs } from "../../secrets/asked-names.mjs";
import { askKeyFile, brokerUrlFor, readBrokerKey } from "../../secrets/broker-key.mjs";
import { agentsModeAdvice, agentsModeLine, ownAgentsOn } from "../../shared/own-agents.mjs";
import { SKIPS_OWN_SCHEDULES, rollbackHoldsOwnAgents } from "../../install/update/way-back.mjs";
import { clientsDir as installClientsDir, subscriptionProxyPort } from "../../tenant/install.mjs";
import { DEFAULT_SUBSCRIPTION_PROXY_PORT, ProxyError, createProxyClient, readManagementKey, subscriptionProxyUrl } from "../../providers/subscription-proxy.mjs";
import { existsSync, readFileSync } from "node:fs";
import { checkMemoryDatabase } from "./doctor-memory.mjs";
import { composeVolumes } from "../../install/update/volume-labels.mjs";
import { defaultOutDir } from "./render.mjs";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { renderEnv, CREDENTIAL_ENV_ALIASES, resolveCredentialPath } from "../../render/render-env.mjs";
import { credentialAad, readCredential } from "../../secrets/vault.mjs";
import { FEATURE_KEYS } from "../../tenant/tenant.mjs";
import { checkOpenIdConfig } from "./doctor-openid.mjs";
import { checkSharePoint } from "./doctor-sharepoint.mjs";
import { credentialOf, providerOfKind } from "../../providers/model-providers.mjs";
import { usesOfRef } from "../../services/settings/catalog.mjs";
import { PASSING_FAILURES, checkBedrockModels } from "../../providers/bedrock-check.mjs";
import { attestedProviders } from "../../providers/residency.mjs";
import { BEDROCK_CREDENTIALS_FILE, FORBIDDEN_HEAD_AWS, bedrockCredentialRef, bedrockCredentialsDir } from "../../secrets/bedrock-credentials.mjs";
import { parseAwsSecret } from "../../secrets/aws-secret.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { probeHealthcheck, listTools } from "./mcp-probe.mjs";
import { isNoAnswer, isOutsideServer, probeServer, readOutages } from "./outside-servers.mjs";
import { toolPatternToRegex, unclassifiedTools } from "../../shared/tool-pattern.mjs";
import { chatRules } from "../../services/settings/connector-catalog/chat.mjs";
import { checkOpenHandoffs } from "./doctor-handoffs.mjs";
import { checkAccess } from "./doctor-access.mjs";
import { checkPeopleAddresses } from "./doctor-people.mjs";
import { checkTeamAccounts } from "./doctor-team-accounts.mjs";
import { checkRecordOwners } from "./doctor-owners.mjs";
import { serverProbeHeaders } from "./probe-headers.mjs";
import { checkSandboxRun } from "./doctor-sandbox.mjs";
import { checkDesktopRun } from "./doctor-desktop.mjs";
import { checkAppsHost, checkComposeServices, checkIngress, expectedServices } from "../../install/doctor-compose.mjs";
import { checkCode } from "../../install/doctor-code.mjs";
import { checkUnstampedRecords } from "../../install/update/migrations.mjs";
import { checkFileStorage } from "../../install/files-probe.mjs";
import { readActivatorStatus } from "../../install/lazy-services.mjs";
import { checkMetadataReach, checkSocketPaths } from "../../install/doctor-sockets.mjs";
import { currentRecord } from "../../install/update/state.mjs";
import { leftoverLocalAccounts, leftoverMessage } from "../../install/oidc-accounts.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { installEnvFile, loadInstallEnv } from "../../tenant/install.mjs";
import { checkInstallReach } from "../../tenant/install-reach.mjs";
import { liveServers } from "../../tenant/assignment-tools.mjs";

/**
 * The compose file a command asks about: the one passed with `--compose`, else the product's own `deploy/compose/compose.yml` (under
 * `VERA_REPO_ROOT`, which names the product tree the install's mounts come from, else the running CLI's own tree). The install's
 * own `--project-directory` and `--env-file` go with it at each call (`composeBase` here, `up.mjs` and `doctor-compose.mjs` for theirs).
 */
export function composeFileFor({ repoRoot, compose, env = process.env } = {}) {
  return compose ?? join(env.VERA_REPO_ROOT ?? repoRoot, "deploy", "compose", "compose.yml");
}
const DOOR_TIMEOUT_MS = 10000;

/** Pure, no docker/network call: one line per `features` flag that is off, so a
 * caller (or a test, or `doctor --json`) can see which checks below were skipped
 * without a running deployment. A flag that is on produces no line here;
 * its own real check runs through the servers/services below instead. A browser with no `containerBrowser` block never gets this far: the tenant file does not load. */
export function planFeatureChecks(tenant) {
  return FEATURE_KEYS.filter((name) => tenant.features[name] === false).map((name) => ({
    name,
    status: "skipped",
    reason: "feature disabled",
  }));
}

/**
 * `docker compose -f <compose>` and, when the tenant has a rendered `compose.env`, the project's own directory and interpolation file: a compose file kept apart
 * from its `.env`, as the install's is, is asked the way `up` asks it. Without them compose cannot interpolate the file (`VERA_DATA` is required) and fails
 * for every service, which a caller reads as "the container is not running" (the `subscription-proxy` row failed on an install whose proxy was up).
 */
function composeBase(compose, tenantId) {
  const state = tenantId ? join(homedir(), ".local", "state", "vera", tenantId) : null;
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
  // A Google account the install hosts answers with no credential of the head's (it is pinned to one account, on loopback). What doctor can prove from the host is that
  // the process answers the protocol and lists its tools; a call needs the account's own sign-in, and a sign-in is the person's to make, so it is not made here.
  if (server.hosted?.kind === "google-workspace") {
    const listed = await listTools({ url: server.transport.url, headers: {}, timeoutMs: probeTimeoutMs });
    return listed.ok
      ? { name: server.name, status: "pass", reason: `answers tools/list, ${listed.tools.length} tools (a call needs the account's own sign-in, which doctor does not make)` }
      : { name: server.name, status: "fail", reason: listed.reason, answer: listed };
  }
  if (server.auth.kind !== "header") {
    // A declared `healthcheck` on an OAuth server is NOT a dead field - it names
    // the real `tools/call` that proves this server (the same rule: the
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

  // With several users the servers that keep a person's records refuse a call that names none: the probe is made as the owner (see `serverProbeHeaders`).
  const prepared = serverProbeHeaders({ server, tenant, clientsDir });
  if (prepared.error) return { name: server.name, status: "fail", reason: prepared.error };
  const { headers } = prepared;
  const probe = await probeHealthcheck({ url: server.transport.url, headers, healthcheck: server.healthcheck, timeoutMs: probeTimeoutMs });
  if (!probe.pass) return { name: server.name, status: "fail", reason: probe.reason, answer: probe };
  if (!server.gateUnclassified) return { name: server.name, status: "pass", reason: probe.reason };

  // The server is up and the credential is good; now ask what it advertises. Only a
  // server that opted into `gateUnclassified` is held to "every tool is classified": for every
  // other server the unlisted tools are the bypass default the tenant chose, not an omission.
  const listed = await listTools({ url: server.transport.url, headers, timeoutMs: probeTimeoutMs });
  if (!listed.ok) return { name: server.name, status: "fail", reason: listed.reason, answer: listed };
  // What the product knows of the connector classifies too (`connector-catalog/chat.mjs`), and a believed server's read-only tools run.
  const known = chatRules(server);
  const covered = (tool) =>
    known !== undefined &&
    (known.reads.includes(tool.name) ||
      [...known.readCalls, ...known.writeCalls].some((rule) => rule.tools.includes(tool.name)) ||
      (known.hinted && tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true && !known.except.some((name) => toolPatternToRegex(name).test(tool.name))));
  const missing = unclassifiedTools(server, listed.tools.filter((tool) => !covered(tool)));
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
 * `initialize: This operation was aborted` while the servers answered in milliseconds.
 *
 * @param {{ tenant: object, clientsDir: string, compose: string, checkEnvVarFn?: Function, probeTimeoutMs?: number, stateDir?: string }} args
 */
export function checkServers({ tenant, clientsDir, compose, checkEnvVarFn = makeEnvVarCheck({ compose, tenantId: tenant.id }), probeTimeoutMs, stateDir = defaultOutDir(tenant.id) }) {
  const { down } = readOutages(stateDir);
  return Promise.all(liveServers(tenant).map(async (server) => {
    const row = await checkServer({ server, tenant, clientsDir, compose, checkEnvVarFn, probeTimeoutMs });
    return judgeOutage(row, { server, tenant, clientsDir, recorded: down[server.name], probeTimeoutMs });
  }));
}

/**
 * A server outside the installation that does not answer is a warning, never a failure: nothing of the installation is undone for it
 * (`outside-servers.mjs`). A refusal of our key stays a failure and says so, and so does a fault found before the server was called (a key
 * missing here). `answer` is what the server did to the call that failed; `recorded` what the last sync wrote of it.
 */
async function judgeOutage({ answer, ...row }, { server, tenant, clientsDir, recorded, probeTimeoutMs }) {
  if (!isOutsideServer(server, tenant) || (row.status === "fail" && !answer) || (row.status !== "fail" && !recorded)) return row;
  const silent = (reason) => ({ name: server.name, status: "warn", reason: `does not answer${recorded ? ` since ${recorded.since}` : ""} (${reason}). It is outside the installation: the agents keep the tools they had of it` });
  if (answer && isNoAnswer(answer)) return silent(answer.status ? `it answers HTTP ${answer.status}` : row.reason);
  const verdict = await probeServer(server, tenant, clientsDir, { timeoutMs: probeTimeoutMs });
  if (verdict.state === "down") return silent(verdict.reason);
  if (verdict.state === "refused") return { name: server.name, status: "fail", reason: `it refused our key (${verdict.reason})` };
  if (!recorded || row.status === "fail") return row;
  return { name: server.name, status: "warn", reason: `it answers again, and the agents hold what they had of it since ${recorded.since} until the next sync` };
}

export async function checkDoor(domain, timeoutMs = DOOR_TIMEOUT_MS, fetchFn = fetch) {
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

/**
 * `auth.kind: oidc` only: no password account but the sync account may be left in the head. The form is hidden, but `ALLOW_EMAIL_LOGIN_OVERRIDE` leaves the password route open to
 * every account that has a password, so a person's account that `veractl auth link-accounts` did not convert signs in past the provider (and past its offboarding). Asked of the head
 * over its admin API as the sync account; a head that does not answer is skipped (the head's own row reports it), a sync account that cannot sign in is a failure.
 */
export async function checkLocalAccounts(tenant, { clientsDir = installClientsDir(), base = "http://127.0.0.1:3080", fetchImpl = fetch } = {}) {
  if (tenant.auth.kind !== "oidc") return { name: "openid-accounts", status: "skipped", reason: "auth.kind is not oidc" };
  try {
    const left = await leftoverLocalAccounts({ tenant, credentialDir: join(clientsDir, tenant.id), base, fetchImpl });
    return left.length > 0 ? { name: "openid-accounts", status: "fail", reason: leftoverMessage(left, tenant.id) } : { name: "openid-accounts", status: "pass", reason: "no password account but the sync account" };
  } catch (err) {
    const answered = /^(login failed|no sync account login|listing the head)/.test(err.message);
    return answered ? { name: "openid-accounts", status: "fail", reason: err.message } : { name: "openid-accounts", status: "skipped", reason: `the head did not answer (${err.message})` };
  }
}

/** The escalation service being active proves nothing about whether its gates reach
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

/**
 * Whether each service that asks the secrets broker for its credentials can: the broker is asked, with that service's own key, whether it would give each name.
 * One row for each such service the installation runs. No value is asked for. `running` is the list of services the installation runs.
 */
export async function checkAskedCredentials(tenant, { running, stateDir = defaultOutDir(tenant.id), url = brokerUrlFor(), fetchFn = fetch } = {}) {
  const services = Object.keys(ASKING_SERVICES).filter((service) => running.includes(service) && askedRefs(service, tenant).length > 0);
  return Promise.all(services.map(async (name) => {
    const fail = (reason) => ({ name, status: "fail", reason });
    const key = readBrokerKey(askKeyFile(stateDir, name));
    if (key === null) return fail("has no key to the secrets broker: `veractl up` makes it");
    let body;
    try {
      const res = await fetchFn(`${url}/v1/credentials`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) return fail(res.status === 401 ? "the secrets broker does not accept its key" : `the secrets broker answered ${res.status}`);
      body = await res.json();
    } catch (e) {
      return fail(`cannot ask: the secrets broker does not answer (${e.message})`);
    }
    // A provider nobody gave a key is not a fault of the installation: said, and passed.
    const unreadable = body.names.filter((entry) => !entry.ok && entry.provided !== false).map((entry) => entry.name);
    if (unreadable.length) return fail(`the secrets broker cannot read ${unreadable.join(", ")}`);
    const absent = body.names.filter((entry) => entry.provided === false).map((entry) => entry.name);
    return { name, status: "pass", reason: `asks the secrets broker for ${body.names.length} credential(s)${absent.length ? `; not provided: ${absent.join(", ")}` : ""}` };
  }));
}

/** `skills` service being active does not prove that every voice's agent carries a skill scope. `/status` answers that, to the same
 * bearer token the tool calls use. A working copy left dirty, a voice whose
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
  if (body.repo?.dirty) return { name, status: "fail", reason: "the skills working copy has uncommitted changes" };
  const unscoped = tenant.voices.filter((v) => !(body.agents ?? []).includes(v.id)).map((v) => v.id);
  if (unscoped.length) return { name, status: "fail", reason: `the head's id is not known for agent(s) ${unscoped.join(", ")}, so their skill scope is never written (run \`veractl sync\`)` };
  // The last scope write itself, not just the ids it was given: an id that names no agent document,
  // or a Mongo that was down, leaves that voice on the head's default of every skill.
  if (!body.scope) return { name, status: "fail", reason: "the service has not written any agent scope yet" };
  if (body.scope.error) return { name, status: "fail", reason: `the last scope write failed: ${body.scope.error}` };
  if (body.scope.missing?.length) return { name, status: "fail", reason: `the head holds no record for agent(s) ${body.scope.missing.join(", ")}, so their skill scope is not written (stale agents.json? run \`veractl sync --write\`)` };
  if (tenant.models.services.skills?.model && !body.learner) return { name, status: "fail", reason: "the learner is not running" };
  // Every person's library parses.
  const broken = body.libraries?.broken ?? [];
  if (broken.length) return { name, status: "fail", reason: `${broken.length} library skill(s) do not parse: ${broken.slice(0, 3).map((b) => `${b.key}/${b.name} (${b.error})`).join("; ")}${broken.length > 3 ? ` and ${broken.length - 3} more` : ""}` };
  return { name, status: "pass" };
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

/** `meilisearch` has no MCP server (`checkServer` only ever sees `tenant.servers`) and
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

/** The gws container's own real check, same shape as `checkMeilisearch`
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
    ? { name: "gws", status: "pass", reason: "authorization server answers its own healthcheck; per-user isolation is docs/develop/servers/gws.md's runbook" }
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
  if (managementKey === null) return fail("no management key file under the credential root (run `veractl render`)");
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
 * Every server of the tenant names an address or a path of the install, never of the box underneath. A box that is only Docker has no
 * `gws-personal.service` on a port, no `~/.config`, no package dropped into the head's volume, so a server naming one would fail at its first call with a connection refused or a
 * missing file; this fails first, with the server's name and what it names. Pure: it reads the tenant file and nothing else.
 */
export function checkInstallServers(tenant) {
  const found = checkInstallReach(tenant);
  if (found.length === 0) return [{ name: "install-servers", status: "pass", reason: `none of the ${tenant.servers.length} servers names a port or a path of the box` }];
  return found.map(({ server, reason }) => ({ name: server, status: "fail", reason }));
}

/**
 * What a bedrock tenant may put in the head's environment: no AWS key, ever. Bedrock's credential is the host's instance role, or, when the provider names a credential (an `aws` secret), the profile the
 * head reads short-lived credentials from (`BEDROCK_AWS_PROFILE` and `AWS_CONFIG_FILE`, `src/secrets/bedrock-credentials.mjs`). This fails loudly if a static key ever creeps back in, either as a `tenant.credentials`
 * name or as a line of the env `render-env.mjs` would write, rather than trusting that nobody re-adds one by hand later. Skipped for a tenant with no bedrock provider.
 */
export function checkNoStaticAwsKey(tenant) {
  if (providerOfKind(tenant, "bedrock") === undefined) return { name: "aws-static-key", status: "skipped", reason: "models.providers has no bedrock provider" };
  const allowed = bedrockCredentialRef(tenant) === null ? "the instance role is its credential" : "its credential reaches the head only as short-lived credentials (BEDROCK_AWS_PROFILE)";
  const refNames = new Set(Object.keys(tenant.credentials).map((ref) => CREDENTIAL_ENV_ALIASES[ref] ?? ref));
  const named = FORBIDDEN_HEAD_AWS.find((name) => refNames.has(name));
  if (named !== undefined) return { name: "aws-static-key", status: "fail", reason: `tenant.credentials names ${named}; ${allowed}` };
  const rendered = renderEnv(tenant);
  const line = FORBIDDEN_HEAD_AWS.find((name) => new RegExp(`^${name}=`, "m").test(rendered));
  if (line !== undefined) return { name: "aws-static-key", status: "fail", reason: `librechat.env would carry ${line}; ${allowed}` };
  return { name: "aws-static-key", status: "pass" };
}

/** Agents of one's own held back for the sake of a rollback, in one line; null where they are on, or off for any other reason. */
export function checkOwnAgentsHeld(stateDir, env = process.env) {
  const held = ownAgentsOn(stateDir, env) ? null : rollbackHoldsOwnAgents(stateDir, env);
  return held && { name: "own-agents", status: "warn", reason: `agents of one's own are off: \`veractl rollback\` would go back to ${held.version ?? "a release with no version on record"}, older than ${SKIPS_OWN_SCHEDULES}, which switches their scheduled chats off; the next update turns them on` };
}

/** With one builder on the head, the `access.agents` line a tenant file still holds does nothing: said, never a failure. */
export function checkAccessAgents(tenantDir, stateDir, env = process.env) {
  if (!ownAgentsOn(stateDir, env)) return null;
  const line = agentsModeLine(tenantDir);
  return line && { name: "access-agents", status: "warn", reason: agentsModeAdvice(line) };
}

/**
 * What an EU installation rests on the operator's word for: each provider with a `residencyAttestation`, listed with the statement, so a reader of the doctor sees what Vera could not check.
 * Skipped for a tenant that declares no residency. The loader has already refused every provider that can leave the EU, so this row never fails: it is the list.
 */
export function checkResidency(tenant) {
  const name = "residency";
  if (tenant.models.residency !== "eu") return { name, status: "skipped", reason: "models.residency is not set" };
  const attested = attestedProviders(tenant);
  if (attested.length === 0) return { name, status: "pass", reason: "eu: every provider is checked from its region and model ids; nothing rests on an attestation" };
  return { name, status: "pass", reason: `eu: attested by the operator, not checked: ${attested.map((a) => `${a.id} (${a.kind}) "${a.attestation}"`).join("; ")}`, attested };
}

/**
 * The bedrock provider's own credential, when it names one: the value is an `aws` secret (`aws-secret.mjs`, the field that is wrong is named, never its value), and the broker's credentials file the head's profile prints is there
 * and not ended (`src/services/secrets-broker/bedrock-credentials.mjs` makes it again before it ends). Skipped when the provider has no credential (the instance role is the credential). The file's directory is the services'
 * home's: a doctor that cannot read it from here says so instead of failing.
 * @param {{ clientsDir: string, svcHome?: string, offline?: boolean, now?: () => number }} options
 */
export function checkBedrockCredential(tenant, { clientsDir, svcHome = process.env.VERA_SVC_HOME ?? join(dirname(homedir()), "home"), offline = false, now = Date.now }) {
  const name = "bedrock-credential";
  const ref = bedrockCredentialRef(tenant);
  if (ref === null) return { name, status: "skipped", reason: providerOfKind(tenant, "bedrock") === undefined ? "models.providers has no bedrock provider" : "the bedrock provider has no credential: the instance role is used" };
  let secret;
  try {
    secret = parseAwsSecret(readCredential(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]), { aad: credentialAad(tenant.id, ref), tenant }));
  } catch (err) {
    return { name, status: "fail", reason: `credential "${ref}" is not usable as an aws value: ${err.code === "ENOENT" ? "no file" : err.message}` };
  }
  const key = `key ${secret.accessKeyId.slice(0, 4)}..., ${secret.roleArn === null ? "GetSessionToken" : "AssumeRole"}, ${secret.durationSeconds} s sessions`;
  if (offline) return { name, status: "skipped", reason: `offline (${key})` };
  const file = join(bedrockCredentialsDir(svcHome, tenant.id), BEDROCK_CREDENTIALS_FILE);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" && !existsSync(svcHome)) return { name, status: "skipped", reason: `the services' home is not readable from here (${key})` };
    return { name, status: "fail", reason: `the head has no short-lived credentials yet (${err.code ?? err.message}); the secrets broker makes them: is it running?` };
  }
  let ends;
  try {
    ends = Date.parse(JSON.parse(text).Expiration);
  } catch {
    ends = Number.NaN;
  }
  if (!Number.isFinite(ends)) return { name, status: "fail", reason: "the head's credentials file does not hold an Expiration" };
  const left = Math.round((ends - now()) / 60_000);
  if (left <= 0) return { name, status: "fail", reason: `the head's short-lived credentials ended ${-left} min ago and were not made again; the secrets broker's log says why` };
  return { name, status: "pass", reason: `${key}; the head's credentials end in ${left} min` };
}

/**
 * Each model of the bedrock provider, asked once (`../../providers/bedrock-check.mjs`): the row says the region, the latency and who is calling, or why it does not answer. A `doctor` run also
 * judges an update and each Settings apply, so only what a person has to fix on a model in use fails: Bedrock being slow, down or busy, and a model no voice, route or service uses, warn.
 * The caller is named without its account id, since these lines reach the update's log. Without a bedrock provider, or offline, the one row is `skipped`.
 * @param {{ svcHome?: string, offline?: boolean, fetchImpl?: typeof fetch, aws?: object, timeoutMs?: number }} [options]
 */
export async function checkBedrockAnswers(tenant, { svcHome = process.env.VERA_SVC_HOME ?? join(dirname(homedir()), "home"), offline = false, fetchImpl, aws = {}, timeoutMs } = {}) {
  const skipped = (reason) => [{ name: "bedrock-model", status: "skipped", reason }];
  const provider = providerOfKind(tenant, "bedrock");
  if (provider === undefined) return skipped("models.providers has no bedrock provider");
  if (offline) return skipped("offline");
  const credential = credentialOf(provider);
  if (credential !== null && !existsSync(svcHome)) return skipped("the services' home is not readable from here, and the provider's credentials are there");
  const { region, identity, models } = await checkBedrockModels({ provider: { ...provider, credential }, modelIds: provider.models.map((model) => model.id), fetchImpl, aws: { dir: bedrockCredentialsDir(svcHome, tenant.id), ...aws }, timeoutMs });
  // `arn:aws:sts::<account>:assumed-role/<role>/<session>`: what follows the account says who.
  const who = identity.arn?.split(":").slice(5).join(":");
  const caller = who ? `as ${who}` : `caller unknown: ${identity.reason}`;
  // With an inference profile the one row is all the models: it is in use when any of them is.
  const used = (row) => provider.models.some(({ id }) => (provider.inferenceProfileArn || id === row) && usesOfRef(tenant, `${provider.id}/${id}`).length > 0);
  return models.map(({ model, ok, latencyMs, code, reason }) => ({
    name: `bedrock-model ${model}`,
    status: ok ? "pass" : PASSING_FAILURES.includes(code) || !used(model) ? "warn" : "fail",
    reason: ok ? `${region}, ${latencyMs} ms, ${caller}` : `${reason}; ${caller}`,
    model,
    region,
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(who ? { identity: who } : {}),
    ...(code ? { code } : {}),
  }));
}

/**
 * The image sandbox runs execute in: the administrator's own (`sandbox.image`), else the release's, the Chrome variant when `sandbox.chrome` asks for it, else the one loaded on this
 * machine (the order of `sandboxImageOf`). A row, never a failure for an installation that predates the image: it says which image runs, or that there is none.
 * @param {{ sandbox?: { image?: string, chrome?: boolean } }} tenant
 * @param {{ images?: Record<string, string>, version?: string | null } | null} record - the release record of the installation, when it has one
 * @param {string} [loaded] - the image the installer found `docker load`ed (`VERA_LOADED_SANDBOX_IMAGE`); there is no Chrome variant of it
 */
export function checkSandboxImage(tenant, record, loaded) {
  const name = "sandbox-image";
  const override = tenant.sandbox?.image;
  if (override) return { name, status: "pass", reason: `${override} (administrator's override of the release's image)${/@sha256:[0-9a-f]{64}$/.test(override) ? "" : "; not pinned by digest"}` };
  const kind = tenant.sandbox?.chrome ? "sandbox-chrome" : "sandbox";
  const ref = record?.images?.[kind];
  if (ref) return { name, status: "pass", reason: `${ref}${record.version ? ` (release ${record.version})` : ""}` };
  if (loaded && kind === "sandbox") return { name, status: "pass", reason: `${loaded} (loaded on this machine, not pinned by digest)` };
  return { name, status: "skipped", reason: record ? `the installation's release names no ${kind} image` : "no release recorded for this installation" };
}

/**
 * The head gives up on a tool call after the server's `timeout`: a run that may last `workspace.jobs.timeoutSeconds` needs the `workspace` server to wait that long and a little more, or the
 * run is cut off in the chat while it goes on. A warning, since the tenant file loads either way.
 * @param {{ features: { workspace: boolean }, workspace?: { jobs: { timeoutSeconds: number } }, servers: { name: string, timeout: number }[] }} tenant
 */
export function checkWorkspaceRunTimeout(tenant) {
  const name = "workspace-run-timeout";
  const server = tenant.features.workspace ? tenant.servers.find((s) => s.name === "workspace") : null;
  if (!server) return { name, status: "skipped", reason: "the workspace is off" };
  const needed = ((tenant.workspace?.jobs.timeoutSeconds ?? 300) + 30) * 1000;
  if (server.timeout >= needed) return { name, status: "pass", reason: `the workspace server waits ${server.timeout / 1000}s for a run of at most ${needed / 1000 - 30}s` };
  return { name, status: "warn", reason: `the workspace server's timeout is ${server.timeout / 1000}s, shorter than a run may last (workspace.jobs.timeoutSeconds ${needed / 1000 - 30}s): the chat gives up on a long run while it goes on; set the server's timeout to at least ${needed}` };
}

/** Queries the head refused for naming no owner (`VERA_OWNER_REFUSE`), from the report kept with its logs. */
export function checkOwnerRefusals(dataDir) {
  const name = "owner-refusals";
  const file = dataDir ? join(dataDir, "logs", "owner-report.jsonl") : "";
  if (!file || !existsSync(file)) return { name, status: "skipped", reason: "no report of queries that name no owner" };
  const refused = readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"refused":true'));
  const places = new Set(refused);
  if (places.size === 0) return { name, status: "pass", reason: "nothing refused" };
  return { name, status: "warn", reason: `${places.size} refused queries are listed in ${file}: somebody was told Vera stopped them. Keep the file for whoever fixes it; VERA_OWNER_REFUSE=false in install.env and veractl up stops refusing. This line stays until the file is moved aside: do that once the places are fixed` };
}

/** The release record of the installation the tenant file belongs to, or null when there is none to read (a box that is not an install, an unreadable state directory). */
function installedRecord(tenantId) {
  try {
    const record = currentRecord({ state: defaultStateDir(tenantId), installEnv: {} });
    return record?.version || Object.keys(record?.images ?? {}).length ? record : null;
  } catch {
    return null;
  }
}

/** A command with its standard input, as `{ code, stdout, stderr }`. */
function execCapture(command, args, { input, env } = {}) {
  const done = spawnSync(command, args, { input, encoding: "utf8", timeout: 60_000, env: env ? { ...process.env, ...env } : process.env });
  return { code: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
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
  const bedrockCredential = checkBedrockCredential(tenant, { clientsDir, offline });
  const residency = checkResidency(tenant);

  const features = planFeatureChecks(tenant);
  const servers = offline
    ? liveServers(tenant).map((server) => skip(server.name))
    : await checkServers({ tenant, clientsDir, compose });
  // The public door is the proxy, and the services are containers.
  const where = { compose, repoRoot, tenantDir: resolvedTenantDir, clientsDir, installEnv: installEnvFile() };
  const door = offline
    ? { status: "skipped", reason: "offline" }
    : await checkIngress(tenant, { publicFn: checkDoor });
  const apps = offline ? skip("apps") : await checkAppsHost(tenant);
  // The request-only services start on a request (`src/install/lazy-services.mjs`): the server checks above have just asked for the ones the tenant file names, and a service that is idle,
  // stopped, is healthy when the activator says so and broken when it says its last start failed.
  const services = offline
    ? expectedServices(tenant, where).map((name) => skip(`vera-${name}`))
    : await checkComposeServices(tenant, { ...where, lazy: await readActivatorStatus() });
  const gates = offline ? skip("escalation-gates") : await checkEscalationGates(tenant);
  const handoffs = offline ? skip("open-handoffs") : await checkOpenHandoffs(tenant);
  // The identity key the head signs with.
  const access = [offline ? skip("access") : checkAccess(tenant)];
  // Its own key, like `search`: the service being active proves nothing about whether
  // its repo pushes or whether every voice's agent carries a skill scope.
  const skills = tenant.features.skills ? [offline ? skip("skills") : await checkSkills(tenant, { clientsDir })] : [];
  const asking = offline ? [] : await checkAskedCredentials(tenant, { running: expectedServices(tenant, where) });
  const openid = offline ? skip("openid") : await checkOpenIdConfig(tenant);
  const sharepoint = offline ? skip("sharepoint") : await checkSharePoint(tenant);
  const openidAccounts = offline ? skip("openid-accounts") : await checkLocalAccounts(tenant);
  const peopleAddresses = offline ? skip("people-addresses") : await checkPeopleAddresses(tenant, { clientsDir });
  const teamAccounts = offline ? skip("team-accounts") : await checkTeamAccounts(tenant, { clientsDir });

  const installEnv = { ...process.env };
  loadInstallEnv(installEnv);
  const code = offline ? [] : await checkCode(tenant);
  const unstamped = offline ? skip("unstamped-records") : await checkUnstampedRecords({ exec: execCapture, tenantId: tenant.id });
  const recordOwners = offline ? skip("records-without-owner") : await checkRecordOwners(tenant, { exec: execCapture, svcHome: installEnv.VERA_SVC_HOME, pushDir: installEnv.VERA_PUSH_STATE });
  const fileStorage = offline ? skip("file-storage") : await checkFileStorage(tenant, { clientsDir });
  // A row for a memory on a database of the operator's (`memory.database.url`), and for one a move or a restore left unfinished.
  const memoryDatabase = offline || !tenant.features.memory ? null : checkMemoryDatabase({ stateDir: defaultOutDir(tenant.id), project: existsSync(compose) ? composeVolumes(readFileSync(compose, "utf8")).project ?? "vera" : "vera", exec: (command, args, { env } = {}) => execCapture(command, args, { env }) });
  const search = tenant.features.meilisearch ? [offline ? skip("meilisearch") : checkMeilisearch(compose, undefined, tenant.id)] : [];
  // gated by the server list, not a feature flag (see `checkGws`). Its own key, not
  // folded into `search`: a different service with a different reason to exist.
  const gws = tenant.servers.some((server) => server.auth.kind === "oauth-user")
    ? [offline ? skip("gws") : checkGws(compose, undefined, tenant.id)]
    : [];
  const subscriptionProxy = tenant.features.subscriptionProxy ? [offline ? skip("subscription-proxy") : await checkSubscriptionProxy(tenant, { compose, clientsDir })] : [];
  const installServers = checkInstallServers(tenant);
  const accessAgents = checkAccessAgents(resolvedTenantDir, defaultOutDir(tenant.id));
  const ownAgents = checkOwnAgentsHeld(defaultOutDir(tenant.id));
  const sandboxImage = checkSandboxImage(tenant, installedRecord(tenant.id), installEnv.VERA_LOADED_SANDBOX_IMAGE);
  const workspaceRunTimeout = checkWorkspaceRunTimeout(tenant);
  const composeEnv = join(defaultOutDir(tenant.id), "compose.env");
  const ownerRefusals = checkOwnerRefusals(existsSync(composeEnv) ? /^VERA_DATA=(.+)$/m.exec(readFileSync(composeEnv, "utf8"))?.[1] : undefined);
  // After the servers' rows, and awaited on its own: a run takes seconds, and nothing else in the report waits on it.
  const sandboxRun = await checkSandboxRun(tenant, { clientsDir, offline });
  const desktopRun = await checkDesktopRun(tenant, { clientsDir, offline });
  // Awaited on its own too: the checks above that block the event loop would be counted in a model's latency.
  const bedrockModels = await checkBedrockAnswers(tenant, { offline });
  // The paths a host firewall cuts, each asked from inside a container, the way an agent and Hindsight reach it.
  const paths = offline ? [{ name: "paths", status: "skipped", reason: "offline" }] : [...(await checkSocketPaths(tenant)), ...(await checkMetadataReach(tenant))];
  const anyFail = [...features, ...servers, door, apps, ...services, gates, handoffs, ...access, ...skills, ...asking, ...search, ...gws, ...subscriptionProxy, ...installServers, ...paths, ...code, openid, sharepoint, openidAccounts, peopleAddresses, teamAccounts, awsStaticKey, bedrockCredential, ...bedrockModels, residency, sandboxImage, sandboxRun, desktopRun, fileStorage, ...(memoryDatabase ? [memoryDatabase] : [])].some((c) => c.status === "fail");
  const report = { unstamped, recordOwners, accessAgents, ownAgents, features, servers, door: { name: tenant.domain, ...door }, apps, services, gates, handoffs, access, skills, asking, search, gws, subscriptionProxy, installServers, paths, openid, sharepoint, openidAccounts, peopleAddresses, teamAccounts, awsStaticKey, bedrockCredential, bedrockModels, residency, sandboxImage, sandboxRun, desktopRun, workspaceRunTimeout, ownerRefusals, code, fileStorage, memoryDatabase };
  if (json) {
    log(JSON.stringify(report, null, 2));
  } else {
    for (const f of features) log(`feature ${f.name}: ${f.status} (${f.reason})`);
    for (const s of servers) log(`server ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    log(`head https://${tenant.domain}: ${door.status}${door.reason ? ` (${door.reason})` : ""}`);
    log(`apps: ${apps.status}${apps.reason ? ` (${apps.reason})` : ""}`);
    for (const u of services) log(`service ${u.name}: ${u.status}${u.reason ? ` (${u.reason})` : ""}`);
    log(`gates ${gates.name}: ${gates.status}${gates.reason ? ` (${gates.reason})` : ""}`);
    log(`handoffs ${handoffs.name}: ${handoffs.status}${handoffs.reason ? ` (${handoffs.reason})` : ""}`);
    for (const a of access) log(`access ${a.name}: ${a.status}${a.reason ? ` (${a.reason})` : ""}`);
    for (const s of skills) log(`skills ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const a of asking) log(`asks ${a.name}: ${a.status}${a.reason ? ` (${a.reason})` : ""}`);
    for (const c of code) log(`code ${c.name}: ${c.status}${c.reason ? ` (${c.reason})` : ""}`);
    for (const s of search) log(`search ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const g of gws) log(`gws ${g.name}: ${g.status}${g.reason ? ` (${g.reason})` : ""}`);
    for (const p of subscriptionProxy) log(`subscription-proxy ${p.name}: ${p.status}${p.reason ? ` (${p.reason})` : ""}`);
    for (const s of installServers) log(`install-server ${s.name}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
    for (const p of paths) log(`${p.name}: ${p.status}${p.reason ? ` (${p.reason})` : ""}`);
    log(`openid: ${openid.status}${openid.reason ? ` (${openid.reason})` : ""}`);
    log(`sharepoint: ${sharepoint.status}${sharepoint.reason ? ` (${sharepoint.reason})` : ""}`);
    log(`openid-accounts: ${openidAccounts.status}${openidAccounts.reason ? ` (${openidAccounts.reason})` : ""}`);
    log(`people-addresses: ${peopleAddresses.status}${peopleAddresses.reason ? ` (${peopleAddresses.reason})` : ""}`);
    log(`team-accounts: ${teamAccounts.status}${teamAccounts.reason ? ` (${teamAccounts.reason})` : ""}`);
    log(`sandbox-image: ${sandboxImage.status}${sandboxImage.reason ? ` (${sandboxImage.reason})` : ""}`);
    log(`sandbox-run: ${sandboxRun.status}${sandboxRun.reason ? ` (${sandboxRun.reason})` : ""}`);
    if (tenant.features.desktop) log(`desktop-run: ${desktopRun.status}${desktopRun.reason ? ` (${desktopRun.reason})` : ""}`);
    log(`workspace-run-timeout: ${workspaceRunTimeout.status}${workspaceRunTimeout.reason ? ` (${workspaceRunTimeout.reason})` : ""}`);
    log(`${ownerRefusals.name}: ${ownerRefusals.status}${ownerRefusals.reason ? ` (${ownerRefusals.reason})` : ""}`);
    log(`aws-static-key: ${awsStaticKey.status}${awsStaticKey.reason ? ` (${awsStaticKey.reason})` : ""}`);
    log(`bedrock-credential: ${bedrockCredential.status}${bedrockCredential.reason ? ` (${bedrockCredential.reason})` : ""}`);
    for (const m of bedrockModels) log(`${m.name}: ${m.status}${m.reason ? ` (${m.reason})` : ""}`);
    log(`${unstamped.name}: ${unstamped.status}${unstamped.reason ? ` (${unstamped.reason})` : ""}`);
    log(`${recordOwners.name}: ${recordOwners.status}${recordOwners.reason ? ` (${recordOwners.reason})` : ""}`);
    log(`file-storage: ${fileStorage.status}${fileStorage.reason ? ` (${fileStorage.reason})` : ""}`);
    if (memoryDatabase) log(`${memoryDatabase.name}: ${memoryDatabase.status} (${memoryDatabase.reason})`);
    log(`residency: ${residency.status}${residency.reason ? ` (${residency.reason})` : ""}`);
    if (accessAgents) log(`${accessAgents.name}: ${accessAgents.status} (${accessAgents.reason})`);
    if (ownAgents) log(`${ownAgents.name}: ${ownAgents.status} (${ownAgents.reason})`);
  }

  return { report, exitCode: anyFail ? 1 : 0 };
}
