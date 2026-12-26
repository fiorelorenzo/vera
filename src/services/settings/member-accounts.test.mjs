// LOR-1950: a person invited with the defaults of a fresh installation connects a calendar, schedules a chat and is told of it, with nobody touching a file, and
// what the administrator does not allow is refused by the service. Real parts throughout: the installer's own tenant, the Settings service over its HTTP routes,
// the Google account's sign-in, the notifier's pass and the push sender. Stood in: the Google account's container, the head's database and inbox, the push network.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { accountsNotAllowed, can as realCan, canUseConnector, sectionsOf } from "../../tenant/capabilities.mjs";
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
  const googleAccounts = createGoogleAccounts({ ...deps, fetch: fetchGoogle, nameTaken: s.settings.googleNameTaken });
  const linkedAccounts = createLinkedAccounts({ ...deps, change: s.settings.change, jobs: s.jobs });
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

test("invited with defaults: a member connects a calendar, schedules a chat and is told of it, and nobody touches a file", async (t) => {
  const { s, call, administer, tenantNow, asked } = await install(t);

  // The administrator, from People and roles: a role as "Add role" makes it, then the person.
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [], grants: [], notAllowed: [], voices: ["*"], connectors: ["*"] }] }]);
  await administer([{ op: "append", path: ["roles", 0, "members"], value: MIA.email }]);
  const tenant = await tenantNow();
  assert.deepEqual(accountsNotAllowed(tenant, MIA.email), []);
  assert.ok(sectionsOf(tenant, MIA.email).has("schedules"));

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

  // A scheduled chat of hers ran. The notifier, started before she was invited, finds her by it.
  const conversationId = "c-mia-1";
  const started = new Date(Date.UTC(2026, 11, 26, 8, 0));
  const mongo = headDatabase({
    users: [{ _id: MIA.userId }],
    schedules: [{ id: "s1", user: MIA.userId, name: "Morning brief" }],
    runs: [{ _id: "r1", user: MIA.userId, scheduleId: "s1", status: "success", conversationId, updatedAt: new Date(started.getTime() + 60_000) }],
    messages: [{ user: MIA.userId, conversationId, isCreatedByUser: false, text: "Two meetings today.", content: [{ type: "text", text: "Two meetings today." }] }],
  });

  // The head's inbox: the key it keeps beside the subscriptions, and her device.
  const push = join(s.scratch, "push");
  mkdirSync(push, { recursive: true });
  const noticeKey = "n".repeat(64);
  writeFileSync(join(push, "notice.key"), noticeKey);
  writeFileSync(join(push, "subscriptions.json"), JSON.stringify([{ endpoint: "https://push.example.test/mia", keys: {}, userId: MIA.userId, email: MIA.email, kind: "mobile" }, { endpoint: "https://push.example.test/owner", keys: {}, userId: OWNER.userId, kind: "mobile" }]));
  const posted = [];
  const inbox = createHttp((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      // The head's own rule (`tenant.js`, which its spec checks against the sender's token).
      const [, userId, mac] = /^p1\.([0-9a-f]{24})\.(.+)$/.exec(req.headers["x-tenant-token"]) ?? [];
      if (!userId || mac !== createHmac("sha256", noticeKey).update(`vera-notice.v1.${userId}`).digest("base64url")) return res.writeHead(401).end();
      posted.push({ userId, ...JSON.parse(body) });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ conversationId }));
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
  assert.deepEqual(posted.map((note) => [note.userId, note.conversationId]), [[MIA.userId, conversationId]], "one note, in her own chat");
  assert.deepEqual(sent.map((each) => each.to), ["https://push.example.test/mia"], "her device and nobody else's");
  assert.match(JSON.stringify(sent[0].payload), /Morning brief/);
});

test("what the administrator does not allow is refused by the service, for everybody and for a role, and another account is never taken over", async (t) => {
  const { s, call, administer, tenantNow } = await install(t);
  await administer([{ op: "set", path: ["roles"], value: [{ name: "team", capabilities: {}, members: [MIA.email], grants: [], notAllowed: [], voices: ["*"], connectors: ["*"] }] }]);

  await administer([{ op: "set", path: ["access", "notAllowed"], value: ["whatsapp"] }]);
  await administer([{ op: "set", path: ["roles", 0, "notAllowed"], value: ["google", "services"] }]);
  const client = await addGoogle(call, "mia", "gws-mia", MIA.email);
  assert.equal(client.status, 403);
  assert.match(client.json.error ?? client.json.message, /does not allow connecting a Google account/);
  const catalogSeen = await call("mia", "/v1/connectors/catalog");
  assert.deepEqual(catalogSeen.json.entries.map((entry) => entry.id), ["telegram"], "only what she may connect is offered");

  // Not only the screens: the change itself, written by hand as the page would send it, and the linking route.
  const view = (await call("mia", "/v1/connections")).json;
  const linear = catalog.serverFor(catalog.get("linear"), { name: "linear" });
  const refused = await call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: view.revision } });
  assert.equal(refused.status, 403);
  assert.match(JSON.stringify(refused.json), /does not allow connecting a service from the list/);
  await administer([{ op: "set", path: ["roles", 0, "notAllowed"], value: ["github"] }]);
  const offered = (await call("mia", "/v1/connectors/catalog")).json.entries.map((entry) => entry.id);
  assert.ok(offered.includes("linear") && !offered.includes("github"), "refusing GitHub refuses its connector of the list too");
  const app = catalog.serverFor(catalog.get("github"), { name: "github", refs: { key: "CONN_GITHUB_MIA" } });
  const again = await call("mia", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: app }], expectedRevision: (await call("mia", "/v1/connections")).json.revision } });
  assert.equal(again.status, 403);
  assert.match(JSON.stringify(again.json), /does not allow connecting GitHub/);
  await administer([{ op: "set", path: ["roles", 0, "notAllowed"], value: ["google", "services"] }]);
  assert.equal((await call("mia", "/v1/linked-accounts/accounts", { method: "POST", body: { kind: "whatsapp" } })).status, 403);
  assert.equal(parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).servers.filter((server) => server.owner === MIA.email).length, 0);

  // A person in no role is bound by everybody's list alone, and still opens no shared connector nor one by its address.
  const custom = { ...linear, name: "elsewhere", transport: { kind: "streamable-http", url: "https://mcp.elsewhere.example/mcp" } };
  const leo = (await call("leo", "/v1/connections")).json;
  assert.equal((await call("leo", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: custom }], expectedRevision: leo.revision } })).status, 403);
  assert.equal((await call("leo", "/v1/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: leo.revision } })).status, 403);

  // Leo's Google account, removed: its name holds his sign-in in the container, so nobody else is given it.
  const mine = await addGoogle(call, "leo", "gws-main", LEO.email);
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  await s.jobs.idle();
  const now = (await call("leo", "/v1/connections")).json;
  const at = now.config.servers.findIndex((server) => server.name === "gws-main");
  assert.equal((await call("leo", "/v1/connections/changes", { method: "POST", body: { ops: [{ op: "unset", path: ["servers", at] }], expectedRevision: now.revision } })).status, 200);
  await s.jobs.idle();
  await administer([{ op: "set", path: ["roles", 0, "notAllowed"], value: [] }]);
  const taken = await addGoogle(call, "mia", "gws-main", LEO.email);
  assert.equal(taken.status, 409, JSON.stringify(taken.json));
  assert.ok(!(await tenantNow()).servers.some((server) => server.name === "gws-main"));
});
