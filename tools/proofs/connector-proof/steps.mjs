// What the connector proof (`tools/proofs/connector-proof.mjs`) does INSIDE the installation, in a container of the services image with the installation's root
// mounted at its own path and on the host network (so 127.0.0.1 is the head and the Settings service, and the dind's hosts file names the stand-ins). Every request goes through a door
// a person uses: the Settings service's HTTP API (the bearer the head holds and the signed identity of the person) and the head's own routes (the person's session, minted inside the
// head by the runner). Nothing here reads a credential file but to call those. The key of the key-protected connector is read from /proof/key, used as a person types it, and counted in
// every answer that comes back; it is never printed.
//
//   node tools/proofs/connector-proof/steps.mjs <phase> --root <dir> [--tenant <id>]
//
//   tenant-trim   the tenant file without the services the proof does not use (with --memory, memory stays), and four roles: administrators, `custom` (connectors.add_custom only), `supported`
//                 (connectors.add_supported only), `keyholder` (connectors.add_supported and credentials.write)
//   capability    (i) the doors: who is refused the catalog, the test of a catalog entry, the discovery by address, the test of an address, an addition by address
//   discover      (ii) what is at the OAuth stand-in's address (OAuth with dynamic registration, tools not listable), at a private address (refused, and the stand-in is never touched),
//                 at the key stand-in (a key, wrong and right)
//   oauth         (iii) the OAuth stand-in added by its address the way the wizard builds it, applied, and the person signed in through the head's own sign-in
//   tools         (iv, v) the head's check route lists its tools, the classification is applied, what the rendered configuration lets run freely and what asks first, and the calls the
//                 head makes (the stand-in's log, read by the runner, shows which tool was ever called)
//   catalog       (vi) a catalog connector with a key: refused key, accepted key, the addition (what a person with add_supported alone may and may not do), applied, checked as the person
//   refusals      (vii) an address with add_supported only, a catalog connector with add_custom only, an edit of an existing connector by each
//   answers       how many of the answers seen by this phase and the others held the key
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument, parse as parseYaml } from "yaml";
import { BROWSER_UA } from "../../../src/install/admin.mjs";
import { layoutFor } from "../../../src/install/install.mjs";
import { signIdentity } from "../../../src/secrets/identity.mjs";
import { identityKeyFile } from "../../../src/secrets/identity-key.mjs";
import { catalog } from "../../../src/services/settings/connector-catalog/index.mjs";
import { PEOPLE, declareRoles, trimTenant } from "./tenant-edit.mjs";

export const OAUTH_HOST = "oauth-stub.example.test";
export const PRIVATE_HOST = "private-stub.example.test";
/** A public-looking global unicast address, added to the dind's loopback: the connector address guard refuses private, loopback, link-local, CGNAT and documentation ranges. */
export const PUBLIC_ADDRESS = "34.120.5.50";
/** A private address the stand-in also listens on, so that a connector at it WOULD answer if the guard let the service through. */
export const PRIVATE_ADDRESS = "10.77.5.50";
export const HEAD = "http://127.0.0.1:3080";
export const OAUTH_URL = `https://${OAUTH_HOST}/mcp`;
/** The server name the OAuth stand-in is added under. */
export const NOTES = "notes";
/** The first catalog entry that wants a key, and the first that signs in with dynamic registration: the stand-ins answer as their hosts. */
export const keyEntry = () => catalog.entries().find((entry) => entry.auth.kind === "key");
export const oauthEntry = () => catalog.entries().find((entry) => entry.auth.kind === "oauth");

const PROOF = "/proof";
const SETTINGS_PORT = 8328;

const log = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const must = (ok, what) => {
  if (!ok) throw new Error(`NOT AS EXPECTED: ${what}`);
};
const short = (value, max = 260) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
};

async function until(what, fn, { timeoutMs, everyMs = 2000 }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    if (Date.now() >= deadline) throw new Error(`${what}: not after ${Math.round(timeoutMs / 1000)} s${last ? ` (last error: ${last.message})` : ""}`);
    await sleep(everyMs);
  }
}

const tenantOf = (L) => parseYaml(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"));

/** The key the key stand-in accepts and a wrong one, and every answer seen so far (counted for both at the end of each phase). */
function secrets() {
  const key = readFileSync(`${PROOF}/key`, "utf8").trim();
  return { key, wrong: `wrong-${"w".repeat(36)}` };
}
const seen = [];
const record = (text) => {
  seen.push(String(text));
  return text;
};
const countOf = (needle) => seen.filter((text) => text.includes(needle)).length;

// ---- who is calling ------------------------------------------------------------------------------------------------------------------

const sessionsOf = () => JSON.parse(readFileSync(`${PROOF}/head-sessions.json`, "utf8"));

function who(tenant, name) {
  if (name === "owner") return { uid: tenant.access.ownerUserId ?? "u-owner", email: tenant.access.owner };
  const person = PEOPLE[name];
  return { uid: existsSync(`${PROOF}/head-sessions.json`) ? sessionsOf()[person.email]?.userId ?? `u-${name}` : `u-${name}`, email: person.email };
}

/** The Settings service's HTTP API as `person`: the bearer the head holds and a fresh signed identity per request. */
function settingsClient(L, tenant, tenantId) {
  const bearer = readFileSync(join(L.credentialDir, tenant.credentials.SETTINGS_API_KEY), "utf8").trim();
  const key = readFileSync(identityKeyFile(tenantId), "utf8").trim();
  return async (person, method, path, body) => {
    const headers = { authorization: `Bearer ${bearer}`, "x-vera-identity": signIdentity({ ...who(tenant, person), aud: "settings" }, key), "content-type": "application/json" };
    const res = await fetch(`http://127.0.0.1:${tenant.settings?.port ?? SETTINGS_PORT}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = record(await res.text());
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  };
}

/** The head's own routes as `person`: the session minted inside the head for them (a JWT; the session document is deleted by its `_id` at the end). */
function headClient() {
  const sessions = sessionsOf();
  const tokenOf = (person) => {
    const found = sessions[PEOPLE[person].email];
    if (!found) throw new Error(`no head session was minted for ${person}`);
    return found.token;
  };
  const call = async (person, method, path, body, { headers = {}, signed = true } = {}) => {
    const res = await fetch(`${HEAD}${path}`, {
      method,
      redirect: "manual",
      headers: { "user-agent": BROWSER_UA, ...(signed ? { authorization: `Bearer ${tokenOf(person)}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = record(await res.text());
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  call.token = tokenOf;
  return call;
}

// ---- the tenant file ------------------------------------------------------------------------------------------------------------------

function commitTenant(L, message) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=connector-proof", "-c", "user.email=proof@example.test", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
  git("add", "-A", L.tenantDir);
  if (git("diff", "--cached", "--name-only").trim() !== "") git("commit", "-q", "-m", message);
}

function phaseTenantTrim(L, _tenant, { memory }) {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  declareRoles(trimTenant(doc, { memory }));
  writeFileSync(file, String(doc));
  commitTenant(L, `proof: only ${memory ? "memory and " : ""}Settings, and four people who may add connectors`);
  const tenant = tenantOf(L);
  log(`tenant: features on: ${Object.entries(tenant.features).filter(([, on]) => on).map(([k]) => k).join(", ")}; servers: ${tenant.servers.map((s) => s.name).join(", ")}; domain ${tenant.domain}`);
  for (const role of tenant.roles) log(`tenant role ${role.name}: ${role.members.join(", ")}; ${role.admin ? "every capability (the administrators' role)" : `grants ${role.grants.join(", ")}`}`);
  log(`the installation's owner (an administrator): ${tenant.access.owner}`);
}

// ---- what several phases do -------------------------------------------------------------------------------------------------------

/** What a refusal looks like: 403, `forbidden`, and the capability the person lacks named. */
function refusedFor(res, capability, what) {
  must(res.status === 403 && res.json?.code === "forbidden" && String(res.json?.message ?? "").includes(capability), `${what}: expected 403 forbidden naming ${capability}, got ${res.status} ${short(res.text)}`);
  log(`  ${what} -> ${res.status} ${short(res.json.message)}`);
}

const stateOf = async (settings, person = "owner") => {
  const res = await settings(person, "GET", "/v1/state");
  must(res.status === 200, `GET /v1/state as ${person} answered ${res.status} ${short(res.text)}`);
  return res.json;
};

/** Waits for the job of a change and shows its steps. A failed job fails the proof with the output of its failed step. */
async function waitJob(settings, id, what) {
  const job = await until(`the job of ${what}`, async () => {
    const res = await settings("owner", "GET", `/v1/jobs/${id}`);
    return res.status === 200 && ["done", "failed", "needs-rebuild"].includes(res.json.status) ? res.json : null;
  }, { timeoutMs: 900_000, everyMs: 3000 });
  log(`job ${id} (${what}): ${job.status}; steps: ${job.steps.map((s) => `${s.label} ${s.status}`).join(", ") || "none"}`);
  if (job.status !== "done") {
    for (const step of job.steps.filter((s) => s.status === "failed")) log(`  ${step.label}: ${short(String(step.output ?? "").split("\n").slice(-12).join(" | "), 900)}`);
    throw new Error(`NOT AS EXPECTED: the job of ${what} ended ${job.status}: ${job.message}`);
  }
  return job;
}

/** The head restarts when a connector is added or classified: waits until it answers again. */
async function waitHead() {
  await until("the head answers", async () => (await fetch(`${HEAD}/health`, { signal: AbortSignal.timeout(5000) })).ok, { timeoutMs: 420_000, everyMs: 3000 });
  await sleep(4000);
}

/** The change a wizard sends for one server: its credential (when it has a key), the server and its mount on the voice. */
export function additionRequest({ server, voice, revision, credential }) {
  return {
    ops: [
      ...(credential ? [{ op: "set", path: ["credentials", credential.ref], value: `${credential.ref.toLowerCase()}.secret` }] : []),
      { op: "append", path: ["servers"], value: server },
      { op: "append", path: ["voices", voice, "servers"], value: server.name },
    ],
    credentials: credential ? [{ ref: credential.ref, action: "set", value: credential.value }] : [],
    expectedRevision: revision,
  };
}

/** The custom OAuth connector the wizard builds for an address whose tools could not be listed before sign-in: asks about everything, nothing runs freely until the person says. */
export const customOauthServer = (name, url, title) => ({
  name,
  title,
  transport: { kind: "streamable-http", url },
  auth: { kind: "oauth" },
  chatMenu: false,
  timeout: 60000,
  identity: name,
  approval: { ask: [], deny: [] },
  writeTools: [],
  gateUnclassified: true,
  readTools: [],
});

export const hasServer = (state, name) => (state.config.servers ?? []).some((server) => server.name === name);
const serverOf = (state, name) => (state.config.servers ?? []).find((server) => server.name === name);

// ---- phase: capability (i) ------------------------------------------------------------------------------------------------------------

async function phaseCapability(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const { wrong } = secrets();
  const entry = keyEntry();
  log("which doors each person holds (GET /v1/state, the capabilities the service reads from the tenant file):");
  const doors = {};
  for (const person of ["owner", "root", "custom", "supported", "keyholder"]) {
    const state = await stateOf(settings, person);
    doors[person] = state.capabilities;
    log(`  ${person} (${who(tenant, person).email}): ${state.capabilities.join(", ")}`);
  }
  const same = (got, want) => got.length === want.length && want.every((cap) => got.includes(cap));
  must(same(doors.custom, ["settings.read", "connectors.add_custom"]), `custom holds exactly settings.read and connectors.add_custom, holds ${doors.custom}`);
  must(same(doors.supported, ["settings.read", "connectors.add_supported"]), `supported holds exactly settings.read and connectors.add_supported, holds ${doors.supported}`);
  must(same(doors.keyholder, ["settings.read", "connectors.add_supported", "credentials.write"]), `keyholder holds exactly settings.read, connectors.add_supported and credentials.write, holds ${doors.keyholder}`);
  must(["settings.write", "connectors.add_custom", "connectors.add_supported", "credentials.write"].every((cap) => doors.root.includes(cap) && doors.owner.includes(cap)), "the administrators hold every capability");
  must(!doors.custom.includes("settings.write") && !doors.supported.includes("settings.write"), "neither adder holds settings.write (which holds both additions)");

  log(`\nthe person who holds ONLY connectors.add_custom (custom):`);
  refusedFor(await settings("custom", "GET", "/v1/connectors/catalog"), "connectors.add_supported", "GET /v1/connectors/catalog");
  refusedFor(await settings("custom", "POST", "/v1/connectors/test", { catalog: entry.id }), "connectors.add_supported", `POST /v1/connectors/test {catalog: ${entry.id}}`);
  const discovered = await settings("custom", "POST", "/v1/connectors/discover", { url: OAUTH_URL });
  must(discovered.status === 200, `discover as custom answered ${discovered.status} ${short(discovered.text)}`);
  log(`  POST /v1/connectors/discover {url} -> 200 (auth.kind ${discovered.json.auth?.kind}): the door custom holds is open`);
  const tested = await settings("custom", "POST", "/v1/connectors/test", { url: OAUTH_URL });
  must(tested.status === 200, `test {url} as custom answered ${tested.status} ${short(tested.text)}`);
  log(`  POST /v1/connectors/test {url} -> 200 ${short(tested.json)}`);

  log(`\nthe person who holds ONLY connectors.add_supported (supported):`);
  const list = await settings("supported", "GET", "/v1/connectors/catalog");
  must(list.status === 200 && list.json.entries.length === catalog.entries().length, `the catalog lists ${catalog.entries().length} entries, answered ${list.status} ${short(list.text)}`);
  log(`  GET /v1/connectors/catalog -> 200, ${list.json.entries.length} entries: ${list.json.entries.map((e) => `${e.id} (${e.auth.kind})`).join(", ")}; added: none`);
  must(list.json.entries.every((e) => Array.isArray(e.added) && e.added.length === 0 && !("sources" in e)), "no entry is added yet, and none carries its sources");
  const refused = await settings("supported", "POST", "/v1/connectors/test", { catalog: entry.id, key: wrong });
  must(refused.status === 200 && refused.json.ok === false && ["auth", "bad_key"].includes(refused.json.code), `test {catalog, wrong key}: ${short(refused.text)}`);
  log(`  POST /v1/connectors/test {catalog: ${entry.id}, key: <a wrong one>} -> 200 ${short(refused.json)}`);
  refusedFor(await settings("supported", "POST", "/v1/connectors/discover", { url: OAUTH_URL }), "connectors.add_custom", "POST /v1/connectors/discover");
  refusedFor(await settings("supported", "POST", "/v1/connectors/test", { url: OAUTH_URL }), "connectors.add_custom", "POST /v1/connectors/test {url}");

  const before = await stateOf(settings);
  const attempt = await settings("supported", "POST", "/v1/changes", additionRequest({ server: customOauthServer("by-address", OAUTH_URL, "By address"), voice: 0, revision: before.revision }));
  refusedFor(attempt, "connectors.add_custom", "POST /v1/changes {a server by its address, mounted on the first voice}");
  const after = await stateOf(settings);
  must(!hasServer(after, "by-address") && after.revision === before.revision, "the refused change saved nothing");
  log(`  nothing was saved: revision ${before.revision.slice(0, 7)} before and after, no server by-address`);

  log(`\nthe administrators (root, a member of the administrators' role; the owner):`);
  for (const person of ["root", "owner"]) {
    must((await settings(person, "GET", "/v1/connectors/catalog")).status === 200, `catalog as ${person}`);
    must((await settings(person, "POST", "/v1/connectors/discover", { url: OAUTH_URL })).status === 200, `discover as ${person}`);
  }
  log("  the catalog and the discovery answer 200 for both");
  const denied = (await settings("owner", "GET", "/v1/audit?limit=200")).json.entries.filter((e) => e.outcome === "denied");
  log(`the audit trail's refusals so far: ${denied.length}, each naming a capability: ${[...new Set(denied.map((e) => `${e.actor?.email ?? e.actor} lacked ${e.detail?.capability}`))].join("; ")}`);
  must(denied.length >= 5, `the audit trail records the refusals above (${denied.length})`);
}

// ---- phase: discover (ii) -------------------------------------------------------------------------------------------------------------

const checkLine = (c) => `${c.id}: ${c.ok === null ? "skipped" : c.ok ? "ok" : `FAILED ${c.code ?? ""}`}${c.detail ? ` (${short(c.detail, 80)})` : ""}`;

async function phaseDiscover(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const { key, wrong } = secrets();
  const entry = keyEntry();
  const discover = async (body, as = "custom") => {
    const res = await settings(as, "POST", "/v1/connectors/discover", body);
    must(res.status === 200, `discover ${short(body.url)} answered ${res.status} ${short(res.text)}`);
    return res.json;
  };

  log("the OAuth stand-in, by its address (as custom):");
  const oauth = await discover({ url: OAUTH_URL });
  log(`  POST /v1/connectors/discover {url: ${OAUTH_URL}} -> checks [${oauth.checks.map(checkLine).join("; ")}]; auth ${short(oauth.auth)}; tools ${JSON.stringify(oauth.tools)}; host ${oauth.host}`);
  must(oauth.auth?.kind === "oauth_dcr", `auth.kind is oauth_dcr, is ${oauth.auth?.kind}`);
  must(oauth.tools === null, "the tools cannot be listed without a sign-in (tools is null)");
  must(oauth.checks.find((c) => c.id === "public")?.ok === true, "the public-address check passed");
  must(typeof oauth.auth.authorizationUrl === "string" ? oauth.auth.authorizationUrl.startsWith(`https://${OAUTH_HOST}/`) : true, "an authorization address, when shown, is the stand-in's");

  log("\nan address that is private (the stand-in listens on it too, so it would answer if the service reached it):");
  for (const url of [`https://${PRIVATE_HOST}/mcp`, `https://${PRIVATE_ADDRESS}/mcp`, `http://${OAUTH_HOST}/mcp`]) {
    const found = await discover({ url });
    const failed = found.checks.find((c) => c.ok === false);
    log(`  POST /v1/connectors/discover {url: ${url}} -> ok ${found.ok}; checks [${found.checks.map(checkLine).join("; ")}]; auth ${short(found.auth)}; tools ${JSON.stringify(found.tools)}`);
    must(found.ok === false && failed !== undefined, `${url} is refused`);
    must(url.startsWith("https://") ? found.checks.find((c) => c.id === "public")?.ok === false : true, `${url}: the public-address check is the one that failed`);
    must(found.tools === null || found.tools === undefined, `${url}: no tools were listed`);
  }
  const blocked = await settings("custom", "POST", "/v1/connectors/test", { url: `https://${PRIVATE_HOST}/mcp` });
  log(`  POST /v1/connectors/test {url: https://${PRIVATE_HOST}/mcp} -> ${blocked.status} ${short(blocked.json)}`);
  must(blocked.json?.ok === false && blocked.json?.code === "blocked", "the test of a private address says blocked");

  log(`\nthe key stand-in, at the address of ${entry.name}'s catalog entry (${entry.url}):`);
  const bare = await discover({ url: entry.url });
  log(`  without a key -> checks [${bare.checks.map(checkLine).join("; ")}]; auth ${short(bare.auth)}; tools ${JSON.stringify(bare.tools)}`);
  must(bare.auth?.kind === "key", `a 401 that advertises no OAuth is auth.kind key, is ${bare.auth?.kind}`);
  const bad = await discover({ url: entry.url, key: wrong, header: entry.auth.header, scheme: entry.auth.scheme });
  log(`  with a wrong key -> checks [${bad.checks.map(checkLine).join("; ")}]`);
  must(bad.checks.find((c) => c.id === "auth")?.ok === false && bad.checks.find((c) => c.id === "auth")?.code === "bad_key", "a refused key is checks[auth] ok false, code bad_key");
  const good = await discover({ url: entry.url, key, header: entry.auth.header, scheme: entry.auth.scheme });
  log(`  with the right key -> ok ${good.ok}; checks [${good.checks.map(checkLine).join("; ")}]; auth ${short(good.auth)}; tools ${(good.tools ?? []).map((t) => `${t.name}${t.readOnly === true ? " (reads)" : ""}`).join(", ")}; proposal ${short(good.proposal)}`);
  must(good.auth?.kind === "key" && Array.isArray(good.tools) && good.tools.some((t) => t.name === entry.check.tool), "the right key lists the tools, the entry's check tool among them");
  must(good.proposal?.[entry.check.tool] === "free", "the check tool is proposed as free");
}

// ---- phase: oauth (iii) ---------------------------------------------------------------------------------------------------------------

/** Keeps the cookies a response of the head set, as a browser's jar does. */
function keepCookies(jar, headers) {
  for (const line of headers.getSetCookie?.() ?? []) jar.set(line.split("=")[0], line.split(";")[0].slice(line.indexOf("=") + 1));
}

/**
 * The person's sign-in as a browser does it: the authorization address the head gave, redirects followed by hand, the cookies the head set kept, the head's own address in place of its public name.
 * `started` is the head's answer that gave the address (`reinitialize`): it sets the flow's CSRF cookie and the session cookie, which the callback demands back (without them it ends at
 * `/oauth/error?error=csrf_validation_failed`).
 */
async function followSignIn(head, person, oauthUrl, started) {
  const cookies = new Map();
  keepCookies(cookies, started);
  let url = new URL(oauthUrl);
  const hops = [];
  for (let hop = 0; hop < 10; hop += 1) {
    const isHead = url.pathname.startsWith("/api/mcp/") || url.pathname.startsWith("/oauth/");
    const target = isHead ? new URL(url.pathname + url.search, HEAD) : url;
    const res = await fetch(target, {
      redirect: "manual",
      headers: { "user-agent": BROWSER_UA, ...(isHead ? { authorization: `Bearer ${head.token(person)}`, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
    record(await res.text().catch(() => ""));
    if (isHead) keepCookies(cookies, res.headers);
    const names = [...target.searchParams.keys()].join(",");
    hops.push(`${res.status} ${isHead ? "head" : target.host}${target.pathname}${names ? ` ?${names}` : ""}`);
    const next = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && next) {
      url = new URL(next, target);
      if (url.pathname.startsWith("/oauth/")) {
        hops.push(`-> the head's ${url.pathname}${url.searchParams.get("error") ? ` error=${url.searchParams.get("error")}` : ""}`);
        return { hops, final: url.pathname, error: url.searchParams.get("error") };
      }
      continue;
    }
    return { hops, final: target.pathname, error: null };
  }
  throw new Error("NOT AS EXPECTED: the sign-in redirected more than ten times");
}

async function phaseOauth(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const head = headClient();
  let state = await stateOf(settings, "custom");
  const voice = 0;
  log(`adding the OAuth stand-in by its address, as custom (connectors.add_custom only), the way the custom wizard builds it: a server with auth {kind: oauth}, gateUnclassified true, readTools [] (the tools are not listable before sign-in), mounted on voice ${state.config.voices[voice].id}`);
  const request = additionRequest({ server: customOauthServer(NOTES, OAUTH_URL, "Proof notes"), voice, revision: state.revision });
  const added = await settings("custom", "POST", "/v1/changes", request);
  must(added.status === 200 && added.json.unchanged === false && added.json.job?.id, `POST /v1/changes answered ${added.status} ${short(added.text)}`);
  log(`POST /v1/changes -> 200, restart class ${added.json.restart}, job ${added.json.job.id}, summary ${short(added.json.summary?.map((s) => s.path) ?? [])}`);
  await waitJob(settings, added.json.job.id, "adding the OAuth stand-in");
  await waitHead();
  state = await stateOf(settings, "custom");
  const saved = serverOf(state, NOTES);
  must(saved && saved.auth.kind === "oauth" && saved.gateUnclassified === true && (saved.readTools ?? []).length === 0, `the server is saved as built: ${short(saved)}`);
  log(`GET /v1/state: ${NOTES} is a connector with auth ${JSON.stringify(saved.auth)}, gateUnclassified ${saved.gateUnclassified}, readTools ${JSON.stringify(saved.readTools ?? [])}`);

  log("\nbefore the person signs in (the head's own routes, as custom):");
  const before = await until("the head answers its connection status", async () => {
    const res = await head("custom", "GET", `/api/mcp/connection/status/${NOTES}`);
    return res.status === 200 ? res : null;
  }, { timeoutMs: 120_000, everyMs: 3000 });
  log(`  GET /api/mcp/connection/status/${NOTES} -> ${short({ connectionStatus: before.json.connectionStatus, requiresOAuth: before.json.requiresOAuth })}`);
  must(before.json.connectionStatus !== "connected", "the person is not connected before signing in");
  const checkBefore = await head("custom", "POST", `/api/tenant/connectors/${NOTES}/check`, {});
  log(`  POST /api/tenant/connectors/${NOTES}/check -> ${checkBefore.status} ${short({ ok: checkBefore.json?.ok, state: checkBefore.json?.state, code: checkBefore.json?.code, tools: checkBefore.json?.tools?.length })}`);
  must(checkBefore.json?.state === "needs_sign_in", `the check says needs_sign_in before the sign-in, says ${checkBefore.json?.state}`);

  log("\nsigning in through the head's own sign-in:");
  const reinit = await head("custom", "POST", `/api/mcp/${NOTES}/reinitialize`, {});
  must(reinit.status === 200 && reinit.json.oauthRequired === true && typeof reinit.json.oauthUrl === "string", `reinitialize answered ${reinit.status} ${short(reinit.text)}`);
  const authUrl = new URL(reinit.json.oauthUrl);
  log(`  POST /api/mcp/${NOTES}/reinitialize -> 200 oauthRequired true, oauthUrl ${authUrl.origin}${authUrl.pathname} (${[...authUrl.searchParams.keys()].join(", ")}), flowId present: ${Boolean(reinit.json.flowId)}`);
  if (authUrl.host === OAUTH_HOST) {
    const redirect = authUrl.searchParams.get("redirect_uri");
    log(`  the authorization request names redirect_uri ${redirect}, code_challenge_method ${authUrl.searchParams.get("code_challenge_method")}, resource ${authUrl.searchParams.get("resource")}`);
    must(authUrl.searchParams.get("code_challenge_method") === "S256", "the head asks with PKCE S256");
    must(new URL(redirect).pathname === `/api/mcp/${NOTES}/oauth/callback`, "the redirect address is the head's callback for this server");
  }
  const walked = await followSignIn(head, "custom", reinit.json.oauthUrl, reinit.headers);
  for (const hop of walked.hops) log(`  ${hop}`);
  must(walked.error === null && walked.final === "/oauth/success", `the sign-in ended at ${walked.final}${walked.error ? ` with error ${walked.error}` : ""}`);
  const connected = await until("the head reports the person connected", async () => {
    const res = await head("custom", "GET", `/api/mcp/connection/status/${NOTES}`);
    return res.json?.connectionStatus === "connected" ? res : null;
  }, { timeoutMs: 90_000, everyMs: 2000 });
  log(`  GET /api/mcp/connection/status/${NOTES} -> ${short({ connectionStatus: connected.json.connectionStatus, requiresOAuth: connected.json.requiresOAuth, authorizationState: connected.json.authorizationState })}`);
}

// ---- phase: tools (iv, v) -------------------------------------------------------------------------------------------------------------

const READ_TOOLS = ["get_note", "list_notes"];
const WRITE_TOOLS = ["create_note", "delete_note"];
const globToRegex = (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
const matches = (patterns, name) => patterns.some((p) => globToRegex(p).test(name));

async function phaseTools(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const head = headClient();
  const route = `/api/tenant/connectors/${NOTES}/check`;

  log("the head's check route, as custom, signed in (the connection state, tools/list, and one read call when the tool runs freely):");
  const first = await head("custom", "POST", route, {});
  must(first.status === 200 && first.json.ok === true && first.json.state === "connected", `the check answered ${first.status} ${short(first.text)}`);
  const byName = Object.fromEntries(first.json.tools.map((t) => [t.name, t]));
  log(`  POST ${route} {} -> 200 ok true, state connected, ${first.json.tools.length} tools: ${first.json.tools.map((t) => `${t.name} (readOnly ${t.readOnly})`).join(", ")}`);
  must(first.json.tools.length === 4, "four tools");
  must(byName.list_notes.readOnly === true && byName.get_note.readOnly === true && byName.create_note.readOnly === false && byName.delete_note.readOnly === null, "readOnly follows annotations.readOnlyHint: true, true, false, and null for the tool with no annotations");
  const recorded = (await stateOf(settings, "custom")).connectorChecks?.[NOTES];
  log(`  GET /v1/state connectorChecks.${NOTES}: ${short(recorded)}`);
  must(recorded?.ok === true && recorded.tools === 4, "the service recorded the check (ok, 4 tools)");

  log("\nbefore the classification nothing runs freely (gateUnclassified true, readTools []):");
  const earlier = await head("custom", "POST", route, { tool: "list_notes", arguments: {} });
  log(`  POST ${route} {tool: list_notes} -> ${earlier.status} ${short({ ok: earlier.json?.ok, code: earlier.json?.code })}`);
  must(earlier.status === 400 && earlier.json?.code === "tool_not_free", "a tool that is not on Runs freely is refused with 400 tool_not_free, even a read");

  log("\nthe person confirms the tools: the two that read run freely, the other two ask first (POST /v1/connectors/<name>/classify, as custom):");
  let state = await stateOf(settings, "custom");
  const strangers = await settings("supported", "POST", `/v1/connectors/${NOTES}/classify`, { readTools: READ_TOOLS, expectedRevision: state.revision });
  log(`  as supported: POST /v1/connectors/${NOTES}/classify -> ${strangers.status} ${short(strangers.json?.message ?? strangers.text)}`);
  must(strangers.status === 403, "a person who lacks connectors.add_custom cannot classify the connector");
  const classified = await settings("custom", "POST", `/v1/connectors/${NOTES}/classify`, { readTools: READ_TOOLS, expectedRevision: state.revision });
  must(classified.status === 200 && classified.json.job?.id, `classify answered ${classified.status} ${short(classified.text)}`);
  log(`  as custom: POST /v1/connectors/${NOTES}/classify {readTools: ${JSON.stringify(READ_TOOLS)}} -> 200, job ${classified.json.job.id}, restart ${classified.json.restart}`);
  await waitJob(settings, classified.json.job.id, "classifying the OAuth stand-in's tools");
  await waitHead();
  state = await stateOf(settings, "custom");
  must(JSON.stringify([...(serverOf(state, NOTES).readTools ?? [])].sort()) === JSON.stringify(READ_TOOLS) && serverOf(state, NOTES).gateUnclassified === true, `readTools is ${short(serverOf(state, NOTES).readTools)}`);
  const again = await settings("custom", "POST", `/v1/connectors/${NOTES}/classify`, { readTools: [...READ_TOOLS, "create_note"], expectedRevision: state.revision });
  log(`  a second classification (the pending record was used up) -> ${again.status} ${short(again.json?.message ?? again.text)}`);
  must(again.status === 403 || again.status === 409, "the connector is classified once: a second call is refused");

  log("\nwhat the rendered configuration says (endpoints.agents.toolApproval in librechat.yaml, as the head loads it):");
  const rendered = join(L.state, "librechat.yaml");
  must(existsSync(rendered), `${rendered} exists`);
  const policy = parseYaml(readFileSync(rendered, "utf8")).endpoints?.agents?.toolApproval;
  const allowOfServer = (policy?.allow ?? []).filter((p) => p.endsWith(`_mcp_${NOTES}`));
  log(`  mode ${policy?.mode}; enabled ${policy?.enabled}; allow, the ${NOTES} entries: ${JSON.stringify(allowOfServer)}; ask ${JSON.stringify(policy?.ask)}; deny ${JSON.stringify(policy?.deny)}`);
  must(policy?.mode === "default", "the policy's mode is default (a tool nobody listed asks)");
  must(JSON.stringify([...allowOfServer].sort()) === JSON.stringify(READ_TOOLS.map((t) => `${t}_mcp_${NOTES}`).sort()), "the allow list carries exactly get_note and list_notes for this server");
  for (const tool of WRITE_TOOLS) must(!matches(policy.allow, `${tool}_mcp_${NOTES}`), `${tool}_mcp_${NOTES} is allowed by no pattern of the list`);
  must(!(policy.allow ?? []).includes(`*_mcp_${NOTES}`), "the server is not allowed whole");
  writeFileSync(`${PROOF}/policy.json`, JSON.stringify({ policy, server: NOTES, free: READ_TOOLS, asks: WRITE_TOOLS }));
  log(`  so get_note and list_notes run freely, and create_note and delete_note match no allow pattern: the mode makes them ask (the runner runs the head's own decision function on this block next)`);

  log("\nthe head's check route after the classification (the one read call runs; a write is refused before it is made):");
  const one = await head("custom", "POST", route, { tool: "get_note", arguments: { id: "n2" } });
  log(`  POST ${route} {tool: get_note} -> ${one.status} ${short({ ok: one.json?.ok, call: one.json?.call })}`);
  must(one.status === 200 && one.json.call?.ok === true, "get_note ran");
  const call = await head("custom", "POST", route, { tool: "list_notes", arguments: {} });
  log(`  POST ${route} {tool: list_notes} -> ${call.status} ${short({ ok: call.json?.ok, state: call.json?.state, tools: call.json?.tools?.length, call: call.json?.call })}`);
  must(call.status === 200 && call.json.ok === true && call.json.call?.ok === true && call.json.call.count === 3, "the read call ran and found 3 notes");
  for (const tool of WRITE_TOOLS) {
    const refused = await head("custom", "POST", route, { tool, arguments: tool === "create_note" ? { title: "must not be written" } : { id: "n1" } });
    log(`  POST ${route} {tool: ${tool}} -> ${refused.status} ${short({ ok: refused.json?.ok, code: refused.json?.code })}`);
    must(refused.status === 400 && refused.json?.code === "tool_not_free", `${tool} is refused with 400 tool_not_free`);
  }
  const checked = (await stateOf(settings, "custom")).connectorChecks?.[NOTES];
  log(`  GET /v1/state connectorChecks.${NOTES}: ${short(checked)}`);
  must(checked?.ok === true && checked.call?.ok === true && checked.call.count === 3, "the last check carries the read call (ok, 3)");
}

// ---- phase: catalog (vi) --------------------------------------------------------------------------------------------------------------

const KEY_NAME = "github";
const KEY_REF = "CONN_GITHUB_KEY";

async function phaseCatalog(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const head = headClient();
  const { key, wrong } = secrets();
  const entry = keyEntry();
  must(entry.id === KEY_NAME, `the first key entry is ${KEY_NAME}, is ${entry.id}: the names of this proof follow it`);
  const tool = entry.check.tool;

  log(`the catalog's first entry that wants a key: ${entry.id} (${entry.url}, ${entry.auth.header}: ${entry.auth.scheme} <key>), check tool ${tool}, ${entry.readTools.length} read-tool patterns`);
  log("the test of that entry as supported (POST /v1/connectors/test {catalog, key}); the address, header and scheme come from the entry:");
  for (const [label, body, expect] of [["no key", { catalog: entry.id }, false], ["a wrong key", { catalog: entry.id, key: wrong }, false], ["the right key", { catalog: entry.id, key }, true]]) {
    const res = await settings("supported", "POST", "/v1/connectors/test", body);
    log(`  ${label} -> ${res.status} ${short(res.json)}`);
    must(res.status === 200 && res.json.ok === expect, `${label}: ok is ${expect}`);
    if (!expect) must(["auth", "bad_key"].includes(res.json.code), `${label} says code auth or bad_key, says ${res.json.code}`);
    else must(typeof res.json.tools === "number" && res.json.tools >= 2, "the right key says ok with a tool count");
  }

  const server = catalog.serverFor(entry, { name: KEY_NAME, refs: { key: KEY_REF } });
  must(catalog.match(server) === entry.id, "the catalog recognises the server it built (serverFor and match agree)");
  log(`\nthe wizard's change: credential ${KEY_REF}, server ${JSON.stringify(server)} mounted on the first voice; catalog.match(server) -> ${catalog.match(server)}`);
  let state = await stateOf(settings);
  const request = (revision) => additionRequest({ server, voice: 0, revision, credential: { ref: KEY_REF, value: key } });

  const adder = await (async () => {
    const tries = await settings("supported", "POST", "/v1/changes", request(state.revision));
    if (tries.status === 200) {
      log(`  as supported (connectors.add_supported only): POST /v1/changes -> 200: a person with add_supported alone adds a catalog connector that has a key`);
      return { person: "supported", res: tries };
    }
    refusedFor(tries, "credentials.write", "as supported (connectors.add_supported only): POST /v1/changes {the catalog connector and its key}");
    state = await stateOf(settings);
    must(!hasServer(state, KEY_NAME), "the refused change saved no server");
    must(!existsSync(join(L.credentialDir, `${KEY_REF.toLowerCase()}.secret`)), "and no credential file was made");
    log("  nothing was saved: no server, no credential file. A key is a credential, and writing a credential is credentials.write (connector-adds.mjs: 'a key for the new connector is still credentials.write')");
    const kept = await settings("keyholder", "POST", "/v1/changes", request(state.revision));
    must(kept.status === 200 && kept.json.job?.id, `as keyholder: POST /v1/changes answered ${kept.status} ${short(kept.text)}`);
    log(`  as keyholder (connectors.add_supported and credentials.write): POST /v1/changes -> 200, job ${kept.json.job.id}`);
    return { person: "keyholder", res: kept };
  })();
  await waitJob(settings, adder.res.json.job.id, `adding ${KEY_NAME} from the catalog`);
  await waitHead();
  state = await stateOf(settings);
  const saved = serverOf(state, KEY_NAME);
  must(saved && catalog.match(saved) === entry.id, "the saved server is still exactly what the catalog entry produces");
  log(`  saved: ${KEY_NAME} auth ${JSON.stringify(saved.auth)}; catalog.match(saved) -> ${catalog.match(saved)}; state.credentials lists ${KEY_REF} as ${short(state.credentials.find((c) => c.ref === KEY_REF))}`);
  const list = await settings("supported", "GET", "/v1/connectors/catalog");
  const listed = list.json.entries.find((e) => e.id === entry.id);
  must(list.status === 200 && listed.added.includes(KEY_NAME), `the catalog lists ${entry.id} as added by ${KEY_NAME}`);
  log(`  GET /v1/connectors/catalog as supported: ${entry.id}.added = ${JSON.stringify(listed.added)} (the card says "Added")`);

  log(`\nthe head's check route reaches it as the person that added it (${adder.person}) and as supported, over the head's own connection with the key from its environment:`);
  const route = `/api/tenant/connectors/${KEY_NAME}/check`;
  for (const person of [adder.person, ...(adder.person === "supported" ? [] : ["supported"])]) {
    const res = await head(person, "POST", route, { tool, arguments: entry.check.arguments });
    log(`  as ${person}: POST ${route} {tool: ${tool}} -> ${res.status} ${short({ ok: res.json?.ok, state: res.json?.state, tools: res.json?.tools?.map((t) => t.name), call: res.json?.call })}`);
    must(res.status === 200 && res.json.ok === true && res.json.state === "connected", `the check as ${person} connected`);
    must(res.json.tools.some((t) => t.name === tool) && res.json.call?.ok === true && res.json.call.count === 3, `the check as ${person} called ${tool} and found 3 items`);
  }
  const write = await head(adder.person, "POST", route, { tool: "proof_write_item", arguments: {} });
  log(`  as ${adder.person}: POST ${route} {tool: proof_write_item} -> ${write.status} ${short({ ok: write.json?.ok, code: write.json?.code })}`);
  must(write.status === 400 && write.json?.code === "tool_not_free", "a tool the entry does not list as a read is refused by the check route");
  const kept = (await stateOf(settings, "supported")).connectorChecks?.[KEY_NAME];
  log(`  GET /v1/state connectorChecks.${KEY_NAME}: ${short(kept)}`);
  must(kept?.ok === true && kept.tools === 2 && kept.call?.ok === true && kept.call.count === 3, "the record is in connectorChecks (ok, 2 tools, the call found 3)");
  const saveTest = await settings(adder.person, "POST", "/v1/connectors/test", { server: KEY_NAME });
  log(`  as ${adder.person}: POST /v1/connectors/test {server: ${KEY_NAME}} (the saved key) -> ${saveTest.status} ${short(saveTest.json)}`);
  must(saveTest.json?.ok === true, "the saved key works from the service too");

  const second = oauthEntry();
  log(`\nand a catalog connector that needs no key (${second.id}, ${second.auth.kind === "oauth" ? "OAuth with dynamic registration" : second.auth.kind}) is what connectors.add_supported alone adds:`);
  const linear = catalog.serverFor(second, { name: second.id });
  state = await stateOf(settings);
  const done = await settings("supported", "POST", "/v1/changes", additionRequest({ server: linear, voice: 0, revision: state.revision }));
  must(done.status === 200 && done.json.job?.id, `as supported: POST /v1/changes {${second.id}} answered ${done.status} ${short(done.text)}`);
  log(`  as supported (connectors.add_supported only): POST /v1/changes {${second.id}} -> 200, job ${done.json.job.id}`);
  await waitJob(settings, done.json.job.id, `adding ${second.id} from the catalog`);
  await waitHead();
  const after = await settings("supported", "GET", "/v1/connectors/catalog");
  must(after.json.entries.find((e) => e.id === second.id).added.includes(second.id), `${second.id} is listed as added`);
  const early = await head("supported", "POST", `/api/tenant/connectors/${second.id}/check`, {});
  log(`  GET /v1/connectors/catalog: ${second.id}.added = ${JSON.stringify(after.json.entries.find((e) => e.id === second.id).added)}; as supported: POST /api/tenant/connectors/${second.id}/check -> ${early.status} ${short({ ok: early.json?.ok, state: early.json?.state })} (the person signs in next, in the wizard)`);
  must(early.json?.state === "needs_sign_in", `${second.id} needs a sign-in, says ${early.json?.state}`);
  writeFileSync(`${PROOF}/state.json`, JSON.stringify({ adder: adder.person, second: second.id }));
}

// ---- phase: refusals (vii) ------------------------------------------------------------------------------------------------------------

async function phaseRefusals(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const entry = keyEntry();
  const second = oauthEntry();
  const untouched = async (what, run) => {
    const before = await stateOf(settings);
    const res = await run(before);
    const after = await stateOf(settings);
    must(after.revision === before.revision, `${what}: the revision moved (${before.revision} -> ${after.revision})`);
    return res;
  };

  log("an address that is not the catalog's, as supported (connectors.add_supported only): custom, so refused:");
  await untouched("address by supported", async (state) => refusedFor(await settings("supported", "POST", "/v1/changes", additionRequest({ server: customOauthServer("elsewhere", OAUTH_URL, "Elsewhere"), voice: 0, revision: state.revision })), "connectors.add_custom", "a server at https://oauth-stub.example.test/mcp, any name"));
  const disguised = { ...catalog.serverFor(second, { name: "linear-two" }), readTools: [...second.readTools, "create_*"] };
  must(catalog.match(disguised) === null, "a catalog address with one more tool run freely is not the catalog's");
  await untouched("disguised by supported", async (state) => refusedFor(await settings("supported", "POST", "/v1/changes", additionRequest({ server: disguised, voice: 0, revision: state.revision })), "connectors.add_custom", `${second.id}'s address with 'create_*' added to the tools that run freely`));
  const named = customOauthServer(`${second.id}-three`, "https://mcp.example.test/mcp", second.name);
  await untouched("named like an entry", async (state) => refusedFor(await settings("supported", "POST", "/v1/changes", additionRequest({ server: named, voice: 0, revision: state.revision })), "connectors.add_custom", `another address titled ${second.name}`));

  log(`\na catalog connector as custom (connectors.add_custom only): supported, so refused:`);
  await untouched("catalog by custom", async (state) => refusedFor(await settings("custom", "POST", "/v1/changes", additionRequest({ server: catalog.serverFor(second, { name: `${second.id}-custom` }), voice: 0, revision: state.revision })), "connectors.add_supported", `${second.id}, exactly as the catalog builds it`));
  const { key } = secrets();
  await untouched("catalog with key by custom", async (state) => refusedFor(await settings("custom", "POST", "/v1/changes", additionRequest({ server: catalog.serverFor(entry, { name: "github-custom", refs: { key: "CONN_GITHUB_CUSTOM_KEY" } }), voice: 0, revision: state.revision, credential: { ref: "CONN_GITHUB_CUSTOM_KEY", value: key } })), "connectors.add_supported", `${entry.id} with a key`));

  log("\nan edit of a connector that exists (the timeout of each), by each adder, and the mount of a connector on a voice that lacks it:");
  for (const person of ["custom", "supported", "keyholder"]) {
    for (const name of [NOTES, KEY_NAME]) {
      await untouched(`edit by ${person}`, async (state) => {
        const index = state.config.servers.findIndex((s) => s.name === name);
        const res = await settings(person, "POST", "/v1/changes", { ops: [{ op: "set", path: ["servers", index, "timeout"], value: 45000 }], expectedRevision: state.revision });
        refusedFor(res, "settings.write", `as ${person}: servers[${name}].timeout 60000 -> 45000`);
      });
    }
  }
  await untouched("removal by custom", async (state) => {
    const index = state.config.servers.findIndex((s) => s.name === NOTES);
    const res = await settings("custom", "POST", "/v1/changes", { ops: [{ op: "unset", path: ["servers", index] }], expectedRevision: state.revision });
    refusedFor(res, "settings.write", `as custom: remove ${NOTES} (the one it added)`);
  });
  const owner = await stateOf(settings);
  must(hasServer(owner, NOTES) && hasServer(owner, KEY_NAME) && hasServer(owner, second.id), "every connector is still there");
  const denied = (await settings("owner", "GET", "/v1/audit?limit=200")).json.entries.filter((e) => e.outcome === "denied");
  log(`the audit trail now holds ${denied.length} refusals; the capabilities they name: ${[...new Set(denied.map((e) => e.detail?.capability))].join(", ")}`);
}

// ---- phase: answers -------------------------------------------------------------------------------------------------------------------

async function phaseAnswers(L, tenantId) {
  const { key, wrong } = secrets();
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  for (const path of ["/v1/connectors/catalog", "/v1/state", "/v1/history?limit=50", "/v1/audit?limit=200", "/v1/jobs"]) {
    const res = await settings("owner", "GET", path);
    log(`GET ${path} -> ${res.status} (${res.text.length} bytes)`);
  }
  const head = headClient();
  for (const [name, person] of [[NOTES, "custom"], [KEY_NAME, "keyholder"]]) {
    const res = await head(person, "POST", `/api/tenant/connectors/${name}/check`, {});
    log(`POST /api/tenant/connectors/${name}/check -> ${res.status} (${res.text.length} bytes)`);
  }
  log(`answers seen by this phase: ${seen.length}; holding the key: ${countOf(key)}; holding the refused one: ${countOf(wrong)}`);
  must(countOf(key) === 0 && countOf(wrong) === 0, "the key appeared in an answer");
}

const PHASES = { "tenant-trim": phaseTenantTrim, capability: phaseCapability, discover: phaseDiscover, oauth: phaseOauth, tools: phaseTools, catalog: phaseCatalog, refusals: phaseRefusals, answers: phaseAnswers };

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "vera" }, memory: { type: "boolean", default: false } } });
  const phase = PHASES[positionals[0]];
  if (!phase || !values.root) {
    process.stderr.write(`usage: steps.mjs <${Object.keys(PHASES).join("|")}> --root <dir> [--tenant <id>]\n`);
    process.exit(2);
  }
  try {
    const L = layoutFor(values.root, values.tenant);
    await phase(L, values.tenant, values);
    // What each phase's answers held, counted against the two keys made for the run. (The discovery and the catalog phases are given the right key on purpose, as a person types it; no answer may hold it.)
    if (existsSync(`${PROOF}/key`) && positionals[0] !== "tenant-trim") {
      const { key, wrong } = secrets();
      log(`(${seen.length} answers read in this phase; holding the key: ${countOf(key)}, the refused one: ${countOf(wrong)})`);
      must(countOf(key) === 0 && countOf(wrong) === 0, "the key appeared in an answer of this phase");
    }
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
