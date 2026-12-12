// LOR-769: the four things the isolated install proof asks of a running installation, run INSIDE it (`isolation-proof.mjs` starts this in a
// container of the services image, with the installation's root mounted at its own path, exactly as `install.sh` starts the installer).
//
//   node tools/proofs/isolation-steps.mjs <chat|plan|paths|memory|handoff|repo-task|accounts|profile-wizard> --root <dir> [--tenant <id>]
//
// Each step prints what it did, one line at a time, and exits 0 only when the installation answered the way a person would see it: the chat
// reply is the model double's, the memory a person kept comes back, the screen of a browser opens through the head, a coding agent finishes
// an assignment on a cloned public repository. Nothing here is a second implementation of the product: every request goes through the
// doors a person or a voice uses (the head's HTTP API, the memory gate, the dispatch service's MCP endpoint).
import { browserGateKeyFile, defaultStateDir, readBrowserGateKey } from "../../src/secrets/browser-gate-key.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import { loadTenant } from "../../src/tenant/tenant.mjs";
import { checkSocketPaths } from "../../src/install/doctor-sockets.mjs";
import { foldRunEvents, parseRunEvents } from "../../src/agents/run-events.mjs";
import { missingOf } from "./isolation-proof/stub-agent-script.mjs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument, parse as parseYaml } from "yaml";
import { layoutFor } from "../../src/install/install.mjs";
import { signIdentity } from "../../src/secrets/identity.mjs";
import { identityKeyFile } from "../../src/secrets/identity-key.mjs";
import { dispatchPort, dispatchTokenFile } from "../../src/services/dispatch/channel.mjs";
import { DEFAULT_PREFIX, namesFor } from "../../src/browsers/config.mjs";

export const HEAD = "http://127.0.0.1:3080";
/** The public repository the repo task is run on: small, stable, and cloned from the internet like any person's would be. */
export const PUBLIC_REPO = "https://github.com/octocat/Hello-World";
/** What each step asks the model double and the stub agent, and what it must answer: the fixtures (`isolation-proof/fixtures`) match on the first. */
export const CHAT_PROMPT = "[iso:chat] say that the isolated install answers";
export const CHAT_REPLY = "The isolated install answers.";
export const MEMORY_FACT = "The owner keeps the isolation proof's sentinel on the second shelf of the green cabinet.";

export const log = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what, fn, { timeoutMs, everyMs = 2000 }) {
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

/** The admin's sign-in, from the file the installer wrote it to. */
function loginOf(L) {
  const text = readFileSync(join(L.credentialDir, "librechat-login"), "utf8");
  return { email: text.match(/^email:\s*(.+)$/m)?.[1]?.trim(), password: text.match(/^pass:\s*(.+)$/m)?.[1]?.trim() };
}

// LibreChat answers "Illegal request" to anything without a browser user-agent (tools/evals/client.mjs measured it first).
export const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export async function signIn(L) {
  const { email, password } = loginOf(L);
  const res = await fetch(`${HEAD}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "user-agent": BROWSER_UA }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`the head refused the administrator's sign-in: ${res.status}`);
  const { token, user } = await res.json();
  return { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA }, user, email };
}

export const tenantOf = (L) => parseYaml(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"));

// ---- chat -----------------------------------------------------------------------------------------------------------------------------

async function chat(L, tenantId) {
  const session = await signIn(L);
  log(`signed in to the head as ${session.email}`);
  const agents = JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8"));
  const agentId = agents.chat;
  if (!agentId) throw new Error(`no agent for the chat voice in agents.json (voices: ${Object.keys(agents).join(", ") || "none"})`);
  const sent = await fetch(`${HEAD}/api/agents/chat/agents`, {
    method: "POST",
    headers: { ...session.headers, "content-type": "application/json", "X-LibreChat-Generation-Protocol": "2" },
    body: JSON.stringify({ endpoint: "agents", agent_id: agentId, text: CHAT_PROMPT, conversationId: "new", parentMessageId: "00000000-0000-0000-0000-000000000000", generationProtocolVersion: 2 }),
  });
  const started = await sent.json().catch(() => null);
  if (!sent.ok || started?.status !== "started") throw new Error(`the head did not take the turn: ${sent.status} ${JSON.stringify(started)}`);
  log(`turn started in conversation ${started.conversationId}`);
  const reply = await until("the chat reply", async () => {
    const res = await fetch(`${HEAD}/api/messages/${encodeURIComponent(started.conversationId)}`, { headers: session.headers });
    if (!res.ok) return null;
    const message = [...(await res.json())].reverse().find((m) => m.isCreatedByUser === false);
    return message && message.unfinished !== true ? message : null;
  }, { timeoutMs: 180_000, everyMs: 2500 });
  const parts = Array.isArray(reply.content) ? reply.content.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("") : "";
  const text = (parts || reply.text || "").trim();
  if (!text.includes(CHAT_REPLY)) throw new Error(`the reply is not the model double's answer: ${JSON.stringify(text.slice(0, 300))}`);
  log(`reply: ${text}`);
}

// ---- memory ---------------------------------------------------------------------------------------------------------------------------

/** One call to the memory gate as the head makes it: the head's key, the person's bank in the path. */
async function gate(L, tenant, method, path, body) {
  const key = readFileSync(join(L.credentialDir, "memory-gate.key"), "utf8").trim();
  const res = await fetch(`http://127.0.0.1:8333${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON: reported below with its status
  }
  return { status: res.status, json, text };
}

/** The file the `plan` step leaves for the proof's stand-in subscription proxy; its presence says this installation's memory model is on a plan. */
const stubConfigFile = (L) => join(L.root, "proof", "stub-proxy.json");

/**
 * LOR-816: the installation as one that has a memory model on a plan, which is the case where Hindsight reaches the host (the gate's model relay) and the agents are served from the
 * subscription pool (the relay in dispatch). The tenant file is edited as Settings would (the memory model on a ChatGPT plan, the proxy on; the chat voice stays on the gateway the double
 * answers), and the stand-in for the proxy's accounts is written: one Claude account the administrator holds, one ChatGPT account given to the memory role. The proof's orchestrator starts the
 * stand-in, renders again and brings up the services that changed (`isolation-proof.mjs`).
 */
async function plan(L, tenantId) {
  // No sign-in here: the head allows seven in five minutes and the steps after this one make their own. The administrator's address is in the file the installer wrote; the account's
  // owner id is only a label the note carries (who an account is given to is read from the addresses).
  const { email } = loginOf(L);
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  doc.setIn(["features", "subscriptionProxy"], true);
  doc.setIn(["features", "settings"], true);
  const providers = doc.getIn(["models", "providers"]).toJSON();
  if (!providers.some((p) => p.id === "chatgpt")) doc.setIn(["models", "providers"], [...providers, { id: "chatgpt", kind: "subscription", service: "codex", label: "ChatGPT plan", models: [{ id: "gpt-5-mini", label: "GPT mini" }] }]);
  doc.setIn(["models", "routing", "memoryAgent"], "chatgpt/gpt-5-mini");
  writeFileSync(file, String(doc));
  const tenant = loadTenant(L.tenantDir);
  log(`the tenant file validates with the memory model on a plan: ${tenant.models.routing.memoryAgent} (${providers.map((p) => `${p.id}:${p.kind}`).join(", ")} and chatgpt:subscription)`);
  const uid = "isolation-proof";
  mkdirSync(join(L.root, "proof"), { recursive: true });
  const config = {
    port: 8331,
    double: tenant.models.providers[0].baseURL,
    accounts: [
      { name: "proof-claude.json", service: "claude", email, uid, holders: [email] },
      { name: "proof-chatgpt.json", service: "codex", email, uid, holders: ["service:memory"] },
    ],
  };
  writeFileSync(stubConfigFile(L), `${JSON.stringify(config, null, 2)}\n`);
  log(`the stand-in proxy's accounts: a Claude account given to ${email}, a ChatGPT account given to the memory role; it forwards the model call to ${config.double}`);
}

/** The doctor's rows for the paths a host firewall cuts: each is asked from inside a container, and every one the installation serves must pass. */
async function paths(L, tenantId) {
  const tenant = loadTenant(L.tenantDir);
  const where = { repoRoot: process.env.ASSISTANT_REPO_ROOT ?? join(L.root, "product"), tenantDir: L.tenantDir, clientsDir: L.clientsDir, installEnv: L.installEnv };
  const rows = await checkSocketPaths(tenant, { where });
  for (const row of rows) log(`${row.status.toUpperCase()} ${row.name}: ${row.reason}`);
  const planned = existsSync(stubConfigFile(L));
  const wanted = 2 + (planned ? 2 : 0);
  const bad = rows.filter((row) => row.status !== "pass");
  if (rows.length !== wanted || bad.length) throw new Error(`${bad.length ? `${bad.map((r) => r.name).join(", ")} did not pass` : `${rows.length} paths were asked, not ${wanted}`}`);
  log(`${rows.length} paths proved from inside a container: ${rows.map((r) => r.name.replace(/^path /, "")).join("; ")}`);
  void tenantId;
}

/** What the proof's stand-in proxy saw of the memory model's calls. */
async function stubSeen() {
  const res = await fetch("http://127.0.0.1:8331/__seen", { signal: AbortSignal.timeout(10_000) });
  return res.json();
}

async function memory(L, tenantId) {
  const tenant = tenantOf(L);
  const bank = `${tenant.id}-owner`;
  const base = `/v1/default/banks/${encodeURIComponent(bank)}`;
  const bearer = await gate(L, tenant, "GET", `${base}/memories/list?limit=1`);
  if (bearer.status >= 500 || bearer.status === 401 || bearer.status === 403) throw new Error(`the memory gate refused the head's key or could not reach Hindsight: ${bearer.status} ${bearer.text.slice(0, 200)}`);
  log(`the gate answers for ${bank} (${bearer.status})`);
  // A retain waits for Hindsight to extract (`async: false`), which asks the memory model: the model double.
  const retained = await gate(L, tenant, "POST", `${base}/memories`, { items: [{ content: MEMORY_FACT, context: "isolation proof" }], async: false });
  if (retained.status !== 200 || retained.json?.success === false) throw new Error(`retain through the gate failed: ${retained.status} ${retained.text.slice(0, 400)}`);
  log(`retained through the gate: ${retained.text.slice(0, 160)}`);
  const found = await until("the retained fact in a recall", async () => {
    const recalled = await gate(L, tenant, "POST", `${base}/memories/recall`, { query: "where does the owner keep the sentinel", max_tokens: 2000 });
    if (recalled.status !== 200) throw new Error(`recall answered ${recalled.status} ${recalled.text.slice(0, 200)}`);
    return /green cabinet|sentinel/i.test(recalled.text) ? recalled : null;
  }, { timeoutMs: 120_000, everyMs: 4000 });
  log(`recalled through the gate: ${found.text.slice(0, 200).replace(/\s+/g, " ")}`);
  // Every write is tagged by the gate, and the gate never forwards what destroys: a clear is refused before Hindsight sees it.
  const refused = await gate(L, tenant, "DELETE", `${base}/memories`);
  if (refused.status < 400) throw new Error(`the gate let a clear of the bank through: ${refused.status}`);
  log(`a clear of the bank is refused (${refused.status})`);
  // On a memory model that is on a plan, the extraction went where only the product's own path leads: Hindsight, the `hindsight-relay` service, the socket, the gate's relay, which
  // put an account's prefix on the model and the proxy's client key in place of Hindsight's own.
  if (existsSync(stubConfigFile(L))) {
    const key = readFileSync(join(L.credentialDir, "subscription-proxy-api.key"), "utf8").trim();
    const calls = (await stubSeen()).filter((c) => /^a[0-9a-f]{24}\/gpt-5-mini$/.test(String(c.model)));
    if (calls.length === 0) throw new Error(`the extraction did not come through the memory model's relay: the stand-in proxy saw ${JSON.stringify(await stubSeen())}`);
    if (!calls.every((c) => c.key === createHash("sha256").update(key).digest("hex"))) throw new Error("a call through the relay did not carry the proxy's client key in place of Hindsight's own");
    log(`Hindsight's extraction came through its model relay: ${calls.length} call(s) of ${[...new Set(calls.map((c) => c.path))].join(", ")} reached the proxy as an account's prefix on the model, with the proxy's client key (the relay's, not Hindsight's)`);
  }
}

// ---- handoff --------------------------------------------------------------------------------------------------------------------------

/** Opens the screen route as the head's page does: a ticket, then the WebSocket upgrade with the head's own Origin; returns the first bytes of the stream. */
function openScreen(profile, ticket) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const req = httpRequest({
      host: "127.0.0.1",
      port: 3080,
      path: `/api/tenant/screen/${profile}/ws?ticket=${encodeURIComponent(ticket)}`,
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13", "sec-websocket-protocol": "binary", origin: HEAD, host: "127.0.0.1:3080" },
    });
    const timer = setTimeout(() => { req.destroy(); reject(new Error("the screen socket sent nothing within 30 s")); }, 30_000);
    req.on("response", (res) => { clearTimeout(timer); reject(new Error(`the head refused the screen socket: ${res.statusCode}`)); });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.on("upgrade", (_res, socket, head) => {
      let buffered = head;
      const done = () => {
        // A server frame is unmasked: 2 header bytes (a short payload) or 4 (a medium one) and then the payload.
        if (buffered.length < 2) return false;
        const len = buffered[1] & 0x7f;
        const offset = len === 126 ? 4 : 2;
        if (len > 126 || buffered.length < offset + Math.min(len === 126 ? buffered.readUInt16BE(2) : len, 12)) return false;
        clearTimeout(timer);
        socket.destroy();
        resolve(buffered.subarray(offset, offset + 12).toString("latin1"));
        return true;
      };
      if (done()) return;
      socket.on("data", (chunk) => { buffered = Buffer.concat([buffered, chunk]); done(); });
    });
    req.end();
  });
}

async function handoff(L, tenantId) {
  const tenant = tenantOf(L);
  const profile = Object.keys(tenant.containerBrowser?.voices ?? {})[0];
  if (!profile) throw new Error("the tenant has no container browser: the proof needs the `full` preset");
  const session = await signIn(L);
  const json = { ...session.headers, "content-type": "application/json" };
  // The first call starts the browser container (the broker is asked to ensure it) and can take a minute.
  const granted = await until(`the handoff of ${profile}`, async () => {
    const res = await fetch(`${HEAD}/api/tenant/browser/handoff`, { method: "POST", headers: json, body: JSON.stringify({ profile }), signal: AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => null);
    if (body?.granted === true) return body;
    log(`handoff not granted yet: ${res.status} ${JSON.stringify(body)}`);
    return null;
  }, { timeoutMs: 240_000, everyMs: 8000 });
  log(`handoff of ${profile} granted until ${granted.deadline}`);
  const ticketRes = await fetch(`${HEAD}/api/tenant/screen/${profile}/ticket`, { method: "POST", headers: json, body: "{}" });
  const ticket = await ticketRes.json().catch(() => null);
  if (!ticketRes.ok || !ticket?.ticket) throw new Error(`no ticket for the screen: ${ticketRes.status} ${JSON.stringify(ticket)}`);
  log("the screen route issued a ticket");
  const greeting = await openScreen(profile, ticket.ticket);
  if (!/^RFB 00\d\.00\d/.test(greeting)) throw new Error(`the screen did not speak RFB: ${JSON.stringify(greeting)}`);
  log(`the screen route carries the browser's display: ${greeting.trim()}`);
  const done = await fetch(`${HEAD}/api/tenant/screen/${profile}/done`, { method: "POST", headers: json, body: "{}" });
  log(`"I am done": ${done.status} ${(await done.text()).slice(0, 120)}`);
}

// ---- repo task ------------------------------------------------------------------------------------------------------------------------

/** One JSON-RPC call to the dispatch service as the head would make it (the bearer and the signed identity of the administrator). */
export async function dispatchClient(L, tenantId, session) {
  const tenant = tenantOf(L);
  const bearer = readFileSync(dispatchTokenFile(tenant, L.clientsDir), "utf8").trim();
  const key = readFileSync(identityKeyFile(tenantId), "utf8").trim();
  const who = { uid: session.user?.id ?? session.user?._id ?? "proof", email: session.email, aud: "dispatch" };
  const url = `http://127.0.0.1:${dispatchPort(tenant.dispatch)}/mcp`;
  // A signed identity is short-lived (a minute or two): each request carries a fresh one.
  const headersNow = () => ({ authorization: `Bearer ${bearer}`, "x-assistant-identity": signIdentity(who, key), "content-type": "application/json", accept: "application/json, text/event-stream" });
  let id = 0;
  let sessionId;
  const rpc = async (method, params) => {
    const res = await fetch(url, { method: "POST", headers: { ...headersNow(), ...(sessionId ? { "mcp-session-id": sessionId } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(60_000) });
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
    const body = JSON.parse(line.replace(/^data: /, ""));
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "isolation-proof", version: "1" } });
  return async (name, args) => {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = result.content?.map((c) => c.text ?? "").join("") ?? "";
    if (result.isError) throw new Error(`${name}: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
}

/** `dispatch.repos` of the tenant file gets the public repository, the way Settings writes it (`src/services/settings/repos.mjs`); the dispatch service reads the list afresh. */
export function addRepository(L, url) {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  const repos = doc.getIn(["dispatch", "repos"]);
  const current = repos?.toJSON?.() ?? [];
  if (current.some((r) => r.url === url)) return;
  doc.setIn(["dispatch", "repos"], [...current, { url }]);
  writeFileSync(file, String(doc));
}

async function repoTask(L, tenantId) {
  const session = await signIn(L);
  addRepository(L, PUBLIC_REPO);
  log(`added ${PUBLIC_REPO} to dispatch.repos`);
  const call = await dispatchClient(L, tenantId, session);
  const name = PUBLIC_REPO.split("/").pop();
  // The dispatch service clones what the list names within one sync pass (15 s) and never offers a half clone.
  const repos = await until(`${name} among the repositories an agent can work on`, async () => {
    const listed = await call("list_repos", {});
    const rows = Array.isArray(listed) ? listed : listed?.repos ?? [];
    return rows.some((r) => (r.repo ?? r) === name) ? rows : null;
  }, { timeoutMs: 180_000, everyMs: 5000 });
  log(`cloned from the public internet and offered: ${JSON.stringify(repos.map((r) => r.repo ?? r))}`);
  const started = await call("dispatch_repo_task", { repo: name, task: "Add a line to the README saying the isolated install proof ran. This is a proof run with a stub agent.", reason: "isolated install proof" });
  if (typeof started?.identifier !== "string") throw new Error(`the assignment was not started: ${JSON.stringify(started).slice(0, 400)}`);
  log(`assignment ${started.identifier} started on branch ${started.branch ?? "?"}`);
  const run = await until(`assignment ${started.identifier} to finish`, async () => {
    const listed = await call("list_runs", {});
    const rows = Array.isArray(listed) ? listed : listed?.runs ?? [];
    const row = rows.find((r) => r.identifier === started.identifier);
    if (row) log(`  state: ${row.state}${row.exitCode === undefined ? "" : ` (exit ${row.exitCode})`}`);
    return row && !["running", "starting", "queued", "waiting"].includes(row.state) ? row : null;
  }, { timeoutMs: 240_000, everyMs: 6000 });
  if (run.state === "failed" || (run.exitCode !== undefined && run.exitCode !== null && run.exitCode !== 0)) throw new Error(`the assignment did not finish well: ${JSON.stringify(run)}`);
  log(`assignment ${started.identifier} ended ${run.state}`);
  const output = await call("run_output", { identifier: started.identifier }).catch((e) => `(no output: ${e.message})`);
  log(`agent output: ${typeof output === "string" ? output.slice(0, 200) : JSON.stringify(output).slice(0, 200)}`);
  // LOR-816: the stub agent used each channel from inside its container, as a real one does: its run's channel and the memory gate by MCP, the model relay by a plain call.
  const eventsFile = readdirSync(join(L.svcHome, ".local/state/agent-pickup/runs")).find((name) => name === `${started.identifier.toLowerCase()}.events.jsonl`);
  if (!eventsFile) throw new Error(`no event log of ${started.identifier} under the services' runs directory`);
  // A tool call is several events (its title comes with the first, its answer with the last): folded, it is one row.
  const rows = foldRunEvents(parseRunEvents(readFileSync(join(L.svcHome, ".local/state/agent-pickup/runs", eventsFile), "utf8"))).rows;
  const pooled = existsSync(stubConfigFile(L));
  const missing = missingOf(rows, { identifier: started.identifier, pooled });
  if (missing.length) {
    // One line each: what the agent called and what came back, which is what tells a missing channel from a wrong answer.
    for (const r of rows.filter((row) => row.type === "tool")) log(`  tool ${r.status}: ${String(r.title).slice(0, 80)} -> ${JSON.stringify(String(r.output ?? r.content?.map((c) => c.text ?? "").join("") ?? "").slice(0, 400))}`);
    throw new Error(`the agent in its container could not use the installation: ${missing.join("; ")}`);
  }
  log(`the agent, from inside its container, used its run's channel and the memory gate${pooled ? " and met the model relay (401 with no token; it was given the relay's loopback address and a token of its run)" : ""}`);
}

// ---- entry ----------------------------------------------------------------------------------------------------------------------------

// ---- accounts (LOR-775) ---------------------------------------------------------------------------------------------------------------

const run = (file, args) => new Promise((resolve) => execFile(file, args, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));

/** Calls of the Settings service as the head makes them: the head's key and the signed identity of the administrator. */
export function settingsClient(L, tenantId, session) {
  const tenant = tenantOf(L);
  const key = readFileSync(join(L.credentialDir, tenant.credentials.SETTINGS_API_KEY), "utf8").trim();
  const identityKey = readFileSync(identityKeyFile(tenantId), "utf8").trim();
  const base = `http://127.0.0.1:${tenant.settings?.port ?? 8328}`;
  const who = { uid: session.user?.id ?? session.user?._id ?? "proof", email: session.email, aud: "settings" };
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "x-assistant-identity": signIdentity(who, identityKey), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: the caller sees the text
    }
    return { status: res.status, json, text };
  };
}

/**
 * A profile made from Settings, given cookies for two known services, shows both; it shows both again from the running browser's own store after the
 * periodic read (the profile is started for that); one cookie taken out of the running browser drops that service within the refresh interval, and no
 * cookie value reaches the record, the audit trail or a service's log. The cookie values are made here, at run time.
 */
async function accounts(L, tenantId) {
  const tenant = tenantOf(L);
  const session = await signIn(L);
  const call = settingsClient(L, tenantId, session);
  const name = "accts";
  const secrets = [randomBytes(18).toString("hex"), randomBytes(18).toString("hex")];
  const later = Math.floor(Date.now() / 1000) + 30 * 86400;
  const cookies = [
    { name: "user_session", value: secrets[0], domain: ".github.com", path: "/", secure: true, httpOnly: true, expirationDate: later },
    { name: "token_v2", value: secrets[1], domain: ".notion.so", path: "/", secure: true, httpOnly: true, expirationDate: later },
  ];
  const made = await call("POST", "/v1/browsers", { name, purpose: "accounts proof" });
  if (made.status !== 201) throw new Error(`the profile was not made: ${made.status} ${made.text.slice(0, 300)}`);
  log(`made the profile ${name}`);
  const imported = await call("POST", `/v1/browsers/${name}/cookies`, { text: JSON.stringify(cookies) });
  if (imported.status !== 200) throw new Error(`the import was refused: ${imported.status} ${imported.text.slice(0, 300)}`);
  log(`imported cookies for two services: ${imported.json.landed} of ${imported.json.total} landed`);

  const labelsOf = async () => {
    const listed = await call("GET", "/v1/browsers");
    const profile = listed.json?.profiles?.find((p) => p.name === name);
    if (!profile) throw new Error(`the profile is not listed: ${listed.status} ${listed.text.slice(0, 200)}`);
    return { labels: profile.accounts.map((a) => a.label).sort(), checkedAt: profile.accountsCheckedAt, state: profile.state, text: listed.text };
  };
  const first = await labelsOf();
  if (first.labels.join() !== "GitHub,Notion") throw new Error(`after the import the profile shows ${JSON.stringify(first.labels)}, not GitHub and Notion`);
  log(`right after the import it shows ${first.labels.join(" and ")} (read from the store the import left)`);

  const gateKey = readBrowserGateKey(process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenantOf(L).id)));
  const ensured = await fetch("http://127.0.0.1:8322/ensure", { method: "POST", body: JSON.stringify({ profile: name }), headers: { "content-type": "application/json", ...(gateKey ? { "x-browser-gate-key": gateKey } : {}) }, signal: AbortSignal.timeout(180_000) });
  if (!ensured.ok) throw new Error(`the browser did not start: ${ensured.status} ${(await ensured.text()).slice(0, 200)}`);
  log("started the profile's browser");
  const seen = await until("the periodic read of the running browser", async () => {
    const now = await labelsOf();
    return now.checkedAt !== first.checkedAt && now.labels.join() === "GitHub,Notion" ? now : null;
  }, { timeoutMs: 240_000, everyMs: 5000 });
  log(`the periodic read (${seen.checkedAt}) found both in the running browser`);

  const { container } = namesFor({ prefix: tenant.containerBrowser.prefix ?? DEFAULT_PREFIX, tenantId: tenant.id, profile: name });
  const script = 'const v=await (await fetch("http://127.0.0.1:9222/json/version")).json();const ws=new WebSocket(v.webSocketDebuggerUrl);ws.onopen=()=>ws.send(JSON.stringify({id:1,method:"Storage.setCookies",params:{cookies:[{name:"token_v2",value:"x",domain:".notion.so",path:"/",secure:true,expires:1}]}}));ws.onmessage=(m)=>{console.log(String(m.data).slice(0,200));process.exit(0)};setTimeout(()=>process.exit(3),15000)';
  const removed = await run("docker", ["exec", container, "node", "--input-type=module", "-e", script]);
  if (removed.code !== 0) throw new Error(`the cookie was not removed from the running browser: ${removed.stdout}${removed.stderr}`.slice(0, 400));
  log(`removed Notion's cookie from the running browser: ${removed.stdout.trim()}`);
  const dropped = await until("Notion to drop from the profile's accounts", async () => {
    const now = await labelsOf();
    return now.labels.join() === "GitHub" ? now : null;
  }, { timeoutMs: 240_000, everyMs: 5000 });
  log(`it now shows ${dropped.labels.join(", ")} (read ${dropped.checkedAt})`);

  // Where a cookie value could have been left: the record, the audit trail, the service's log and every answer the list gave.
  const record = readFileSync(join(L.state, "settings", "browser-profiles.json"), "utf8");
  const audit = readFileSync(join(L.state, "settings", "audit.jsonl"), "utf8");
  const logs = await run("docker", ["logs", "assistant-settings"]);
  for (const [where, text] of [["the record", record], ["the audit trail", audit], ["the service's log", logs.stdout + logs.stderr], ["the list's answer", dropped.text]]) {
    for (const secret of secrets) if (text.includes(secret)) throw new Error(`a cookie value is in ${where}`);
  }
  log("no cookie value is in the record, the audit trail, the service's log or the list's answer");
}

// ---- the profile wizard (LOR-774) -----------------------------------------------------------------------------------------------------

/**
 * What the browser wizard does through its routes, as the head's page makes the calls (the Settings API with the head's key and the person's signed identity, the head's own
 * handoff and screen routes): a profile is made from a name; its first sign-in is a screen handoff that opens on a web address (`page`) and is ended with "I am done"; cookies for two
 * sites are imported; both are detected; one is confirmed by hand where its account could not be read; a second profile made by the same flow is cancelled and removed. The cookie
 * values are made here, at run time.
 */
async function profileWizard(L, tenantId) {
  const tenant = tenantOf(L);
  const session = await signIn(L);
  const call = settingsClient(L, tenantId, session);
  const json = { ...session.headers, "content-type": "application/json" };
  const name = "wizard";
  const spare = "wizard-spare";
  const secrets = [randomBytes(18).toString("hex"), randomBytes(18).toString("hex")];
  const later = Math.floor(Date.now() / 1000) + 30 * 86400;
  const cookies = [
    { name: "user_session", value: secrets[0], domain: ".github.com", path: "/", secure: true, httpOnly: true, expirationDate: later },
    { name: "token_v2", value: secrets[1], domain: ".notion.so", path: "/", secure: true, httpOnly: true, expirationDate: later },
  ];

  const listed = async (which) => {
    const answer = await call("GET", "/v1/browsers");
    const profile = answer.json?.profiles?.find((p) => p.name === which);
    return { profile, text: answer.text, status: answer.status };
  };

  // Step 1 makes nothing; leaving it makes the profile (the list had none of this name before).
  if ((await listed(name)).profile) throw new Error(`the profile ${name} exists before the wizard made it`);
  const made = await call("POST", "/v1/browsers", { name, purpose: "profile wizard proof" });
  if (made.status !== 201) throw new Error(`the profile was not made: ${made.status} ${made.text.slice(0, 300)}`);
  log(`made the profile ${name} (a name alone: no sign-in yet, accounts ${JSON.stringify(made.json.accounts)})`);

  // The sign-in: the head's handoff route with a page to open, then the screen route carries the browser's display, then "I am done".
  const granted = await until(`the handoff of ${name}`, async () => {
    const res = await fetch(`${HEAD}/api/tenant/browser/handoff`, { method: "POST", headers: json, body: JSON.stringify({ profile: name, page: "https://example.com/" }), signal: AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => null);
    if (body?.granted === true) return body;
    log(`handoff not granted yet: ${res.status} ${JSON.stringify(body)}`);
    return null;
  }, { timeoutMs: 240_000, everyMs: 8000 });
  log(`the screen handoff on ${name} opened on a web address, granted until ${granted.deadline}`);
  const refused = await fetch(`${HEAD}/api/tenant/browser/handoff`, { method: "POST", headers: json, body: JSON.stringify({ profile: name, page: "file:///etc/passwd" }), signal: AbortSignal.timeout(60_000) });
  if (refused.status !== 400) throw new Error(`a page that is not a web address was not refused by the head's route: ${refused.status}`);
  log("a page that is not a web address (file:) is refused by the head's route: 400");
  const ticketRes = await fetch(`${HEAD}/api/tenant/screen/${name}/ticket`, { method: "POST", headers: json, body: "{}" });
  const ticket = await ticketRes.json().catch(() => null);
  if (!ticketRes.ok || !ticket?.ticket) throw new Error(`no ticket for the screen: ${ticketRes.status} ${JSON.stringify(ticket)}`);
  const greeting = await openScreen(name, ticket.ticket);
  if (!/^RFB 00\d\.00\d/.test(greeting)) throw new Error(`the screen did not speak RFB: ${JSON.stringify(greeting)}`);
  log(`the screen route carries the browser's display: ${greeting.trim()}`);
  const done = await fetch(`${HEAD}/api/tenant/screen/${name}/done`, { method: "POST", headers: json, body: "{}" });
  if (!done.ok) throw new Error(`"I am done" was not accepted: ${done.status} ${(await done.text()).slice(0, 160)}`);
  log(`"I am done": ${done.status}`);

  // Cookies for two sites, both detected.
  const imported = await call("POST", `/v1/browsers/${name}/cookies`, { text: JSON.stringify(cookies) });
  if (imported.status !== 200) throw new Error(`the import was refused: ${imported.status} ${imported.text.slice(0, 300)}`);
  log(`imported cookies for two sites: ${imported.json.landed} of ${imported.json.total} landed`);
  const read = await until("both sites detected", async () => {
    const checked = await call("POST", `/v1/browsers/${name}/accounts`, {});
    const now = checked.json?.profile ?? (await listed(name)).profile;
    const hosts = (now?.accounts ?? []).filter((a) => a.source === "detected").map((a) => a.host).sort();
    return hosts.join() === "github.com,notion.so" ? now : null;
  }, { timeoutMs: 240_000, everyMs: 5000 });
  log(`detected: ${read.accounts.map((a) => `${a.label} (${a.source})`).join(", ")}`);
  const unreadable = read.accounts.filter((a) => a.source === "detected" && !/\(.+\)$/.test(a.label));
  if (unreadable.length !== 2) throw new Error(`expected two sessions with no readable account, got ${JSON.stringify(read.accounts)}`);

  // Confirm each by hand: the first with no account, the second with the one typed.
  const first = await call("POST", `/v1/browsers/${name}/accounts/confirm`, { host: "github.com" });
  const second = await call("POST", `/v1/browsers/${name}/accounts/confirm`, { host: "notion.so", account: "team@example.test" });
  for (const [label, answer] of [["github.com", first], ["notion.so", second]]) if (answer.status !== 200) throw new Error(`confirming ${label} failed: ${answer.status} ${answer.text.slice(0, 200)}`);
  const confirmed = (await listed(name)).profile.accounts.filter((a) => a.source === "confirmed");
  if (confirmed.map((a) => a.label).sort().join() !== "github.com,notion.so (team@example.test)") throw new Error(`the confirmations are not kept: ${JSON.stringify(confirmed)}`);
  log(`confirmed by hand and kept as notes: ${confirmed.map((a) => a.label).join(", ")}`);
  const bad = await call("POST", `/v1/browsers/${name}/accounts/confirm`, { host: "not a host" });
  if (bad.status !== 422) throw new Error(`a host that is not a site was not refused: ${bad.status}`);
  log("a host that is not a site is refused: 422");

  // Cancelling after the profile was made removes it through the same route the Browsers list uses.
  const other = await call("POST", "/v1/browsers", { name: spare });
  if (other.status !== 201) throw new Error(`the second profile was not made: ${other.status} ${other.text.slice(0, 200)}`);
  const gone = await call("DELETE", `/v1/browsers/${spare}`);
  if (gone.status !== 200 || (await listed(spare)).profile) throw new Error(`the cancelled profile was not removed: ${gone.status} ${gone.text.slice(0, 200)}`);
  log(`a profile made and cancelled is removed: ${gone.text.trim()}`);

  const record = readFileSync(join(L.state, "settings", "browser-profiles.json"), "utf8");
  const audit = readFileSync(join(L.state, "settings", "audit.jsonl"), "utf8");
  const logs = await run("docker", ["logs", "assistant-settings"]);
  for (const [where, text] of [["the record", record], ["the audit trail", audit], ["the service's log", logs.stdout + logs.stderr], ["the import's answer", imported.text]]) {
    for (const secret of secrets) if (text.includes(secret)) throw new Error(`a cookie value is in ${where}`);
  }
  if (audit.includes("team@example.test")) throw new Error("the account a person typed is in the audit trail");
  log("no cookie value is in the record, the audit trail, the service's log or the import's answer, and the account a person typed is not in the audit trail");
  void tenant;
}

const STEPS = { chat, plan, paths, memory, handoff, "repo-task": repoTask, accounts, "profile-wizard": profileWizard };

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
  const step = STEPS[positionals[0]];
  if (!step || !values.root) {
    process.stderr.write(`usage: isolation-steps.mjs <${Object.keys(STEPS).join("|")}> --root <dir> [--tenant <id>]\n`);
    process.exit(2);
  }
  try {
    await step(layoutFor(values.root, values.tenant), values.tenant);
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
