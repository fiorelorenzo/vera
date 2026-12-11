// LOR-782, LOR-937: each person's own WhatsApp and Telegram. OpenWA is a stateful stand-in behind a fake `fetch` that holds a session and a key per person, the Telegram sign-in (`pair.py`) a scripted child
// process behind a fake `spawn`, the docker CLI a fake that answers what the service asks of it. Everything else is the real module: the settings service's own change pipeline (the account is a server
// of a real tenant file, added and removed by `change`), the capability checks, the state machines, and the files it writes on a real directory.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { canReachServer } from "@assistant/core/scope.mjs";
import { credentialAad, readCredential } from "@assistant/core/vault.mjs";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { createLinkedAccounts } from "./linked-accounts.mjs";
import { makeSettings } from "./test-support.mjs";

const QR = `data:image/png;base64,${"iVBORw0KGgo".padEnd(64, "A")}`;
const SECRET_PHONE = "+393331234567";
const SECRET_CODE = "48213";
const SECRET_PASSWORD = "hunter2-two-step";
const HASH = "0123456789abcdef0123456789abcdef";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const SAM = person("sam@example.com");
const ANN = person("ann@example.com");
const BEN = person("ben@example.com");
const CAL = person("cal@example.com");
const DEE = person("dee@example.com");
const ANN_ELSEWHERE = person("ann@other.example");

const ROLES = `
roles:
  - name: Adders
    members: [ann@example.com, ben@example.com, ann@other.example]
    grants: [connectors.add_supported]
    voices: [chat]
    capabilities: {}
  - name: Plain
    members: [cal@example.com]
    grants: []
    voices: [chat]
    capabilities: {}
  - name: Readers
    members: [dee@example.com]
    grants: [settings.read]
    capabilities: {}
`;

/** OpenWA, as far as linking uses it: one session and one key per person, each with its own status. A test moves a session's status by name. */
function fakeOpenwa(adminKey) {
  const state = { sessions: [], keys: [], calls: [], down: false, qr: QR, pairing: "ABCD1234", pairingRefused: 0, pairingPhone: null, seq: 0 };
  const respond = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const view = (s) => ({ id: s.id, name: s.name, status: s.status, phone: s.phone, connectedAt: s.connectedAt });
  const byName = (name) => state.sessions.find((s) => s.name === name);
  const fetch = async (url, init = {}) => {
    if (state.down) throw new Error("ECONNREFUSED");
    const path = new URL(url).pathname.replace(/^\/api/, "");
    const method = init.method ?? "GET";
    state.calls.push(`${method} ${path}`);
    assert.equal(init.headers["x-api-key"], adminKey, "OpenWA is called with the install's own key");
    const body = init.body ? JSON.parse(init.body) : undefined;
    const session = state.sessions.find((s) => path.startsWith(`/sessions/${s.id}`));
    if (method === "GET" && path === "/sessions") return respond(200, state.sessions.map(view));
    if (method === "POST" && path === "/sessions") {
      state.seq += 1;
      const made = { id: `0000000${state.seq}-1111-4111-8111-111111111111`, name: body.name, status: "created", phone: null, connectedAt: null };
      state.sessions.push(made);
      return respond(201, view(made));
    }
    if (session && method === "POST" && /\/start$/.test(path)) return respond(200, {});
    if (session && method === "POST" && /\/stop$/.test(path)) return respond(200, {});
    if (session && method === "POST" && /\/logout$/.test(path)) {
      Object.assign(session, { status: "disconnected", phone: null, connectedAt: null });
      return respond(200, {});
    }
    if (session && method === "DELETE" && path === `/sessions/${session.id}`) {
      state.sessions.splice(state.sessions.indexOf(session), 1);
      return respond(200, {});
    }
    if (session && method === "GET" && path === `/sessions/${session.id}`) return respond(200, view(session));
    if (session && method === "GET" && /\/qr$/.test(path)) return respond(200, { qrCode: state.qr, status: session.status });
    if (session && method === "POST" && /\/pairing-code$/.test(path)) {
      state.pairingPhone = body.phoneNumber;
      if (state.pairingRefused > 0) {
        state.pairingRefused -= 1;
        return respond(409, {});
      }
      return respond(201, { pairingCode: state.pairing, status: session.status });
    }
    if (method === "POST" && path === "/auth/api-keys") {
      state.seq += 1;
      const made = { id: `key-${state.seq}`, ...body, plain: `operator-key-${state.seq}-${"0123456789abcdef".repeat(2)}` };
      state.keys.push(made);
      return respond(201, { key: made.plain, id: made.id });
    }
    if (method === "GET" && path === "/auth/api-keys") return respond(200, state.keys.map(({ id, name }) => ({ id, name })));
    if (method === "DELETE" && /^\/auth\/api-keys\/[^/]+$/.test(path)) {
      const at = state.keys.findIndex((k) => `/auth/api-keys/${k.id}` === path);
      if (at >= 0) state.keys.splice(at, 1);
      return respond(200, {});
    }
    return respond(404, {});
  };
  return { state, fetch, byName };
}

/** A scripted `pair.py`: the stdin lines it was given are kept, and `say` writes an event to its stdout. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.received = [];
  child.stdin.on("data", (chunk) => child.received.push(...chunk.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  child.say = (event) => child.stdout.write(`${JSON.stringify(event)}\n`);
  child.kill = () => child.emit("close", 0);
  return child;
}

const sessionDirOf = (args) => {
  const env = args.find((a) => a.startsWith("TELEGRAM_SESSION_NAME="));
  return env ? env.slice("TELEGRAM_SESSION_NAME=".length).replace(/\/telegram$/, "") : null;
};

/**
 * A real settings service over a real tenant folder (the fixture plus a few roles), the linked-accounts service over it, and the stand-ins of what is outside the process.
 * `container`/`logs` are the Telegram login container's state; `signedIn` is the set of Telegram sessions that exist (by directory).
 */
async function rig(t, { adminKey = false, keys = false, ttlMs, container = "true" } = {}) {
  const KEY = "k".repeat(40);
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), tenantText: (text) => `${text}\n${ROLES}` });
  t.after(s.cleanup);
  const clients = join(s.clients, "homebase");
  if (adminKey) writeFileSync(join(clients, "openwa-admin.secret"), `${KEY}\n`);
  if (keys) {
    writeFileSync(join(clients, "telegram-api-id.secret"), "123456\n");
    writeFileSync(join(clients, "telegram-api-hash.secret"), `${HASH}\n`);
  }
  const tenantNow = async () => parseTenantText(await readFile(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  const audited = [];
  const logged = [];
  const enqueued = [];
  const owa = fakeOpenwa(KEY);
  const dockerCalls = [];
  const spawned = [];
  const children = [];
  /** Telegram sessions that exist in the volume (by directory), and the bearers that may call `get_me` as signed in (bearer -> profile). */
  const volume = { dirs: new Set(), me: new Map(), unlinked: [] };
  const gate = async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:2785")) return owa.fetch(url, init);
    const bearer = init.headers.authorization.replace("Bearer ", "");
    const message = JSON.parse(init.body);
    const send = (body, headers = {}) => ({ ok: true, status: 200, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, text: async () => `event: message\ndata: ${JSON.stringify(body)}\n\n` });
    if (message.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} }, { "mcp-session-id": "s1" });
    if (message.method === "notifications/initialized") return send({});
    const profile = volume.me.get(bearer);
    if (!profile) return send({ jsonrpc: "2.0", id: 2, result: { isError: true, content: [{ type: "text", text: "not authorized" }] } });
    return send({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify(profile) }] } });
  };
  const docker = async (args) => {
    dockerCalls.push(args);
    if (args[0] === "inspect") return { code: 0, stdout: `${container}\n` };
    if (args[0] === "exec" && args.includes("test")) return { code: volume.dirs.has(args.at(-1).replace(/\/telegram\.session$/, "")) ? 0 : 1, stdout: "" };
    if (args[0] === "exec" && args.includes("ls")) return { code: 0, stdout: `${[...volume.dirs].map((d) => d.split("/").pop()).join("\n")}\n` };
    if (args[0] === "exec" && args.includes("-c")) {
      const dir = sessionDirOf(args);
      volume.unlinked.push(dir);
      volume.dirs.delete(dir);
      return { code: 0, stdout: `${JSON.stringify({ event: "unlinked", loggedOut: true })}\n` };
    }
    return { code: 0, stdout: "" };
  };
  const accounts = createLinkedAccounts({
    audit: { record: (e) => audited.push(e) },
    can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability),
    tenantNow,
    change: s.settings.change,
    jobs: { enqueue: (request) => (enqueued.push(request), { id: "job-1", status: "queued" }), get: () => ({ status: "running" }) },
    env: s.env,
    fetch: gate,
    spawn: (cmd, args) => {
      assert.equal(cmd, "docker");
      spawned.push(args);
      const child = fakeChild();
      child.dir = sessionDirOf(args);
      children.push(child);
      return child;
    },
    docker,
    pairScript: "print('stand-in for pair.py')",
    unlinkScript: "print('stand-in for unlink.py')",
    log: (line) => logged.push(line),
    pollMs: 5,
    ttlMs,
  });
  t.after(() => accounts.close());
  /** The sealed credential an account's door holds. */
  const doorOf = async (name) => {
    const server = (await tenantNow()).servers.find((x) => x.name === name);
    const ref = server.auth.ref;
    const path = join(clients, (await tenantNow()).credentials[ref]);
    return { ref, path, value: () => readCredential(path, { aad: credentialAad("homebase", ref), env: s.env }) };
  };
  /** Signs a person in on Telegram the way the scripted child does: the session exists and their bearer answers `get_me` as them. */
  const signIn = async (name, profile) => {
    const server = (await tenantNow()).servers.find((x) => x.name === name);
    volume.dirs.add(`/app/data/${server.hosted.account}`);
    volume.me.set((await doorOf(name)).value(), profile);
  };
  const adminKeyValue = KEY;
  return { s, accounts, audited, logged, enqueued, owa, dockerCalls, spawned, children, volume, tenantNow, doorOf, signIn, clients, adminKeyValue, root: clients };
}

const until = async (read, ok, what, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) assert.fail(`${what}: gave up at ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const everything = (r, ...extra) => JSON.stringify([r.audited, r.logged, r.enqueued, ...extra]);
const serverOf = async (r, name) => (await r.tenantNow()).servers.find((x) => x.name === name);
const rows = async (r, who) => (await r.accounts.list(who)).accounts;
const rowOf = async (r, who, name) => (await rows(r, who)).find((a) => a.server === name);

// ---- adding -------------------------------------------------------------------------------------------------------------------

test("a person adds their own WhatsApp: a server of their own, named after them, mounted on their voice, reached by nobody else; the installation's key is made once", async (t) => {
  const r = await rig(t);
  const answer = await r.accounts.add(ANN, { kind: "whatsapp" });
  assert.deepEqual(answer.account, { kind: "whatsapp", server: "whatsapp-ann", owner: "ann@example.com", mine: true, state: "not-linked", as: null });
  assert.ok(answer.job?.id, "the change is applied by a job like any other");
  const tenant = await r.tenantNow();
  const server = tenant.servers.find((x) => x.name === "whatsapp-ann");
  assert.equal(server.owner, "ann@example.com");
  assert.deepEqual([server.hosted.kind, server.hosted.account, server.hosted.adminKeyFile], ["openwa", "ann", "openwa-admin.secret"]);
  assert.equal(server.transport.url, "http://127.0.0.1:2785/mcp");
  assert.deepEqual([server.auth.kind, server.auth.header, server.auth.scheme], ["header", "Authorization", "Bearer"]);
  assert.match(server.auth.ref, /^CONN_WHATSAPP_ANN$/);
  assert.equal(server.gateUnclassified, true, "a send asks first");
  assert.ok(tenant.voices.find((v) => v.id === "chat").servers.includes("whatsapp-ann"), "mounted on the voice her role lists");
  assert.equal(canReachServer(tenant, { email: "ann@example.com" }, "whatsapp-ann"), true);
  for (const other of [BEN, SAM, CAL]) assert.equal(canReachServer(tenant, { email: other.email }, "whatsapp-ann"), false, `${other.email} does not reach it`);
  assert.ok(existsSync(join(r.clients, "openwa-admin.secret")), "the key OpenWA is first started with is made when the installation has none");
  assert.ok(readFileSync(join(r.clients, "openwa-admin.secret"), "utf8").trim().length >= 32);
  assert.equal(statSync(join(r.clients, "conn-whatsapp-ann.secret")).size, 0, "the door holds nothing until the first link mints the operator key");
  assert.equal((await r.s.store.history({ limit: 1 }))[0].author.email, "ann@example.com", "the commit is hers");

  // A second person: the same container, an account of their own, and the same installation key.
  const key = readFileSync(join(r.clients, "openwa-admin.secret"), "utf8");
  await r.accounts.add(BEN, { kind: "whatsapp" });
  assert.equal(readFileSync(join(r.clients, "openwa-admin.secret"), "utf8"), key, "made once");
  const ben = await serverOf(r, "whatsapp-ben");
  assert.deepEqual([ben.owner, ben.hosted.account, ben.hosted.adminKeyFile], ["ben@example.com", "ben", "openwa-admin.secret"]);
  assert.notEqual(ben.auth.ref, server.auth.ref, "a door each");
  assert.ok(!everything(r).includes(key.trim()), "no key in an audit entry, log or job");
});

test("who may add, and how often: the capability to add a supported connector, one account of a kind each, and a name that is taken moves to the next", async (t) => {
  const r = await rig(t, { adminKey: true });
  await assert.rejects(() => r.accounts.add(CAL, { kind: "whatsapp" }), { code: "forbidden" });
  await assert.rejects(() => r.accounts.add(DEE, { kind: "whatsapp" }), { code: "forbidden" }, "settings.read is not the right to add");
  await assert.rejects(() => r.accounts.add(ANN, { kind: "signal" }), { code: "invalid" });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  await assert.rejects(() => r.accounts.add(ANN, { kind: "whatsapp" }), { code: "already_added" });
  // The same local part at another address: another person, another account.
  const second = await r.accounts.add(ANN_ELSEWHERE, { kind: "whatsapp" });
  assert.equal(second.account.server, "whatsapp-ann-2");
  assert.equal((await serverOf(r, "whatsapp-ann-2")).hosted.account, "ann-2");
  assert.equal((await serverOf(r, "whatsapp-ann-2")).owner, "ann@other.example");
  // A session a removed or hand-made account left in OpenWA is not given to a new person.
  r.owa.state.sessions.push({ id: "99999999-1111-4111-8111-111111111111", name: "ben", status: "ready", phone: "393331234567", connectedAt: "now" });
  const ben = await r.accounts.add(BEN, { kind: "whatsapp" });
  assert.equal((await serverOf(r, ben.account.server)).hosted.account, "ben-2", "a session of that name that the tenant file does not have is somebody's");
  assert.ok(r.audited.some((e) => e.outcome === "denied" && e.action === "linked-account.add"), "a refusal is audited");
});

test("Telegram needs the installation's application first: an administrator saves it once, nobody else can, and then each person adds their own account with a bearer of its own", async (t) => {
  const r = await rig(t);
  assert.deepEqual((await r.accounts.list(ANN)).telegram, { needsKey: true, keyPending: false, canSaveKey: false });
  assert.equal((await r.accounts.list(SAM)).telegram.canSaveKey, true);
  await assert.rejects(() => r.accounts.add(ANN, { kind: "telegram" }), { code: "needs_key" });
  await assert.rejects(() => r.accounts.saveKey(ANN, { apiId: "123456", apiHash: HASH }), { code: "forbidden" });
  await assert.rejects(() => r.accounts.saveKey(SAM, { apiId: "12ab", apiHash: HASH }), { code: "bad_key" });
  await assert.rejects(() => r.accounts.saveKey(SAM, { apiId: "123456", apiHash: "short" }), { code: "bad_key" });
  const answer = await r.accounts.saveKey(SAM, { apiId: " 123456 ", apiHash: HASH.toUpperCase() });
  assert.deepEqual(answer, { saved: true, job: null }, "nothing is hosted yet: the first account renders with the key");
  assert.equal(readFileSync(join(r.clients, "telegram-api-id.secret"), "utf8"), "123456\n");
  assert.equal(readFileSync(join(r.clients, "telegram-api-hash.secret"), "utf8"), `${HASH}\n`);
  assert.equal(statSync(join(r.clients, "telegram-api-hash.secret")).mode & 0o777, 0o600);
  assert.ok(!everything(r, answer).includes(HASH) && !everything(r, answer).includes("123456"), "neither is returned, logged or audited");
  assert.equal((await r.accounts.list(ANN)).telegram.needsKey, false);

  await r.accounts.add(ANN, { kind: "telegram" });
  await r.accounts.add(BEN, { kind: "telegram" });
  const [ann, ben] = [await serverOf(r, "telegram-ann"), await serverOf(r, "telegram-ben")];
  assert.deepEqual([ann.hosted.account, ben.hosted.account], ["ann", "ben"]);
  assert.deepEqual([ann.hosted.apiIdFile, ann.hosted.apiHashFile], ["telegram-api-id.secret", "telegram-api-hash.secret"]);
  assert.equal(ann.transport.url, "http://127.0.0.1:2786/mcp");
  const [annBearer, benBearer] = [(await r.doorOf("telegram-ann")).value(), (await r.doorOf("telegram-ben")).value()];
  assert.ok(annBearer.length >= 32 && benBearer.length >= 32 && annBearer !== benBearer, "a bearer each: the gate sends each to its owner's process alone");
  assert.ok(!readFileSync((await r.doorOf("telegram-ann")).path, "utf8").includes(annBearer), "sealed by the vault, not plain");
  // With a Telegram server in the tenant file, a saved key renders the installation.
  const again = await r.accounts.saveKey(SAM, { apiId: "123456", apiHash: HASH });
  assert.deepEqual(again, { saved: true, job: { id: "job-1" } });
  assert.deepEqual(r.enqueued.map((e) => [e.restart, e.doctor]), [["render", false]]);
});

// ---- WhatsApp: two people, two sessions, two keys --------------------------------------------------------------------------

test("two people each link WhatsApp: a session each, an operator key each limited to its own session, and neither can touch the other's link", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  await r.accounts.add(BEN, { kind: "whatsapp" });
  assert.deepEqual((await rows(r, ANN)).map((a) => [a.server, a.mine, a.state, a.canLink, a.canRemove]), [["whatsapp-ann", true, "not-linked", true, true]], "a person is shown their own and nobody else's");

  const annFlow = (await r.accounts.start(ANN, { kind: "whatsapp", method: "qr" })).flow;
  const benFlow = (await r.accounts.start(BEN, { kind: "whatsapp", method: "qr" })).flow;
  assert.deepEqual(r.owa.state.sessions.map((s) => s.name), ["ann", "ben"], "a session each, named after the account and never a constant");
  // Another person's link cannot be read, answered or cancelled.
  await assert.rejects(() => r.accounts.status(BEN, annFlow.id), { code: "not_found" });
  await assert.rejects(() => r.accounts.cancel(BEN, annFlow.id), { code: "not_found" });
  await assert.rejects(() => r.accounts.input(BEN, annFlow.id, { field: "code", value: "123" }), { code: "not_found" });
  await assert.rejects(() => r.accounts.status(SAM, annFlow.id), { code: "not_found" }, "an administrator's role is no key to somebody's link");

  const [annSession, benSession] = ["ann", "ben"].map((name) => r.owa.byName(name));
  Object.assign(annSession, { status: "ready", phone: "393331234567", connectedAt: "now" });
  assert.equal((await r.accounts.status(ANN, annFlow.id)).flow.status, "linked");
  assert.equal((await r.accounts.status(BEN, benFlow.id)).flow.status, "starting", "ben's session is where it was");
  Object.assign(benSession, { status: "ready", phone: "393339876543", connectedAt: "now" });
  const benDone = (await r.accounts.status(BEN, benFlow.id)).flow;
  assert.deepEqual([benDone.status, benDone.as], ["linked", "+393339876543"]);

  assert.deepEqual(r.owa.state.keys.map(({ name, role, allowedSessions }) => ({ name, role, allowedSessions })), [
    { name: "mcp-ann", role: "operator", allowedSessions: [annSession.id] },
    { name: "mcp-ben", role: "operator", allowedSessions: [benSession.id] },
  ], "each key is the operator of one session, so one person's key cannot read another's chats");
  const [annKey, benKey] = [(await r.doorOf("whatsapp-ann")).value(), (await r.doorOf("whatsapp-ben")).value()];
  assert.ok(annKey.startsWith("operator-key-") && benKey.startsWith("operator-key-") && annKey !== benKey, "each person's door holds their own key");
  assert.equal(annKey, r.owa.state.keys[0].plain);
  assert.equal(benKey, r.owa.state.keys[1].plain);
  assert.ok(!readFileSync((await r.doorOf("whatsapp-ann")).path, "utf8").includes(annKey), "and it is sealed by the vault, not plain");
  assert.deepEqual(r.enqueued.map((e) => [e.restart, e.doctor]), [["render", false], ["render", false]]);
  assert.ok(!everything(r).includes(r.adminKeyValue) && !everything(r).includes(annKey) && !everything(r).includes(benKey), "no key in an audit entry, log or job");

  // The state each reads is their own.
  assert.deepEqual((await rows(r, ANN)).map((a) => [a.server, a.state, a.as]), [["whatsapp-ann", "linked", "+393331234567"]]);
  assert.deepEqual((await rows(r, BEN)).map((a) => [a.server, a.state, a.as]), [["whatsapp-ben", "linked", "+393339876543"]]);
});

test("WhatsApp by QR: the QR OpenWA draws is shown while the session waits, then the link is read back as ready, the door is minted once, and a second link asks to replace", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  const { flow } = await r.accounts.start(ANN, { kind: "whatsapp", method: "qr" });
  assert.equal(flow.status, "starting");
  assert.ok(r.owa.state.calls.includes("POST /sessions") && r.owa.state.calls.some((c) => c.endsWith("/start")), "the session is made and started");
  const session = r.owa.byName("ann");
  session.status = "initializing";
  assert.equal((await r.accounts.status(ANN, flow.id)).flow.status, "starting");
  session.status = "qr_ready";
  const qr = (await r.accounts.status(ANN, flow.id)).flow;
  assert.equal(qr.status, "qr");
  assert.equal(qr.qr, QR);
  r.owa.state.qr = "javascript:alert(1)";
  assert.equal((await r.accounts.status(ANN, flow.id)).flow.qr, QR, "an image that is not a PNG data URL is never passed on");
  session.status = "authenticating";
  assert.equal((await r.accounts.status(ANN, flow.id)).flow.status, "checking");
  Object.assign(session, { status: "ready", phone: "393331234567", connectedAt: "now" });
  const linked = (await r.accounts.status(ANN, flow.id)).flow;
  assert.deepEqual([linked.status, linked.as, linked.qr], ["linked", "+393331234567", null]);
  assert.equal(r.owa.state.keys.length, 1);
  // Linked again later with the same session: the key it has is the one it keeps.
  await assert.rejects(() => r.accounts.start(ANN, { kind: "whatsapp" }), { code: "already_linked" });
  await r.accounts.start(ANN, { kind: "whatsapp", replace: true });
  assert.ok(r.owa.state.calls.some((c) => c.endsWith("/logout")));
  Object.assign(session, { status: "ready", phone: "393331234567", connectedAt: "now" });
  await r.accounts.status(ANN, (await rows(r, ANN))[0].flow.id);
  assert.equal(r.owa.state.keys.length, 1, "no second key for a session that was there");
});

test("WhatsApp with a phone number: the pairing code is asked once the session can pair, and the number is in no audit entry, log or view", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  await assert.rejects(() => r.accounts.start(ANN, { kind: "whatsapp", method: "code", phone: "12" }), { code: "bad_phone" });
  const { flow } = await r.accounts.start(ANN, { kind: "whatsapp", method: "code", phone: SECRET_PHONE });
  r.owa.state.pairingRefused = 1;
  r.owa.byName("ann").status = "qr_ready";
  assert.equal((await r.accounts.status(ANN, flow.id)).flow.pairingCode, null, "OpenWA is not ready to pair yet: nothing is shown and it is asked again");
  const shown = (await r.accounts.status(ANN, flow.id)).flow;
  assert.equal(shown.status, "code");
  assert.equal(shown.pairingCode, "ABCD1234");
  assert.equal(r.owa.state.pairingPhone, "393331234567");
  assert.ok(!everything(r, shown).includes("3931234567"), "the number is not kept anywhere but the request to OpenWA");
});

test("WhatsApp's row says what OpenWA says, and a container that does not answer is a sentence, never a guess", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  const row = async () => rowOf(r, ANN, "whatsapp-ann");
  assert.equal((await row()).state, "not-linked", "no session yet");
  r.owa.state.sessions.push({ id: "11111111-1111-4111-8111-111111111111", name: "ann", status: "disconnected", phone: "393331234567", connectedAt: "now" });
  assert.equal((await row()).state, "expired");
  r.owa.state.sessions[0].status = "ready";
  assert.equal((await row()).state, "linked");
  r.owa.state.down = true;
  assert.equal((await row()).state, "not-running");
  await assert.rejects(() => r.accounts.start(ANN, { kind: "whatsapp" }), { code: "not_running" });
});

test("WhatsApp without the installation's key file cannot be linked, and the row says so", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  writeFileSync(join(r.clients, "openwa-admin.secret"), "");
  const row = await rowOf(r, ANN, "whatsapp-ann");
  assert.deepEqual([row.blocked, row.canLink], ["no-admin-key", false]);
  await assert.rejects(() => r.accounts.start(ANN, { kind: "whatsapp" }), { code: "no_admin_key" });
});

// ---- Telegram: two people, two accounts ------------------------------------------------------------------------------------------

test("two people each sign in to Telegram: each on their own session, the sign-in's values going to its stdin and nowhere else, and each row reads its own server", async (t) => {
  const r = await rig(t, { keys: true });
  await r.accounts.add(ANN, { kind: "telegram" });
  await r.accounts.add(BEN, { kind: "telegram" });
  const annFlow = (await r.accounts.start(ANN, { kind: "telegram" })).flow;
  const benFlow = (await r.accounts.start(BEN, { kind: "telegram" })).flow;
  assert.equal(annFlow.status, "starting");
  assert.deepEqual(r.spawned.map((a) => a.slice(0, 2)), [["exec", "-i"], ["exec", "-i"]]);
  assert.ok(r.spawned[0].includes("TELEGRAM_SESSION_NAME=/app/data/ann/telegram") && !r.spawned[0].some((a) => a.includes("/ben/")), "ann's sign-in is on ann's session");
  assert.ok(r.spawned[1].includes("TELEGRAM_SESSION_NAME=/app/data/ben/telegram"));
  assert.ok(r.spawned[0].includes("assistant-telegram-login") && r.spawned[0].includes("python"));
  assert.ok(!r.spawned.flat().join(" ").includes(SECRET_PHONE), "nothing secret is in argv");
  const [annChild, benChild] = r.children;
  const read = (who, flow) => async () => (await r.accounts.status(who, flow.id)).flow;
  await assert.rejects(() => r.accounts.input(ANN, annFlow.id, { field: "phone", value: SECRET_PHONE }), { code: "not_waiting" }, "not before the sign-in is ready");
  await assert.rejects(() => r.accounts.input(BEN, annFlow.id, { field: "phone", value: SECRET_PHONE }), { code: "not_found" }, "and never another person's");

  annChild.say({ event: "ready" });
  assert.deepEqual([(await until(read(ANN, annFlow), (f) => f.status === "number", "number")).awaiting], ["phone"]);
  await assert.rejects(() => r.accounts.input(ANN, annFlow.id, { field: "phone", value: "12" }), { code: "bad_phone" });
  await assert.rejects(() => r.accounts.input(ANN, annFlow.id, { field: "code", value: SECRET_CODE }), { code: "not_waiting" });
  await r.accounts.input(ANN, annFlow.id, { field: "phone", value: "+39 333 123 4567" });
  annChild.say({ event: "error", code: "bad_phone" });
  const soft = await until(read(ANN, annFlow), (f) => f.errorCode === "bad_phone", "soft error");
  assert.deepEqual([soft.status, soft.awaiting], ["number", "phone"], "a refused number keeps the step open");
  await r.accounts.input(ANN, annFlow.id, { field: "phone", value: SECRET_PHONE });
  annChild.say({ event: "code", via: "app" });
  const code = await until(read(ANN, annFlow), (f) => f.status === "code", "code");
  assert.deepEqual([code.codeVia, code.awaiting, code.errorCode], ["app", "code", null]);
  await r.accounts.input(ANN, annFlow.id, { field: "code", value: "4 8 2 1 3" });
  annChild.say({ event: "error", code: "bad_code" });
  assert.equal((await until(read(ANN, annFlow), (f) => f.errorCode === "bad_code", "bad code")).status, "code");
  await r.accounts.input(ANN, annFlow.id, { field: "code", value: SECRET_CODE });
  annChild.say({ event: "password" });
  assert.equal((await until(read(ANN, annFlow), (f) => f.status === "password", "password")).awaiting, "password");
  await r.accounts.input(ANN, annFlow.id, { field: "password", value: SECRET_PASSWORD });
  // The session lands in ann's directory; her bearer, and hers alone, answers as her.
  await r.signIn("telegram-ann", { username: "ann_tg" });
  annChild.say({ event: "signed-in", username: "ann_tg", name: "Ann", chats: 17 });
  const done = await until(read(ANN, annFlow), (f) => f.status === "linked", "linked");
  assert.deepEqual([done.as, done.chats], ["@ann_tg", 17]);
  assert.deepEqual(annChild.received.map((m) => m.cmd), ["phone", "phone", "code", "code", "password"]);
  assert.deepEqual(annChild.received.map((m) => m.value), ["+393331234567", SECRET_PHONE, "48213", SECRET_CODE, SECRET_PASSWORD]);
  assert.deepEqual(benChild.received, [], "ben's sign-in heard nothing of ann's");
  assert.ok(!r.dockerCalls.some((a) => a[0] === "restart"), "no container is restarted: the account's own process starts on the new session by itself");
  const seen = everything(r, done, r.spawned, r.dockerCalls);
  for (const secret of [SECRET_PHONE, "3931234567", SECRET_CODE, SECRET_PASSWORD]) assert.ok(!seen.includes(secret), `${secret.slice(0, 4)}... is in no log, audit entry, view, job or command line`);

  assert.deepEqual((await rows(r, ANN)).map((a) => [a.server, a.state, a.as]), [["telegram-ann", "linked", "@ann_tg"]]);
  assert.deepEqual((await rows(r, BEN)).map((a) => [a.server, a.state, a.as]), [["telegram-ben", "not-linked", null]], "ben is not linked by ann's sign-in");
  benChild.say({ event: "ready" });
  assert.equal((await until(read(BEN, benFlow), (f) => f.status === "number", "ben's number")).awaiting, "phone");
});

test("Telegram: Telegram's own refusals end the link with a code the page can word; a wait carries its seconds, a wrong account is not kept", async (t) => {
  for (const [event, expected] of [
    [{ event: "error", code: "wait", wait: 3600 }, { errorCode: "wait", waitSeconds: 3600 }],
    [{ event: "error", code: "bad_key" }, { errorCode: "bad_key", waitSeconds: null }],
    [{ event: "error", code: "wrong_account" }, { errorCode: "wrong_account", waitSeconds: null }],
    [{ event: "error", code: "something-else" }, { errorCode: "failed", waitSeconds: null }],
  ]) {
    const r = await rig(t, { keys: true });
    await r.accounts.add(ANN, { kind: "telegram" });
    const { flow } = await r.accounts.start(ANN, { kind: "telegram" });
    r.children[0].say({ event: "ready" });
    r.children[0].say(event);
    const ended = await until(async () => (await r.accounts.status(ANN, flow.id)).flow, (f) => f.status === "failed", JSON.stringify(event));
    assert.deepEqual({ errorCode: ended.errorCode, waitSeconds: ended.waitSeconds }, expected);
    assert.equal(ended.awaiting, null);
    assert.equal((await rows(r, ANN))[0].flow, null, "an ended link is no longer the row's open flow");
  }
  // The helper dying without a word is a failure, not a hang.
  const r = await rig(t, { keys: true });
  await r.accounts.add(ANN, { kind: "telegram" });
  const { flow } = await r.accounts.start(ANN, { kind: "telegram" });
  r.children[0].emit("close", 1);
  assert.equal((await r.accounts.status(ANN, flow.id)).flow.errorCode, "failed");
});

test("Telegram's row reads the server: linked as, not linked, expired when a session is there and the server does not answer for it, not running", async (t) => {
  const r = await rig(t, { keys: true });
  await r.accounts.add(ANN, { kind: "telegram" });
  const state = async () => (await rowOf(r, ANN, "telegram-ann")).state;
  assert.equal(await state(), "not-linked", "no session in the volume");
  r.volume.dirs.add("/app/data/ann");
  assert.equal(await state(), "expired", "a session the server does not answer as signed in on");
  await r.signIn("telegram-ann", { username: "ann_tg" });
  assert.deepEqual([await state(), (await rowOf(r, ANN, "telegram-ann")).as], ["linked", "@ann_tg"]);
  r.volume.me.clear();
  const down = await rig(t, { keys: true, container: "false" });
  await down.accounts.add(ANN, { kind: "telegram" });
  assert.equal((await rowOf(down, ANN, "telegram-ann")).state, "not-running");
  await assert.rejects(() => down.accounts.start(ANN, { kind: "telegram" }), { code: "not_running" });
  // Linking needs the application: with the key file taken away the row is not linkable for a person who cannot save it.
  writeFileSync(join(r.clients, "telegram-api-hash.secret"), "");
  const row = await rowOf(r, ANN, "telegram-ann");
  assert.deepEqual([row.state, row.canLink], ["not-linked", false]);
  await assert.rejects(() => r.accounts.start(ANN, { kind: "telegram" }), { code: "needs_key" });
});

// ---- who sees and changes what ---------------------------------------------------------------------------------------------------

test("a person links, links again and removes only their own; an administrator sees everyone's, read only, with the owner", async (t) => {
  const r = await rig(t, { adminKey: true, keys: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  await r.accounts.add(BEN, { kind: "telegram" });
  const all = await rows(r, SAM);
  assert.deepEqual(all.map((a) => [a.server, a.owner, a.mine, a.canLink, a.canRemove, a.as]), [["whatsapp-ann", "ann@example.com", false, false, false, null], ["telegram-ben", "ben@example.com", false, false, false, null]]);
  assert.deepEqual((await rows(r, DEE)).map((a) => a.server), ["whatsapp-ann", "telegram-ben"], "settings.read is the right to see the overview");
  assert.deepEqual((await rows(r, CAL)), [], "a person with no account sees none");
  assert.deepEqual((await rows(r, ANN)).map((a) => a.server), ["whatsapp-ann"], "and nobody's but their own without settings.read");

  // Nobody changes another person's: the same "no such account" for a person and for an administrator.
  await assert.rejects(() => r.accounts.remove(BEN, "whatsapp-ann"), { code: "not_found" });
  await assert.rejects(() => r.accounts.remove(SAM, "whatsapp-ann"), { code: "not_found" });
  await assert.rejects(() => r.accounts.remove(ANN, "telegram-ben"), { code: "not_found" });
  await assert.rejects(() => r.accounts.start(SAM, { kind: "whatsapp" }), { code: "not_found" }, "an administrator has no account of their own to link");
  await assert.rejects(() => r.accounts.start(CAL, { kind: "telegram" }), { code: "not_found" });
  assert.equal(r.owa.state.sessions.length, 0, "nothing was done to OpenWA");
  assert.ok((await r.tenantNow()).servers.some((x) => x.name === "whatsapp-ann"), "the account is still there");
  assert.ok(r.audited.filter((e) => e.outcome === "denied").length >= 4);
});

test("removing an account: WhatsApp's session and key are deleted, Telegram's login is signed out, and the server, its door and its mounts leave the tenant file", async (t) => {
  const r = await rig(t, { adminKey: true, keys: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  await r.accounts.add(ANN, { kind: "telegram" });
  await r.accounts.add(BEN, { kind: "whatsapp" });
  // Ann's WhatsApp is linked.
  const { flow } = await r.accounts.start(ANN, { kind: "whatsapp", method: "qr" });
  Object.assign(r.owa.byName("ann"), { status: "ready", phone: "393331234567", connectedAt: "now" });
  await r.accounts.status(ANN, flow.id);
  await r.signIn("telegram-ann", { username: "ann_tg" });
  const door = await r.doorOf("whatsapp-ann");

  const gone = await r.accounts.remove(ANN, "whatsapp-ann");
  assert.equal(gone.removed, true);
  assert.ok(gone.job?.id);
  assert.deepEqual(r.owa.state.sessions.map((s) => s.name), ["ann"].filter(() => false), "ann's session is gone");
  assert.ok(r.owa.state.calls.some((c) => c.endsWith("/logout")) && r.owa.state.calls.some((c) => c.startsWith("DELETE /sessions/")), "signed out, then deleted");
  assert.deepEqual(r.owa.state.keys.map((k) => k.name), [], "the key made for it is revoked");
  const after = await r.tenantNow();
  assert.ok(!after.servers.some((x) => x.name === "whatsapp-ann"));
  assert.ok(!Object.hasOwn(after.credentials, door.ref), "and its door");
  assert.ok(!existsSync(door.path), "the sealed key is deleted with it");
  assert.ok(!after.voices.some((v) => v.servers.includes("whatsapp-ann")), "and every mount of it");
  assert.ok(after.servers.some((x) => x.name === "telegram-ann" && x.owner === "ann@example.com"), "her Telegram is a separate account");
  assert.ok(after.servers.some((x) => x.name === "whatsapp-ben"), "ben's account is untouched");

  const tg = await r.accounts.remove(ANN, "telegram-ann");
  assert.equal(tg.removed, true);
  assert.deepEqual(r.volume.unlinked, ["/app/data/ann"], "the sign-out ran on ann's session and no one else's");
  const exec = r.dockerCalls.find((a) => a[0] === "exec" && a.includes("-c"));
  assert.ok(exec.includes("TELEGRAM_SESSION_NAME=/app/data/ann/telegram") && exec.includes("TELEGRAM_DATA_DIR=/app/data"));
  assert.ok(!(await r.tenantNow()).servers.some((x) => x.name === "telegram-ann"));
  await assert.rejects(() => r.accounts.remove(ANN, "telegram-ann"), { code: "not_found" }, "once");
  // She can add it again: the account name is hers again.
  assert.equal((await r.accounts.add(ANN, { kind: "whatsapp" })).account.server, "whatsapp-ann");
});

test("removing an account whose container does not answer is refused and changes nothing", async (t) => {
  const r = await rig(t, { adminKey: true });
  await r.accounts.add(ANN, { kind: "whatsapp" });
  r.owa.state.down = true;
  await assert.rejects(() => r.accounts.remove(ANN, "whatsapp-ann"), { code: "not_running" });
  assert.ok((await r.tenantNow()).servers.some((x) => x.name === "whatsapp-ann"), "the account is still there, to be removed when the container is");
});

test("one link per account: the person who started it resumes it; cancel and expiry end it, and the person's own list shows it", async (t) => {
  // The link lives 3 s: long enough that the steps before the expiry check finish on a loaded runner (60 ms did not), short enough to wait for.
  const r = await rig(t, { keys: true, ttlMs: 3000 });
  await r.accounts.add(ANN, { kind: "telegram" });
  await r.accounts.add(BEN, { kind: "telegram" });
  const first = await r.accounts.start(ANN, { kind: "telegram" });
  assert.equal((await r.accounts.start(ANN, { kind: "telegram" })).flow.id, first.flow.id, "starting again resumes the open link");
  assert.equal((await rows(r, ANN))[0].flow.id, first.flow.id);
  assert.equal((await rows(r, BEN))[0].flow, null, "ben is not blocked by ann's link: each account has its own");
  const benFlow = await r.accounts.start(BEN, { kind: "telegram" });
  assert.notEqual(benFlow.flow.id, first.flow.id);
  await until(async () => (await r.accounts.status(ANN, first.flow.id)).flow, (f) => f.status === "expired", "expiry", 10_000);
  const second = await r.accounts.start(ANN, { kind: "telegram" });
  assert.notEqual(second.flow.id, first.flow.id);
  assert.equal((await r.accounts.cancel(ANN, second.flow.id)).flow.status, "cancelled");
  assert.equal((await rows(r, ANN))[0].flow, null);
});

test("the Telegram bearers and OpenWA keys of the accounts make a tenant that loads: two people, one of each, and the schema's own rules hold", async (t) => {
  const r = await rig(t, { adminKey: true, keys: true });
  for (const who of [ANN, BEN]) for (const kind of ["whatsapp", "telegram"]) await r.accounts.add(who, { kind });
  const tenant = await r.tenantNow();
  assert.deepEqual(tenant.servers.filter((x) => x.hosted?.kind === "openwa").map((x) => [x.owner, x.hosted.account]), [["ann@example.com", "ann"], ["ben@example.com", "ben"]]);
  assert.deepEqual(tenant.servers.filter((x) => x.hosted?.kind === "telegram").map((x) => [x.owner, x.hosted.account]), [["ann@example.com", "ann"], ["ben@example.com", "ben"]]);
  const text = await readFile(join(r.s.dir, "tenant.yaml"), "utf8");
  assert.ok(!text.includes(readFileSync(join(r.clients, "openwa-admin.secret"), "utf8").trim()), "no key in the tenant file");
});
