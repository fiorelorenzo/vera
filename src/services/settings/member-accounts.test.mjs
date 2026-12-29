// LOR-1950: on a fresh installation an administrator gives a permission; the member then connects a calendar, schedules a chat and is told of it, all alone and with
// nobody touching a file; and without the permission the service refuses. Real parts throughout: the installer's own tenant, the Settings service over its HTTP routes,
// the Google account's sign-in, the notifier's pass and the push sender. Stood in: the Google account's container, the head's database and inbox, the push network.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { can as realCan, canUseConnector, cannotConnect, sectionsOf } from "../../tenant/capabilities.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { buildTenant, tenantFiles } from "../../install/scaffold.mjs";
import { scheduleOwners, createStore } from "../routine-notify/store.mjs";
import { resolvePasses, sendFor } from "../routine-notify/passes.mjs";
import { tick } from "../routine-notify/tick.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";
import { createGoogleAccounts } from "./google-accounts.mjs";
import { createLinkedAccounts } from "./linked-accounts.mjs";
import { catalog } from "./connector-catalog/index.mjs";
import { ensureNoticeKeys, noticeKeyFile } from "../../secrets/notice-key.mjs";
import { assertWhatsappRoom } from "./member-limits.mjs";

const KEY = "k".repeat(40);
const OWNER = { email: "owner@example.com", name: "Olive Owner", userId: "65f0c0ffee00000000000001" };
const MIA = { email: "mia@example.com", name: "Mia Member", userId: "65f0c0ffee00000000000002" };
const LEO = { email: "leo@example.com", name: "Leo Member", userId: "65f0c0ffee00000000000003" };
const PEOPLE = { owner: OWNER, mia: MIA, leo: LEO };

/** A fresh install's tenant, as `veractl install` writes it, served by the Settings service's own HTTP routes. */
async function install(t) {
  const fresh = buildTenant({ id: "homebase", domain: "vera.example.com", adminEmail: OWNER.email, adminUserId: OWNER.userId });
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), tenantText: () => tenantFiles(fresh)["tenant.yaml"] });
  t.after(s.cleanup);
  for (const [path, text] of Object.entries(tenantFiles(fresh))) {
    mkdirSync(dirname(join(s.dir, path)), { recursive: true });
    writeFileSync(join(s.dir, path), text);
  }
  await s.store.snapshot();
  const tenantNow = async () => parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");

  // The account's own server, as the container the installation runs would answer on the account's port.
  const asked = [];
  const fetchGoogle = async (url, init) => {
    const target = new URL(url);
    if (target.pathname === "/oauth2callback") return new Response('<span class="user-id">mia@example.com</span>', { status: 200 });
    const message = JSON.parse(init.body);
    asked.push(message.method);
    if (message.method !== "tools/call") return new Response(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }), { status: message.id === undefined ? 202 : 200, headers: { "mcp-session-id": "1" } });
    const link = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=st-1";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `Authorization URL: ${link}` }] } }), { status: 200 });
  };
  const can = (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability);
  const deps = { audit: s.audit, can, tenantNow, env: s.env };
  const googleAccounts = createGoogleAccounts({ ...deps, fetch: fetchGoogle, nameTaken: s.settings.googleNameTaken, uploads: s.settings.clientUploads });
  const linkedAccounts = createLinkedAccounts({ ...deps, change: s.settings.change, jobs: s.jobs, ownChanges: s.settings.ownChanges, docker: async () => ({ code: 1, stdout: "" }) });
  t.after(() => googleAccounts.close());
  const server = createServer({
    settings: s.settings,
    googleAccounts,
    linkedAccounts,
    bearer: () => KEY,
    identify: (headers) => {
      const who = PEOPLE[headers["x-vera-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (as, path, { method = "GET", body } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, "x-vera-identity": as, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  /** A change from People and roles, as the administrator: what its dialogs send. */
  const administer = async (ops) => {
    const done = await call("owner", "/v1/changes", { method: "POST", body: { ops, expectedRevision: await s.store.head() } });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    await s.jobs.idle();
  };
  return { s, call, administer, tenantNow, asked };
}

/** What the Google wizard does on the person's page: the client file, then the account. */
async function addGoogle(call, as, name, email) {
  const saved = await call(as, "/v1/google-accounts/client", { method: "PUT", body: { server: name, file: JSON.stringify({ installed: { client_id: "1-a.apps.googleusercontent.com", client_secret: "s3cret" } }) } });
  if (saved.status !== 200) return saved;
  const view = await call(as, "/v1/connections");
  const port = (await call(as, "/v1/google-accounts")).json.nextPort;
  const server = catalog.serverFor(catalog.get("google-workspace"), { name, port, email });
  return call(as, "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: server }], expectedRevision: view.json.revision } });
}

/** The head's database, holding what the notifier reads of it. */
function headDatabase({ users, schedules, runs, messages }) {
  const match = (row, query) =>
    Object.entries(query).every(([key, wanted]) => {
      const value = row[key];
      if (wanted === null) return value === undefined || value === null;
      if (wanted?.$in) return wanted.$in.map(String).includes(String(value));
      if (wanted?.$ne !== undefined) return value !== wanted.$ne;
      if (wanted?.$gte) return value >= wanted.$gte;
      if (wanted?.$exists !== undefined) return (value !== undefined) === wanted.$exists;
      return String(value) === String(wanted);
    });
  const tables = { users, schedules, scheduleruns: runs, messages };
  const find = (rows) => {
    const chain = { project: () => chain, sort: () => chain, limit: () => chain, toArray: async () => rows };
    return chain;
  };
  return { db: async () => ({ collection: (name) => ({ find: (query) => find(tables[name].filter((row) => match(row, query))), distinct: async (field, query) => [...new Set(tables[name].filter((row) => match(row, query)).map((row) => row[field]))] }) }) };
}

test("given the permission, a member connects a calendar, schedules a chat and is told of it, alone; without it the service refuses", async (t) => {
  const { s, call, administer, tenantNow, asked } = await install(t);

  // The administrator, from People and roles: a role as "Add role" makes it, then the person.
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [], voices: ["*"], connectors: ["*"] }] }]);
  await administer([{ op: "append", path: ["roles", 0, "members"], value: MIA.email }]);
  assert.deepEqual(cannotConnect(await tenantNow(), MIA.email), ["google", "services", "whatsapp", "telegram", "browser", "machine", "plan", "github", "key"], "a fresh installation gives nothing of this");
  assert.ok(sectionsOf(await tenantNow(), MIA.email).has("schedules"));

  // Before the permission: refused at the service, saying who gives it, and nothing is written.
  const early = await addGoogle(call, "mia", "gws-mia", MIA.email);
  assert.equal(early.status, 403, JSON.stringify(early.json));
  assert.match(early.json.message, /takes a permission: ask your administrator \(owner@example\.com\)/);
  const before = await call("mia", "/v1/connections");
  assert.deepEqual([before.json.may.supported, before.json.ownKeys, before.json.permissionFrom], [false, false, OWNER.email]);
  const linear = catalog.serverFor(catalog.get("linear"), { name: "linear" });
  assert.equal((await call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: before.json.revision } })).status, 403);
  assert.equal((await call("mia", "/v1/linked-accounts/accounts", { method: "POST", body: { kind: "whatsapp" } })).status, 403);

  // One press in People and roles.
  await administer([{ op: "set", path: ["roles", 0, "grants"], value: ["accounts.google"] }]);
  assert.ok(!cannotConnect(await tenantNow(), MIA.email).includes("google"));

  // A calendar: her own Google account, added and signed in from her Connections page.
  const view = await call("mia", "/v1/connections");
  assert.equal(view.status, 200);
  assert.deepEqual([view.json.may.supported, view.json.may.custom, view.json.ownKeys], [true, false, true]);
  const added = await addGoogle(call, "mia", "gws-mia", MIA.email);
  assert.equal(added.status, 200, JSON.stringify(added.json));
  await s.jobs.idle();
  assert.equal((await call("mia", `/v1/connections/jobs/${added.json.job.id}`)).json.status, "done");
  const flow = await call("mia", "/v1/google-accounts/sign-ins", { method: "POST", body: { server: "gws-mia" } });
  assert.equal(flow.status, 200, JSON.stringify(flow.json));
  const port = new URL((await tenantNow()).servers.find((server) => server.name === "gws-mia").transport.url).port;
  const signed = await call("mia", `/v1/google-accounts/sign-ins/${flow.json.flow.id}/address`, { method: "POST", body: { address: `http://localhost:${port}/oauth2callback?state=st-1&code=c` } });
  assert.equal(signed.json.flow.status, "signed-in", JSON.stringify(signed.json));
  assert.ok(asked.includes("tools/call"));

  const after = await tenantNow();
  assert.ok(after.voices.find((voice) => voice.id === "chat").servers.includes("gws-mia"), "the shared voice mounts it");
  assert.equal(canUseConnector(after, MIA.email, "gws-mia"), true);
  assert.equal(canUseConnector(after, OWNER.email, "gws-mia"), false, "the same voice, another person speaking: not theirs to use");

  // A scheduled chat of hers ran, then failed. The notifier, started before she was invited, finds her by it.
  const conversationId = "c-mia-1";
  const started = new Date(Date.UTC(2026, 11, 26, 8, 0));
  const mongo = headDatabase({
    users: [{ _id: MIA.userId }],
    schedules: [{ id: "s1", user: MIA.userId, name: "Morning brief" }],
    runs: [{ _id: "r1", user: MIA.userId, scheduleId: "s1", status: "success", conversationId, updatedAt: new Date(started.getTime() + 60_000) }, { _id: "r2", user: MIA.userId, scheduleId: "s1", status: "error", error: "boom", conversationId: "c-mia-2", updatedAt: new Date(started.getTime() + 120_000) }],
    messages: [{ user: MIA.userId, conversationId, isCreatedByUser: false, text: "Two meetings today.", content: [{ type: "text", text: "Two meetings today." }] }],
  });

  // The head's inbox, with the public keys `render` gives it; the notifier with its own key; and her device.
  const push = join(s.scratch, "push");
  mkdirSync(push, { recursive: true });
  const home = join(s.scratch, "config");
  const [, ...keys] = ensureNoticeKeys("homebase", { home }).split(",");
  const publicKeys = new Map(keys.map((entry) => [entry.slice(0, entry.indexOf("=")), createPublicKey({ key: Buffer.from(entry.slice(entry.indexOf("=") + 1), "base64"), format: "der", type: "spki" })]));
  process.env.VERA_NOTICE_SERVICE = "routine-notify";
  process.env.VERA_IDENTITY_SIGNING_KEY_FILE = noticeKeyFile("homebase", "routine-notify", home);
  writeFileSync(join(push, "subscriptions.json"), JSON.stringify([{ endpoint: "https://push.example.test/mia", keys: {}, userId: MIA.userId, email: MIA.email, kind: "mobile" }, { endpoint: "https://push.example.test/owner", keys: {}, userId: OWNER.userId, kind: "mobile" }]));
  const posted = [];
  const inbox = createHttp((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      // The head's own rule (`tenant.js`, which its spec checks against the sender's token).
      const [version, part, signature] = String(req.headers["x-tenant-token"]).split(".");
      const claims = part ? JSON.parse(Buffer.from(part, "base64url")) : {};
      if (!publicKeys.has(claims.svc) || !verify(null, Buffer.from(`${version}.${part}`), publicKeys.get(claims.svc), Buffer.from(signature, "base64url"))) return res.writeHead(401).end();
      assert.ok(claims.exp - claims.iat <= 300, "a token lives minutes");
      posted.push({ userId: claims.uid, ...JSON.parse(body) });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ conversationId: JSON.parse(body).conversationId }));
    });
  });
  await new Promise((resolve) => inbox.listen(0, "127.0.0.1", resolve));
  t.after(() => inbox.close());
  process.env.LIBRECHAT_INBOX_URL = `http://127.0.0.1:${inbox.address().port}/api/tenant/inbox`;
  process.env.LIBRECHAT_PUSH_FILE = join(push, "subscriptions.json");
  const { say } = await import("../notify/librechat-say.mjs");

  const served = await tenantNow();
  const passes = resolvePasses({ tenant: served, stateDir: join(s.scratch, "notify"), scheduled: await scheduleOwners(mongo) });
  const pass = passes.find((each) => each.ownerUserId === MIA.userId);
  assert.ok(pass, "she has a pass though no sender of the file names her");
  const sent = [];
  const strings = chatStrings("en").routine;
  const send = sendFor({ say: (args, deps) => say(args, { ...deps, send: async (subscription, payload) => (sent.push({ to: subscription.endpoint, payload }), { ok: true }) }), strings, tenant: served, userId: MIA.userId });
  const run = () => tick({ store: createStore({ mongo, ownerUserId: MIA.userId }), send, statePath: pass.statePath, since: started, strings });
  await run(); // her first pass: it begins where the service did
  const outcome = await run();
  assert.equal(outcome.failed, null);
  assert.deepEqual(posted.map((each) => [each.userId, each.conversationId, each.notice === true]), [[MIA.userId, conversationId, true], [MIA.userId, "c-mia-2", false]], "a notice for the success and a note for the failure alone, in her own chats");
  assert.deepEqual(sent.map((each) => [each.to, each.payload.path]), [["https://push.example.test/mia", "/c/c-mia-1"], ["https://push.example.test/mia", "/c/c-mia-2"]], "her device and nobody else's");
  assert.match(JSON.stringify(sent[0].payload), /Morning brief/);
});

test("each kind is its own permission, to a role or to those in none, and another account is never taken over", async (t) => {
  const { s, call, administer, tenantNow } = await install(t);
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [MIA.email], grants: ["accounts.services"], voices: ["*"], connectors: ["*"] }] }]);
  const offered = (await call("mia", "/v1/connectors/catalog")).json.entries.map((entry) => entry.id);
  assert.ok(offered.includes("linear") && offered.includes("github") && !offered.includes("google-workspace") && !offered.includes("whatsapp"), "only what she holds a permission for is offered");
  assert.equal((await addGoogle(call, "mia", "gws-mia", MIA.email)).status, 403);
  // Her permission opens no connector for everybody, none by its address, and no database.
  const linear = catalog.serverFor(catalog.get("linear"), { name: "linear" });
  const custom = { ...linear, name: "elsewhere", transport: { kind: "streamable-http", url: "https://mcp.elsewhere.example/mcp" } };
  const view = (await call("mia", "/v1/connections")).json;
  assert.equal((await call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: custom }], expectedRevision: view.revision } })).status, 403);
  assert.equal((await call("mia", "/v1/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: view.revision } })).status, 403);
  assert.equal(parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).servers.filter((server) => server.owner === MIA.email).length, 0);

  // Leo, in no role, holds nothing until the member block is given it.
  assert.equal((await addGoogle(call, "leo", "gws-main", LEO.email)).status, 403);
  await administer([{ op: "set", path: ["access", "member"], value: { grants: ["accounts.google"] } }]);
  // Leo's Google account, removed: its name holds his sign-in in the container, so nobody else is given it.
  const mine = await addGoogle(call, "leo", "gws-main", LEO.email);
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  await s.jobs.idle();
  const now = (await call("leo", "/v1/connections")).json;
  const at = now.config.servers.findIndex((server) => server.name === "gws-main");
  assert.equal((await call("leo", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "unset", path: ["servers", at] }], expectedRevision: now.revision } })).status, 200);
  await s.jobs.idle();
  await administer([{ op: "set", path: ["roles", 0, "grants"], value: ["accounts.services", "accounts.google"] }]);
  const taken = await addGoogle(call, "mia", "gws-main", LEO.email);
  assert.equal(taken.status, 409, JSON.stringify(taken.json));
  assert.ok(!(await tenantNow()).servers.some((server) => server.name === "gws-main"));
});

test("a person's own connector names no file of its choosing: nobody else's sealed file is written over", async (t) => {
  const { s, call } = await install(t);
  const role = { op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [MIA.email, LEO.email], grants: ["accounts.google", "accounts.services"], voices: ["*"], connectors: ["*"] }] };
  assert.equal((await call("owner", "/v1/changes", { method: "POST", body: { ops: [role], expectedRevision: await s.store.head() } })).status, 200);
  await s.jobs.idle();
  const mine = await addGoogle(call, "leo", "gws-leo", LEO.email);
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  await s.jobs.idle();
  const clientFile = join(s.clients, "homebase", "google-client-gws-leo.secret");
  const before = readFileSync(clientFile, "utf8");

  const app = catalog.serverFor(catalog.get("github"), { name: "github", refs: { key: "CONN_GITHUB_MIA" } });
  const add = async (file) => {
    const view = (await call("mia", "/v1/connections")).json;
    return call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "set", path: ["credentials", "CONN_GITHUB_MIA"], value: file }, { op: "append", path: ["servers"], value: app }], credentials: [{ ref: "CONN_GITHUB_MIA", action: "set", value: "invented-token" }], expectedRevision: view.revision } });
  };
  // Leo's client file, and a file the installation makes later: neither is Mia's to name.
  for (const file of ["google-client-gws-leo.secret", "openwa-admin.secret"]) {
    const refused = await add(file);
    assert.equal(refused.status, 422, JSON.stringify(refused.json));
  }
  assert.equal(readFileSync(clientFile, "utf8"), before);
  assert.ok(!existsSync(join(s.clients, "homebase", "openwa-admin.secret")));
  const made = await add("conn_github_mia.secret");
  assert.equal(made.status, 200, JSON.stringify(made.json));
  await s.jobs.idle();

  // A client file another person sent for an account they have not added yet.
  const client = (as) => call(as, "/v1/google-accounts/client", { method: "PUT", body: { server: "gws-later", file: JSON.stringify({ installed: { client_id: "2-b.apps.googleusercontent.com", client_secret: "other" } }) } });
  assert.equal((await client("leo")).status, 200);
  assert.equal((await client("mia")).status, 409);
  assert.equal((await call("mia", "/v1/google-accounts/client/gws-later", { method: "DELETE" })).status, 409);
});

test("a member's additions are limited: six an hour, two Google accounts, and the installation's four WhatsApp numbers", async (t) => {
  const { s, call, administer } = await install(t);
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [MIA.email], grants: ["accounts.google"], voices: ["*"], connectors: ["*"] }] }]);
  for (const name of ["gws-one", "gws-two"]) assert.equal((await addGoogle(call, "mia", name, MIA.email)).status, 200);
  const third = await addGoogle(call, "mia", "gws-three", MIA.email);
  assert.deepEqual([third.status, third.json.code], [422, "google_yours"]);

  const remove = async (name) => {
    const view = (await call("mia", "/v1/connections")).json;
    const at = view.config.servers.findIndex((server) => server.name === name);
    return call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "unset", path: ["servers", at] }], expectedRevision: view.revision } });
  };
  // Two additions so far; four more changes, and the seventh is refused. The administrator is not counted.
  for (const name of ["gws-one", "gws-two"]) {
    assert.equal((await remove(name)).status, 200);
    assert.equal((await addGoogle(call, "mia", name, MIA.email)).status, 200);
  }
  const seventh = await remove("gws-one");
  assert.deepEqual([seventh.status, seventh.json.code], [429, "too_many_changes"], JSON.stringify(seventh.json));
  assert.ok(Date.parse(seventh.json.resetAt) > Date.now());
  assert.equal((await addGoogle(call, "owner", "gws-owner", OWNER.email)).status, 200);
  await s.jobs.idle();

  // Four numbers in the one container: the fifth is refused, and a member is told whom to ask.
  const linked = ["a", "b", "c", "d"].map((id) => catalog.serverFor(catalog.get("whatsapp"), { name: `whatsapp-${id}`, account: id, refs: { key: `CONN_WHATSAPP_${id.toUpperCase()}` }, files: { adminKeyFile: "openwa-admin.secret" } }));
  const tenant = parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  assert.throws(() => assertWhatsappRoom({ ...tenant, servers: linked.map((server) => ({ ...server, hosted: server.hosted })) }, MIA.email), (error) => error.code === "whatsapp_full" && error.reason === OWNER.email);
});

test("a member's own changes that restart are counted too: a new key, a connector moved between voices", async (t) => {
  const { s, call, administer, tenantNow } = await install(t);
  const chat = (await tenantNow()).voices.find((voice) => voice.id === "chat");
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [MIA.email], grants: ["accounts.services"], voices: ["*"], connectors: ["*"] }] }]);
  await administer([{ op: "append", path: ["voices"], value: { ...parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).voices.find((voice) => voice.id === chat.id), id: "work", softDefault: false } }]);
  const view = async () => (await call("mia", "/v1/connections")).json;
  const post = async (body) => call("mia", "/v1/connections/changes", { method: "POST", body: { ...body, expectedRevision: (await view()).revision } });
  const app = catalog.serverFor(catalog.get("github"), { name: "github", refs: { key: "CONN_GITHUB_MIA" } });
  const key = { op: "set", path: ["credentials", "CONN_GITHUB_MIA"], value: "conn_github_mia.secret" };
  const value = (text) => [{ ref: "CONN_GITHUB_MIA", action: "set", value: text }];
  assert.equal((await post({ ops: [key, { op: "append", path: ["servers"], value: app }], credentials: value("first") })).status, 200);
  for (let n = 0; n < 2; n += 1) assert.equal((await post({ ops: [key], credentials: value(`key-${n}`) })).status, 200);
  for (const voices of [["work"], ["chat"], ["work"]]) assert.equal((await post({ ops: [{ op: "set", path: ["mounts", "github"], value: voices }] })).status, 200);
  const seventh = await post({ ops: [{ op: "set", path: ["mounts", "github"], value: ["chat"] }] });
  assert.deepEqual([seventh.status, seventh.json.code], [429, "too_many_changes"], JSON.stringify(seventh.json));
  await s.jobs.idle();
});
