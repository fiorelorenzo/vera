// LOR-800: what the Google wizard proof (`tools/proofs/google-proof.mjs`) does INSIDE the installation, in a container of the services image with the installation's root mounted at its own
// path, on the host network (so 127.0.0.1 is the head, the Settings service and the Google accounts' own ports) and the Docker socket (to read what the engine says about a container).
// Every request goes through a door a person uses: the Settings service's HTTP API (the bearer the head holds and the signed identity of the person), the head's own routes (the person's
// session, minted inside the head by the runner) and, as the person's BROWSER, the address Google's sign-in link names (the stand-in for Google, trusted through NODE_EXTRA_CA_CERTS). The two
// calls that reach a Google account's own MCP port are the ones a client of that port makes (`tools/list`, a tool call). The client secret of each account is read from /proof/clients.json,
// used as a person's file carries it, and counted in every answer that comes back; it is never printed.
//
//   node tools/proofs/google-proof/steps.mjs <phase> --root <dir> [--tenant <id>]
//
//   tenant-trim     the tenant file without the services the proof does not use, three people and ONE Google account added the old way (a plain client file, its address pinned, port 8771)
//   compose-layer   the proof's own layer on ITS COPY of compose.yml: the throwaway CA for the `gws-accounts` container (a real install needs none)
//   doors           (2) the supporter and the custom person are refused the client upload, the sign-in and the addition; nothing is saved
//   wizard          (3) the wizard's run as the keyholder: state, catalog, client file, the change, the job, the recreated container, the sign-in through the stand-in's consent page and the pasted address
//   check           (4) `list_calendars` through the head as the person and straight at the account's port, the first account, the guard refusing the other address
//   negatives       (5) a second sign-in while another is open, the wrong account, a refused consent, an address that is not the flow's; then the first account signs in and both guards answer
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { parseDocument, parse as parseYaml } from "yaml";
import { BROWSER_UA } from "../../../src/install/admin.mjs";
import { layoutFor } from "../../../src/install/install.mjs";
import { signIdentity } from "../../../src/secrets/identity.mjs";
import { identityKeyFile } from "../../../src/secrets/identity-key.mjs";
import { catalog } from "../../../src/services/settings/connector-catalog/index.mjs";
import { clientFileText, webClientFileText } from "./clients.mjs";
import { PEOPLE, addServer, declareRoles, trimTenant } from "./tenant-edit.mjs";

/** The account added the old way, and the one the wizard adds. */
export const FIRST = Object.freeze({ name: "gws-main", label: "Main", email: "main@example.test", port: 8771, clientFile: "google-oauth-main.pat", client: "main" });
export const SECOND = Object.freeze({ name: "gws-work", label: "Work", email: "work@example.test", port: 8772, clientFile: "google-client-gws-work.secret", client: "work" });
/** Accounts that exist at the stand-in for Google besides the two above: another person's (the wrong account), and one that refuses the consent. */
export const STRANGER = "other@example.test";
export const REFUSER = "deny@example.test";
export const GWS_CONTAINER = "assistant-gws-accounts";
export const CA_DIR = "/root/proof/ca";
/** Where the CA bundle the gws-accounts container is given lives: under the install's product directory, because the docker guard refuses a bind source outside the install's own directories. */
export const BUNDLE_DIR = "/srv/assistant/product/proof-ca";

const PROOF = "/proof";
const HEAD = "http://127.0.0.1:3080";
const SETTINGS_PORT = 8328;
const ENTRY = "google-workspace";

const log = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const must = (ok, what) => {
  if (!ok) throw new Error(`NOT AS EXPECTED: ${what}`);
};
const short = (value, max = 240) => {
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
const clients = () => JSON.parse(readFileSync(`${PROOF}/clients.json`, "utf8"));
const clientOf = (account) => clients().find((c) => c.label === account.client);
const stubEntries = () => (existsSync(`${PROOF}/stub-log/requests.jsonl`) ? readFileSync(`${PROOF}/stub-log/requests.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const stubSecrets = () => (existsSync(`${PROOF}/stub-log/secrets.jsonl`) ? readFileSync(`${PROOF}/stub-log/secrets.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const googleEntries = (since = 0) => stubEntries().filter((e) => e.kind === "google").slice(since);
const stubCount = () => stubEntries().filter((e) => e.kind === "google").length;

// ---- what every answer is counted against ---------------------------------------------------------------------------------------------

/**
 * Every answer a route gave in this phase. The link of a flow is Google's own authorization address (client id, scopes, the state, the PKCE challenge): the Settings service hands it to the
 * person's browser while the flow waits, so it is the one place a `state` is meant to be; it is taken out of the text before the count, and every other occurrence is a leak.
 */
const seen = [];
const links = new Set();
const record = (text, json) => {
  let t = String(text);
  if (typeof json?.flow?.link === "string") links.add(json.flow.link);
  for (const link of links) t = t.split(JSON.stringify(link).slice(1, -1)).join("<the link>");
  seen.push(t);
  return text;
};
const countOf = (needle) => (needle ? seen.filter((text) => text.includes(needle)).length : 0);

/** The strings that must be in no answer: the client secrets the run made, and what the stand-in for Google handed out or was handed (codes, verifiers, states, tokens). */
function needles() {
  const out = new Map();
  const add = (what, value) => value && out.set(value, what);
  for (const c of clients()) add(`client secret (${c.label})`, c.secret);
  for (const e of stubSecrets()) {
    add("authorization code", e.code);
    add("PKCE verifier", e.verifier);
    add("state", e.state);
    add("access token", e.accessToken);
    add("refresh token", e.refreshToken);
  }
  return out;
}

function checkAnswers(phase) {
  const wanted = needles();
  const hits = [...wanted].map(([value, what]) => [what, countOf(value)]).filter(([, n]) => n > 0);
  log(`(${seen.length} answers read in this phase, ${wanted.size} secrets of the run looked for in them: ${hits.length === 0 ? "none held" : hits.map(([w, n]) => `${w} ${n}`).join(", ")})`);
  must(hits.length === 0, `an answer of the ${phase} phase held ${hits.map(([w]) => w).join(", ")}`);
}

// ---- who is calling -----------------------------------------------------------------------------------------------------------------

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
    const headers = { authorization: `Bearer ${bearer}`, "x-assistant-identity": signIdentity({ ...who(tenant, person), aud: "settings" }, key), "content-type": "application/json" };
    const res = await fetch(`http://127.0.0.1:${tenant.settings?.port ?? SETTINGS_PORT}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    record(text, json);
    return { status: res.status, json, text };
  };
}

/** The head's own routes as `person`: the session minted inside the head for them. */
function headClient(tenant) {
  const sessions = sessionsOf();
  return async (person, method, path, body) => {
    const found = sessions[person === "owner" ? tenant.access.owner : PEOPLE[person].email];
    if (!found) throw new Error(`no head session was minted for ${person}`);
    const res = await fetch(`${HEAD}${path}`, {
      method,
      redirect: "manual",
      headers: { "user-agent": BROWSER_UA, authorization: `Bearer ${found.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    record(text, json);
    return { status: res.status, json, text };
  };
}

// ---- the tenant file ----------------------------------------------------------------------------------------------------------------

function commitTenant(L, message) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=google-proof", "-c", "user.email=proof@example.test", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
  git("add", "-A", L.tenantDir);
  if (git("diff", "--cached", "--name-only").trim() !== "") git("commit", "-q", "-m", message);
}

const entryOf = () => catalog.get(ENTRY);

/** The server of the account added the old way: what the catalog's entry makes, except the client file, a hand-made one named as a person names it. */
function firstServer() {
  const server = catalog.serverFor(entryOf(), { name: FIRST.name, port: FIRST.port, email: FIRST.email, label: FIRST.label });
  server.hosted.clientFile = FIRST.clientFile;
  return server;
}

function phaseTenantTrim(L) {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  declareRoles(trimTenant(doc));
  addServer(doc, firstServer(), 0);
  writeFileSync(file, String(doc));
  // The old way's client file: a plain file a person put under the credentials root, 0600. (The Settings area seals its own with the vault.)
  const path = join(L.credentialDir, FIRST.clientFile);
  writeFileSync(path, `${clientFileText(clientOf(FIRST))}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  commitTenant(L, "proof: only dispatch and Settings, three people, and one Google account added by hand");
  const tenant = tenantOf(L);
  log(`tenant: features on: ${Object.entries(tenant.features).filter(([, on]) => on).map(([k]) => k).join(", ")}; servers: ${tenant.servers.map((s) => s.name).join(", ")}; domain ${tenant.domain}`);
  const first = tenant.servers.find((s) => s.name === FIRST.name);
  log(`the account added by hand: ${short(first, 600)}`);
  log(`its client file: ${path.replace(L.root, "<root>")} (plain, mode ${(statSync(path).mode & 0o777).toString(8)}, made by hand as before this change)`);
  for (const role of tenant.roles) log(`tenant role ${role.name}: ${role.members.join(", ")}; grants ${(role.grants ?? []).join(", ")}`);
  log(`the installation's owner (an administrator): ${tenant.access.owner}`);
}

/** The proof's own layer on its copy of compose.yml: the CA bundle (certifi plus the throwaway CA) and the three variables Python's HTTP clients read it from. */
function phaseComposeLayer(L) {
  const file = join(L.product, "deploy/compose/compose.yml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  const service = doc.getIn(["services", "gws-accounts"], true);
  must(service, "compose.yml has a gws-accounts service");
  const bundle = "/etc/proof-ca/bundle.pem";
  const env = ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "HTTPLIB2_CA_CERTS"].map((name) => `${name}=${bundle}`);
  for (const line of env) service.get("environment").add(doc.createNode(line));
  const mount = `${BUNDLE_DIR}:/etc/proof-ca:ro`;
  service.get("volumes").add(doc.createNode(mount));
  writeFileSync(file, String(doc));
  log(`the proof's layer on its copy of ${file.replace(L.root, "<root>")}: gws-accounts gets environment ${env.join(", ")} and volume ${mount}. A real install needs none of it: the sign-in reaches the real Google`);
}

// ---- helpers several phases use ---------------------------------------------------------------------------------------------------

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

async function waitJob(settings, id, what) {
  const job = await until(`the job of ${what}`, async () => {
    const res = await settings("owner", "GET", `/v1/jobs/${id}`);
    return res.status === 200 && ["done", "failed", "needs-rebuild"].includes(res.json.status) ? res.json : null;
  }, { timeoutMs: 900_000, everyMs: 3000 });
  log(`job ${id} (${what}): ${job.status}; steps: ${job.steps.map((s) => `${s.label} ${s.status}`).join(", ") || "none"}`);
  for (const step of job.steps) if (step.output) log(`  ${step.label}: ${short(String(step.output).split("\n").slice(-6).join(" | "), 500)}`);
  if (job.status !== "done") throw new Error(`NOT AS EXPECTED: the job of ${what} ended ${job.status}: ${job.message}`);
  return job;
}

async function waitHead() {
  await until("the head answers", async () => (await fetch(`${HEAD}/health`, { signal: AbortSignal.timeout(5000) })).ok, { timeoutMs: 420_000, everyMs: 3000 });
  await sleep(4000);
}

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const containerInfo = () => {
  const [id, started, health, label, status] = docker("inspect", "--format", '{{.Id}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{index .Config.Labels "com.assistant.gws-accounts"}}|{{.State.Status}}', GWS_CONTAINER).trim().split("|");
  return { id, started, health, label, status };
};
const gwsLogText = () => {
  try {
    return execFileSync("sh", ["-c", `docker logs ${GWS_CONTAINER} 2>&1`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    return String(e.stdout ?? "");
  }
};
const occurrences = (text, needle) => text.split(needle).length - 1;

/** One request to an account's own MCP port, as a client of that port makes it: initialize, initialized, then `tools/list` or a tool call. */
async function mcp(port, tool, args = {}) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const base = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  let session = null;
  const post = async (message) => {
    const res = await fetch(url, { method: "POST", headers: { ...base, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(message), signal: AbortSignal.timeout(60_000) });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    if (!res.ok && res.status !== 202) throw new Error(`status ${res.status} ${short(text)}`);
    if (text.trim() === "") return null;
    const data = /^\s*[{[]/.test(text) ? text : (text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).at(-1) ?? "");
    return data === "" ? null : JSON.parse(data);
  };
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "google-proof", version: "1" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  if (tool === "tools/list") {
    const answer = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    return { tools: answer?.result?.tools ?? [] };
  }
  const answer = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
  return { isError: answer?.error !== undefined || answer?.result?.isError === true, text: answer?.result?.content?.find((b) => b?.type === "text")?.text ?? JSON.stringify(answer?.error ?? "") };
}

/** The person's BROWSER at Google's consent page: the link is fetched, the redirect is read and not followed (nothing listens on `localhost:<port>` where the person's browser is). */
async function browserAt(link, { hint } = {}) {
  const url = new URL(link);
  if (hint) url.searchParams.set("login_hint", hint);
  const res = await fetch(url, { redirect: "manual", headers: { "user-agent": BROWSER_UA }, signal: AbortSignal.timeout(30_000) });
  const location = res.headers.get("location");
  await res.text();
  must(res.status === 302 && location, `the consent page answered ${res.status} (${url.host}${url.pathname})`);
  return location;
}

async function settle(settings, person, id, wanted = ["signed-in", "failed", "cancelled", "expired"]) {
  return until(`the sign-in ${id.slice(0, 6)} ends`, async () => {
    const res = await settings(person, "GET", `/v1/google-accounts/sign-ins/${id}`);
    return res.status === 200 && wanted.includes(res.json.flow.status) ? res.json.flow : null;
  }, { timeoutMs: 90_000, everyMs: 2000 });
}

const flowLine = (flow) => short({ status: flow.status, code: flow.code, as: flow.as, email: flow.email, server: flow.server, link: flow.link === null ? null : "<link>" }, 300);

// ---- phase: doors (2) ---------------------------------------------------------------------------------------------------------------

function secondServer(entry, port) {
  return catalog.serverFor(entry, { name: SECOND.name, port, email: SECOND.email, label: SECOND.label });
}

const changeFor = (server, revision) => ({ ops: [{ op: "append", path: ["servers"], value: server }, { op: "append", path: ["voices", 0, "servers"], value: server.name }], expectedRevision: revision });

async function phaseDoors(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const entry = entryOf();
  must(entry, `the catalog has ${ENTRY}`);
  const file = clientFileText(clientOf(SECOND));
  log("which doors each person holds (GET /v1/state, the capabilities the service reads from the tenant file):");
  const same = (got, want) => got.length === want.length && want.every((cap) => got.includes(cap));
  const caps = {};
  for (const person of ["owner", "keyholder", "supporter", "custom"]) {
    caps[person] = (await stateOf(settings, person)).capabilities;
    log(`  ${person} (${who(tenant, person).email}): ${caps[person].join(", ")}`);
  }
  must(same(caps.keyholder, PEOPLE.keyholder.role.grants), `keyholder holds exactly ${PEOPLE.keyholder.role.grants}`);
  must(same(caps.supporter, PEOPLE.supporter.role.grants), `supporter holds exactly ${PEOPLE.supporter.role.grants}`);
  must(same(caps.custom, PEOPLE.custom.role.grants), `custom holds exactly ${PEOPLE.custom.role.grants}`);
  must(["connectors.add_supported", "credentials.write"].every((c) => caps.owner.includes(c)), "the owner holds every capability");

  const before = await stateOf(settings, "owner");
  const sealed = join(L.credentialDir, SECOND.clientFile);
  for (const [person, capability, label] of [["supporter", "credentials.write", "holds connectors.add_supported only"], ["custom", "connectors.add_supported", "holds connectors.add_custom and credentials.write, not the supported addition"]]) {
    log(`\nthe ${person} (${label}):`);
    refusedFor(await settings(person, "GET", "/v1/google-accounts"), capability, "GET /v1/google-accounts");
    refusedFor(await settings(person, "PUT", "/v1/google-accounts/client", { server: SECOND.name, file }), capability, `PUT /v1/google-accounts/client {server: ${SECOND.name}, file: <the client JSON>}`);
    refusedFor(await settings(person, "POST", "/v1/google-accounts/sign-ins", { server: FIRST.name }), capability, `POST /v1/google-accounts/sign-ins {server: ${FIRST.name}}`);
    refusedFor(await settings(person, "POST", "/v1/changes", changeFor(secondServer(entry, 8772), before.revision)), capability, `POST /v1/changes {the Google account ${SECOND.name}, mounted on the first voice}`);
  }
  const after = await stateOf(settings, "owner");
  must(after.revision === before.revision && !(after.config.servers ?? []).some((s) => s.name === SECOND.name), "the refused changes saved nothing");
  must(!existsSync(sealed), "no client file was made");
  log(`\nnothing was saved: revision ${before.revision.slice(0, 7)} before and after, no server ${SECOND.name}, no file ${SECOND.clientFile} under the credentials root`);
  const denied = (await settings("owner", "GET", "/v1/audit?limit=200")).json.entries.filter((e) => e.outcome === "denied" && String(e.action).startsWith("google-account."));
  log(`the audit trail's refusals of Google routes: ${denied.length}, ${[...new Set(denied.map((e) => `${e.actor?.email ?? e.actor} lacked ${e.detail?.capability} (${e.action})`))].join("; ")}`);
  must(denied.length >= 6, "the audit trail records the refusals");
}

// ---- phase: wizard (3) --------------------------------------------------------------------------------------------------------------

async function phaseWizard(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const entry = entryOf();
  const second = clientOf(SECOND);
  const secret = second.secret;

  log("1. the wizard opens: the state of the Google accounts (GET /v1/google-accounts as the keyholder)");
  const first = await settings("keyholder", "GET", "/v1/google-accounts");
  must(first.status === 200 && first.json.enabled === true, `GET /v1/google-accounts answered ${first.status} ${short(first.text)}`);
  log(`  -> 200 ${short(first.json, 500)}`);
  must(first.json.nextPort === 8772, `nextPort is 8772, is ${first.json.nextPort}`);
  must(first.json.taken.includes(FIRST.name), "the first account's name is taken");
  const account = first.json.accounts.find((a) => a.server === FIRST.name);
  must(account && account.email === FIRST.email && account.port === 8771 && account.ready === true, `the first account is ready on 8771 as ${FIRST.email}: ${short(account)}`);

  log("\n2. the catalog (GET /v1/connectors/catalog as the keyholder)");
  const list = await settings("keyholder", "GET", "/v1/connectors/catalog");
  const listed = list.json.entries.find((e) => e.id === ENTRY);
  must(list.status === 200 && listed, `the catalog lists ${ENTRY}`);
  log(`  -> 200, ${list.json.entries.length} entries; ${ENTRY}: ${short({ name: listed.name, url: listed.url, host: listed.host, auth: { kind: listed.auth.kind, hosted: listed.auth.hosted, ports: listed.auth.ports, apis: listed.auth.apis?.length, appHelpSteps: listed.auth.appHelp?.en?.length }, readTools: listed.readTools.length, check: listed.check, voices: listed.voices, added: listed.added }, 700)}`);
  must(listed.url === null && listed.host === null && listed.auth.kind === "hosted", "the entry has no url and no host, and is hosted");
  must(listed.auth.ports.from === 8771 && listed.auth.ports.to === 8779, "ports 8771 to 8779");
  must(listed.readTools.includes("list_calendars") && listed.check.tool === "list_calendars", "the check is list_calendars, a read");
  must(Array.isArray(listed.added) && listed.added.length === 0, "nothing the catalog made is there yet (the account added by hand is not the catalog's: its file is not named after it)");

  log("\n3. the client file: refusals first (PUT /v1/google-accounts/client), each saves nothing");
  const refusals = [
    ["not JSON", { server: SECOND.name, file: "this is not json" }, "not_json"],
    ["a Web application client", { server: SECOND.name, file: webClientFileText(second) }, "not_desktop"],
    ["a client with no secret", { server: SECOND.name, file: JSON.stringify({ installed: { client_id: second.id } }) }, "no_client"],
    ["a name that is not a server name", { server: "Not A Name", file: clientFileText(second) }, "bad_server"],
  ];
  for (const [label, body, code] of refusals) {
    const res = await settings("keyholder", "PUT", "/v1/google-accounts/client", body);
    log(`  ${label} -> ${res.status} ${short({ ok: res.json?.ok, code: res.json?.code })}`);
    must(res.status === 422 && res.json?.code === code, `${label}: 422 ${code}, got ${res.status} ${short(res.text)}`);
  }
  const taken = await settings("keyholder", "PUT", "/v1/google-accounts/client", { server: FIRST.name, file: clientFileText(second) });
  log(`  the name of the account that exists (${FIRST.name}) -> ${taken.status} ${short({ code: taken.json?.code })}`);
  must(taken.status === 409 && taken.json?.code === "exists", "an existing server's name is refused");
  must(!readdirSync(L.credentialDir).some((f) => f.startsWith("google-client-")), "no file was made by the refusals");

  log("\n4. the client file, once (the file Google gives, as the person has it)");
  const put = await settings("keyholder", "PUT", "/v1/google-accounts/client", { server: SECOND.name, file: clientFileText(second) });
  must(put.status === 200 && put.json.saved === true && put.json.clientFile === SECOND.clientFile, `PUT answered ${put.status} ${short(put.text)}`);
  log(`  PUT /v1/google-accounts/client {server: ${SECOND.name}, file: <the JSON>} -> 200 ${short(put.json)}`);
  must(JSON.stringify(Object.keys(put.json).sort()) === JSON.stringify(["clientFile", "saved"]), "the answer is the file's name and nothing else");
  const stored = readFileSync(join(L.credentialDir, SECOND.clientFile), "utf8");
  const mode = statSync(join(L.credentialDir, SECOND.clientFile)).mode & 0o777;
  log(`  the file under the credentials root: ${stored.length} bytes, begins "${stored.slice(0, 19)}", mode ${mode.toString(8)}, holds the secret: ${stored.includes(secret)}, holds the client id: ${stored.includes(second.id)}`);
  must(stored.startsWith("assistant-vault:v2:") && !stored.includes(secret) && !stored.includes(second.id), "the file is a vault envelope");

  log("\n5. the change (POST /v1/changes as the keyholder): the server and its mount on the first voice, exactly as the wizard builds it");
  const state = await stateOf(settings, "keyholder");
  const server = secondServer(entry, first.json.nextPort);
  assert.deepStrictEqual(server, {
    name: SECOND.name,
    title: "Google Workspace Work",
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${first.json.nextPort}/mcp` },
    auth: { kind: "none" },
    chatMenu: false,
    timeout: 60000,
    identity: SECOND.email,
    fileLinks: ["/attachments/"],
    hosted: { kind: "google-workspace", clientFile: SECOND.clientFile, email: SECOND.email },
    approval: { ask: [], deny: [] },
    writeTools: [],
    gateUnclassified: true,
    readTools: entry.readTools,
  });
  must(catalog.match(server) === ENTRY, "catalog.match recognises the server the wizard builds");
  log(`  the server: ${short(server, 900)}`);
  const before = containerInfo();
  log(`  the gws-accounts container before: ${before.id.slice(0, 12)}, started ${before.started}, ${before.health}, label com.assistant.gws-accounts=${before.label}`);
  const sent = await settings("keyholder", "POST", "/v1/changes", changeFor(server, state.revision));
  must(sent.status === 200 && sent.json.unchanged === false && sent.json.job?.id, `POST /v1/changes answered ${sent.status} ${short(sent.text)}`);
  log(`  POST /v1/changes -> 200, restart class ${sent.json.restart}, job ${sent.json.job.id}, summary ${short(sent.json.summary?.map((s) => s.path) ?? [])}`);
  await waitJob(settings, sent.json.job.id, `adding ${SECOND.name}`);
  const after = await until("the recreated container is healthy", async () => {
    const c = containerInfo();
    return c.status === "running" && c.health === "healthy" && c.id !== before.id ? c : null;
  }, { timeoutMs: 480_000, everyMs: 3000 });
  log(`  the gws-accounts container after: ${after.id.slice(0, 12)}, started ${after.started}, ${after.health}, label ${after.label}`);
  must(after.id !== before.id && after.label !== before.label, "the container was recreated and its label moved (the digest of the accounts and their client files)");
  const logged = gwsLogText();
  for (const line of logged.split("\n").filter((l) => /gws-accounts: gws-\w+ listening|gws-guard: pinned/.test(l))) log(`  gws-accounts| ${line.trim()}`);
  must(logged.includes(`gws-accounts: ${SECOND.name} listening on 127.0.0.1:8772`) && logged.includes(`pinned ${SECOND.name} to ${SECOND.email}`), "the new account runs and is pinned from its first start");
  await waitHead();
  const ready = await until("both accounts answer", async () => {
    const res = await settings("keyholder", "GET", "/v1/google-accounts");
    return res.json.accounts?.length === 2 && res.json.accounts.every((a) => a.ready) ? res.json : null;
  }, { timeoutMs: 300_000, everyMs: 3000 });
  log(`  GET /v1/google-accounts -> ${short(ready, 600)}`);
  must(ready.nextPort === 8773, "the next free port is 8773");
  const saved = (await stateOf(settings, "keyholder")).config.servers.find((s) => s.name === SECOND.name);
  for (const key of Object.keys(server)) must(JSON.stringify(saved?.[key]) === JSON.stringify(server[key]), `the saved server's ${key} is as built`);
  const again = (await settings("keyholder", "GET", "/v1/connectors/catalog")).json.entries.find((e) => e.id === ENTRY);
  log(`  GET /v1/connectors/catalog: ${ENTRY}.added = ${JSON.stringify(again.added)} (the card says "Added", and the wizard can add another)`);
  must(JSON.stringify(again.added) === JSON.stringify([SECOND.name]), "the catalog lists the account as added");

  log("\n6. the sign-in (POST /v1/google-accounts/sign-ins as the keyholder; no browser harness here, so the paste path)");
  const started = await settings("keyholder", "POST", "/v1/google-accounts/sign-ins", { server: SECOND.name });
  must(started.status === 200 && started.json.flow.status === "waiting", `sign-ins answered ${started.status} ${short(started.text)}`);
  const flow = started.json.flow;
  const link = new URL(flow.link);
  log(`  -> 200 ${flowLine(flow)}; link ${link.origin}${link.pathname} (${[...link.searchParams.keys()].join(", ")})`);
  must(link.host === "accounts.google.com" && link.pathname === "/o/oauth2/auth", "the link is at accounts.google.com");
  must(link.searchParams.get("client_id") === second.id, "the link names the client id of the uploaded file: the vault's file reached the container opened");
  must(link.searchParams.get("redirect_uri") === `http://localhost:${SECOND.port}/oauth2callback` && link.searchParams.get("code_challenge_method") === "S256" && link.searchParams.get("login_hint") === SECOND.email && link.searchParams.get("state"), "redirect_uri, PKCE S256, the pinned address as login_hint and a state");
  must(flow.profile === null && flow.email === SECOND.email, "no browser profile, the pinned address");
  const outsider = await settings("owner", "GET", `/v1/google-accounts/sign-ins/${flow.id}`);
  log(`  the owner reads the keyholder's sign-in -> ${outsider.status} ${short(outsider.json?.message)}`);
  must(outsider.status === 404, "a sign-in is its owner's alone");

  log("\n7. the person's browser: the link is opened at Google (the stand-in), the redirect to localhost is read, and its address is pasted back");
  const mark = stubCount();
  const redirect = await browserAt(flow.link);
  const target = new URL(redirect);
  log(`  GET ${link.host}${link.pathname} -> 302 ${target.origin}${target.pathname} (${[...target.searchParams.keys()].join(", ")})`);
  must(target.origin === `http://localhost:${SECOND.port}` && target.pathname === "/oauth2callback" && target.searchParams.get("state") === link.searchParams.get("state") && target.searchParams.get("code"), "the redirect is the account's own localhost address with the flow's state and a code");
  const pasted = await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${flow.id}/address`, { address: redirect });
  must(pasted.status === 200, `address answered ${pasted.status} ${short(pasted.text)}`);
  log(`  POST /v1/google-accounts/sign-ins/<id>/address {address: <that address>} -> 200 ${flowLine(pasted.json.flow)}`);
  const done = pasted.json.flow.status === "linking" ? await settle(settings, "keyholder", flow.id) : pasted.json.flow;
  must(done.status === "signed-in" && done.code === null && done.as === SECOND.email && done.email === SECOND.email && done.link === null, `the sign-in ended ${flowLine(done)}`);
  log(`  the flow: ${flowLine(done)}: signed in as the pinned address ${SECOND.email}`);

  log("\nwhat the stand-in for Google saw:");
  const saw = googleEntries(mark);
  for (const e of saw) log(`  stub| ${e.host} ${e.step} ${e.grant ?? ""}: client ${e.client ?? "-"} ${e.outcome ?? e.credential} ${e.pkce ? `pkce ${e.pkce}` : ""} ${e.account ?? ""} -> ${e.status}`);
  const exchange = saw.find((e) => e.step === "token" && e.grant === "authorization_code");
  must(exchange?.outcome === "ok" && exchange.client === SECOND.client && exchange.pkce === "verified", "the stand-in saw the code exchange with the uploaded client's id and secret and a valid S256 verifier");
  const handed = stubSecrets().filter((e) => e.kind === "exchange" && e.client === SECOND.client);
  must(handed.length === 1 && handed[0].clientSecret === secret && handed[0].verifier.length >= 43, "the secret the container sent is the one in the file the person uploaded (it reached the container through the vault and the copy)");
  must(saw.some((e) => e.step === "userinfo" && e.credential === "ok" && e.account === SECOND.email), "the container asked who the token belongs to, with it");
}

// ---- phase: check (4) ---------------------------------------------------------------------------------------------------------------

async function phaseCheck(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const head = headClient(tenant);
  const route = `/api/tenant/connectors/${SECOND.name}/check`;

  log(`the head's check route as the keyholder (the connection, tools/list and the entry's one read call, list_calendars):`);
  const mark = stubCount();
  const res = await until("the check answers", async () => {
    const r = await head("keyholder", "POST", route, { tool: "list_calendars", arguments: {} });
    return r.status === 200 ? r : null;
  }, { timeoutMs: 180_000, everyMs: 5000 });
  log(`  POST ${route} {tool: list_calendars} -> 200 ${short({ ok: res.json.ok, state: res.json.state, tools: res.json.tools?.length, call: res.json.call }, 400)}`);
  must(res.json.ok === true && res.json.state === "connected" && res.json.tools.some((t) => t.name === "list_calendars") && res.json.call?.ok === true, "the check connected, listed the tools and ran list_calendars");
  const write = await head("keyholder", "POST", route, { tool: "send_gmail_message", arguments: {} });
  log(`  POST ${route} {tool: send_gmail_message} -> ${write.status} ${short({ ok: write.json?.ok, code: write.json?.code })}`);
  must(write.status === 400 && write.json?.code === "tool_not_free", "a tool that sends is refused by the check route before any connection");
  const recorded = (await stateOf(settings, "keyholder")).connectorChecks?.[SECOND.name];
  log(`  GET /v1/state connectorChecks.${SECOND.name}: ${short(recorded)}`);
  must(recorded?.ok === true && recorded.call?.ok === true, "the service recorded the check");
  const saw = googleEntries(mark).filter((e) => e.step === "calendarList");
  for (const e of saw) log(`  stub| ${e.host} ${e.path}: credential ${e.credential}, account ${e.account}, ${e.calendars} calendars -> ${e.status}`);
  must(saw.some((e) => e.credential === "ok" && e.account === SECOND.email), "the stand-in saw the calendar list asked for with the account's own token");

  log(`\nstraight at the accounts' own ports (what doctor and the head's sync do, and a tool call):`);
  const listed = {};
  for (const account of [SECOND, FIRST]) {
    const { tools } = await mcp(account.port, "tools/list");
    listed[account.name] = tools.length;
    log(`  ${account.name} (127.0.0.1:${account.port}) tools/list -> ${tools.length} tools, list_calendars among them: ${tools.some((t) => t.name === "list_calendars")}`);
    must(tools.length > 20 && tools.some((t) => t.name === "list_calendars"), `${account.name} answers tools/list`);
  }
  must(listed[SECOND.name] === listed[FIRST.name], "both accounts list the same tools");
  const calendars = await mcp(SECOND.port, "list_calendars", {});
  log(`  ${SECOND.name} list_calendars {} -> ${short(calendars.text, 400)}`);
  must(!calendars.isError && calendars.text.includes(SECOND.email) && calendars.text.includes("Stub calendar of work"), "list_calendars returns the stand-in's calendars of the account");

  log(`\nthe first account (added by hand) still answers, and still has its own pin:`);
  const wrong = await mcp(FIRST.port, "list_calendars", { user_google_email: SECOND.email });
  log(`  ${FIRST.name} list_calendars {user_google_email: ${SECOND.email}} -> isError ${wrong.isError}: ${short(wrong.text, 400)}`);
  must(wrong.isError && wrong.text.includes(`${FIRST.name} is pinned to the Google account ${FIRST.email}`) && wrong.text.includes(`call ${SECOND.name} instead`), `the guard of ${FIRST.name} refuses ${SECOND.email} and names ${SECOND.name}, the server that holds it`);
  const own = await mcp(FIRST.port, "list_calendars", {});
  log(`  ${FIRST.name} list_calendars {} (not signed in yet) -> isError ${own.isError}: ${short(own.text, 200)}`);
  must(!own.text.includes("Stub calendar"), "the first account has no sign-in of its own yet, and did not answer with the other's calendars");
}

// ---- phase: negatives (5) -----------------------------------------------------------------------------------------------------------

async function phaseNegatives(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  const head = headClient(tenant);
  const open = async (person, server = FIRST.name) => settings(person, "POST", "/v1/google-accounts/sign-ins", { server });
  const callbacksSeen = () => occurrences(gwsLogText(), "OAuth callback: Received authorization code");

  log(`1. two people at one account (${FIRST.name}):`);
  const f1 = await open("keyholder");
  must(f1.status === 200 && f1.json.flow.status === "waiting", `the keyholder's sign-in: ${f1.status} ${short(f1.text)}`);
  log(`  keyholder POST /v1/google-accounts/sign-ins {server: ${FIRST.name}} -> 200 ${flowLine(f1.json.flow)}`);
  const busy = await open("owner");
  log(`  owner (every capability) POST the same, while the keyholder's is open -> ${busy.status} ${short({ code: busy.json?.code, message: busy.json?.message })}`);
  must(busy.status === 409 && busy.json?.code === "flow_busy", "another person is refused while a sign-in is open");
  for (const [method, path] of [["GET", `/v1/google-accounts/sign-ins/${f1.json.flow.id}`], ["DELETE", `/v1/google-accounts/sign-ins/${f1.json.flow.id}`], ["POST", `/v1/google-accounts/sign-ins/${f1.json.flow.id}/address`]]) {
    const r = await settings("owner", method, path, method === "POST" ? { address: "http://localhost:8771/oauth2callback" } : undefined);
    must(r.status === 404, `the owner's ${method} of the keyholder's sign-in is 404, is ${r.status}`);
  }
  log("  the owner can neither read, cancel nor give an address to the keyholder's sign-in (404 each)");
  const f2 = await open("keyholder");
  const earlier = await settings("keyholder", "GET", `/v1/google-accounts/sign-ins/${f1.json.flow.id}`);
  log(`  the keyholder starts again: a new flow, and the earlier one is ${earlier.json.flow.status}`);
  must(f2.status === 200 && earlier.json.flow.status === "cancelled", "a person's own earlier sign-in ends when they start another");
  const flow = f2.json.flow;
  const state = new URL(flow.link).searchParams.get("state");

  log(`\n2. an address that is not this flow's (bad_address is soft: the flow goes on waiting; the stand-in for Google and the account see nothing):`);
  const markStub = stubCount();
  const markCallbacks = callbacksSeen();
  const fake = `fake-code-${"c".repeat(24)}`;
  const other = `st-${"o".repeat(30)}`;
  const addresses = [
    ["another state", `http://localhost:${FIRST.port}/oauth2callback?state=${other}&code=${fake}`],
    ["the other account's port", `http://localhost:${SECOND.port}/oauth2callback?state=${state}&code=${fake}`],
    ["a host that is not localhost", `http://example.test:${FIRST.port}/oauth2callback?state=${state}&code=${fake}`],
    ["another path", `http://localhost:${FIRST.port}/elsewhere?state=${state}&code=${fake}`],
    ["https", `https://localhost:${FIRST.port}/oauth2callback?state=${state}&code=${fake}`],
    ["no code", `http://localhost:${FIRST.port}/oauth2callback?state=${state}`],
    ["not an address", "this is not an address"],
  ];
  for (const [label, address] of addresses) {
    const r = await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${flow.id}/address`, { address });
    log(`  ${label} -> ${r.status} ${flowLine(r.json?.flow ?? {})}`);
    must(r.status === 200 && r.json.flow.status === "waiting" && r.json.flow.code === "bad_address" && r.json.flow.link !== null, `${label} is bad_address and the flow still waits`);
  }
  log(`  the stand-in for Google saw ${stubCount() - markStub} requests meanwhile; the account's container saw ${callbacksSeen() - markCallbacks} callbacks`);
  must(stubCount() === markStub && callbacksSeen() === markCallbacks, "no address that was not the flow's reached the account or Google");

  log(`\n3. the wrong account: the person picks another Google account at the consent page (the link's login_hint is replaced by ${STRANGER}):`);
  const wrongRedirect = await browserAt(flow.link, { hint: STRANGER });
  const posted = await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${flow.id}/address`, { address: wrongRedirect });
  const ended = posted.json.flow.status === "linking" ? await settle(settings, "keyholder", flow.id) : posted.json.flow;
  log(`  POST .../address -> ${posted.status} ${flowLine(ended)}`);
  must(ended.status === "failed" && ended.code === "wrong_account" && ended.as === STRANGER && ended.link === null, `wrong_account, as ${STRANGER}: ${flowLine(ended)}`);
  const again = await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${flow.id}/address`, { address: wrongRedirect });
  must(again.status === 409 && again.json?.code === "not_waiting", "an ended sign-in takes no address");
  const exchanged = stubEntries().filter((e) => e.step === "token" && e.grant === "authorization_code" && e.account === STRANGER);
  log(`  the stand-in issued a token to ${STRANGER} (a real Google would have): ${exchanged.length > 0}. The service did not call ${FIRST.name} signed in`);

  log(`\n4. a consent that is refused (the account ${REFUSER} says no):`);
  const f3 = (await open("keyholder")).json.flow;
  const refusal = await browserAt(f3.link, { hint: REFUSER });
  const refused = (await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${f3.id}/address`, { address: refusal })).json.flow;
  log(`  Google redirected to ${new URL(refusal).search.replace(/state=[^&]+/, "state=<state>")}: ${flowLine(refused)}`);
  must(refused.status === "failed" && refused.code === "denied", "a refused consent is denied");

  log(`\n5. the first account signs in as itself, then both are asked as the person:`);
  const f4 = (await open("keyholder")).json.flow;
  const good = await browserAt(f4.link);
  const signed = await settings("keyholder", "POST", `/v1/google-accounts/sign-ins/${f4.id}/address`, { address: good });
  const done = signed.json.flow.status === "linking" ? await settle(settings, "keyholder", f4.id) : signed.json.flow;
  log(`  ${FIRST.name}: ${flowLine(done)}`);
  must(done.status === "signed-in" && done.as === FIRST.email, `${FIRST.name} signed in as ${FIRST.email}`);
  for (const account of [FIRST, SECOND]) {
    // The keyholder may record the check of an account the catalog's change made; the one added by hand is not the catalog's, so recording its check is an administrator's (`settings.write`): the owner.
    const person = account === FIRST ? "owner" : "keyholder";
    const r = await until(`the check of ${account.name}`, async () => {
      const c = await head(person, "POST", `/api/tenant/connectors/${account.name}/check`, { tool: "list_calendars", arguments: {} });
      if (c.status !== 200) throw new Error(`${c.status} ${short(c.text, 160)}`);
      return c;
    }, { timeoutMs: 120_000, everyMs: 4000 });
    log(`  head check of ${account.name} -> ${short({ ok: r.json.ok, state: r.json.state, tools: r.json.tools?.length, call: r.json.call }, 300)}`);
    must(r.json.ok === true && r.json.call?.ok === true, `${account.name} answers list_calendars through the head`);
  }
  const mine = await mcp(FIRST.port, "list_calendars", {});
  must(!mine.isError && mine.text.includes("Stub calendar of main"), "the first account lists its own calendars");
  const toSecond = await mcp(SECOND.port, "list_calendars", { user_google_email: FIRST.email });
  const toFirst = await mcp(FIRST.port, "list_calendars", { user_google_email: SECOND.email });
  log(`  ${SECOND.name} asked for ${FIRST.email} -> ${short(toSecond.text, 300)}`);
  log(`  ${FIRST.name} asked for ${SECOND.email} -> ${short(toFirst.text, 300)}`);
  must(toSecond.isError && toSecond.text.includes(`call ${FIRST.name} instead`), `${SECOND.name} refuses ${FIRST.email} and names ${FIRST.name}`);
  must(toFirst.isError && toFirst.text.includes(`call ${SECOND.name} instead`), `${FIRST.name} refuses ${SECOND.email} and names ${SECOND.name}`);
  const stray = await mcp(FIRST.port, "list_calendars", { user_google_email: STRANGER });
  log(`  ${FIRST.name} asked for ${STRANGER}, whose sign-in the wrong-account attempt left in its store -> ${short(stray.text, 300)}`);
  must(stray.isError, "the guard refuses the stranger's address");
}

const PHASES = { "tenant-trim": phaseTenantTrim, "compose-layer": phaseComposeLayer, doors: phaseDoors, wizard: phaseWizard, check: phaseCheck, negatives: phaseNegatives };

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
  const phase = PHASES[positionals[0]];
  if (!phase || !values.root) {
    process.stderr.write(`usage: steps.mjs <${Object.keys(PHASES).join("|")}> --root <dir> [--tenant <id>]\n`);
    process.exit(2);
  }
  try {
    const L = layoutFor(values.root, values.tenant);
    await phase(L, values.tenant);
    if (!["tenant-trim", "compose-layer"].includes(positionals[0])) checkAnswers(positionals[0]);
  } catch (e) {
    process.stderr.write(`FAILED: ${e.stack?.split("\n").slice(0, 4).join(" | ") ?? e.message}\n`);
    process.exit(1);
  }
}
