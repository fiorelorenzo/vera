// A shared project through the service's own API, with the head's records read from a small stand-in for its database: who reads and
// who writes follows the grants as they are at each request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "mongodb";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createHttp } from "./http.mjs";
import { createProjects } from "./projects.mjs";
import { createRemoved } from "./removed.mjs";
import { createProposals } from "./proposals.mjs";
import { createRecords } from "./records.mjs";
import { createStore } from "./store.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const TOKEN = "t".repeat(40);
const [ADA, GRACE, EVE] = ["a", "b", "e"].map((c) => c.repeat(24));
const PROJECT = "1".repeat(24);
const TENANT = { access: { owner: "ada@example.com" }, roles: [{ name: "team", members: ["grace@example.com", "eve@example.com"] }], voices: [{ id: "chat" }] };

const matches = (doc, filter) =>
  Object.entries(filter).every(([key, wanted]) => {
    if (key === "$or") return wanted.some((one) => matches(doc, one));
    // As MongoDB reads it: `null` matches a field that is not there.
    if (wanted === null) return doc[key] == null;
    if (wanted?.$in) return wanted.$in.some((one) => String(one) === String(doc[key]));
    return String(doc[key]) === String(wanted);
  });

/** `collection(name)` over plain arrays, with the queries the records make. */
function database(data) {
  const collection = (name) => ({
    findOne: async (filter) => data[name].find((doc) => matches(doc, filter)) ?? null,
    find: (filter) => {
      const found = () => data[name].filter((doc) => matches(doc, filter));
      const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => found() };
      return cursor;
    },
  });
  return { db: async () => ({ collection }), everyTenant: async () => ({ collection }), close: async () => {} };
}

test("a shared page is edited by a member under their own name, hidden from others, and gone at the next request once the grant is", async (t) => {
  const data = {
    chatprojects: [{ _id: new ObjectId(PROJECT), name: "Rollout", user: ADA }],
    users: [{ _id: new ObjectId(GRACE), role: "USER" }, { _id: new ObjectId(EVE), role: "USER" }],
    aclentries: [{ resourceType: "project", resourceId: new ObjectId(PROJECT), principalType: "user", principalId: new ObjectId(GRACE), permBits: 3 }],
    tenantsharedprojects: [],
  };
  const dir = mkdtempSync(join(tmpdir(), "projects-sharing-"));
  const access = serviceAccess({ aud: "projects", tenant: TENANT, tenantId: "t" });
  const projects = createProjects({ store: createStore({ root: join(dir, "repos") }), records: createRecords({ mongo: database(data) }), tenant: () => TENANT, frame: () => ({ "status.md": "## Now\n" }), proposals: createProposals({ root: join(dir, "proposals") }) });
  const server = serveMcp({ port: 0, token: TOKEN, serverName: "projects", tools: [], call: async () => ({}), http: createHttp({ projects, authorize: access.authorize, fileBytes: 1024 }) });
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const rest = async (uid, email, method, path, body) => {
    const headers = { authorization: `Bearer ${TOKEN}`, [IDENTITY_HEADER]: signIdentity({ uid, email, aud: "projects" }, KEY) };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/projects${path}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const grace = (method, path, body) => rest(GRACE, "grace@example.com", method, path, body);

  const read = await grace("GET", `/${PROJECT}/page?path=status.md`);
  assert.equal(read.status, 404, "nothing was started yet by its owner or an editor");
  const listed = await grace("GET", `/${PROJECT}/pages`);
  assert.equal(listed.body.project.access, "editor");
  const version = listed.body.pages.find((page) => page.path === "status.md").version;
  assert.equal((await grace("PUT", `/${PROJECT}/page`, { path: "status.md", content: "## Now\nStarted.\n", base: version })).status, 200);
  const history = await rest(ADA, "ada@example.com", "GET", `/${PROJECT}/history?path=status.md`);
  assert.equal(history.body.changes[0].author, "grace@example.com");
  await projects.propose({ userId: ADA, email: "ada@example.com", voice: "chat" }, PROJECT, { path: "brief.md", content: "x", reason: "y" }, { kind: "voice", voice: "chat" });
  assert.equal((await grace("GET", `/${PROJECT}/proposals`)).body.proposals.length, 1, "an editor sees it");

  assert.equal((await rest(EVE, "eve@example.com", "GET", `/${PROJECT}/pages`)).status, 404);

  // A paired machine writes in its person's own projects, not in a shared one.
  const machine = { userId: ADA, email: "ada@example.com", machine: "desk" };
  await assert.rejects(projects.write(machine, PROJECT, [{ path: "drafts/x.md", content: "x" }], { kind: "machine", machine: "desk" }), /this project is shared/);
  const grants = data.aclentries.splice(0);
  await projects.write(machine, PROJECT, [{ path: "drafts/x.md", content: "x" }], { kind: "machine", machine: "desk" });
  data.aclentries.push(...grants);

  data.aclentries[0] = { ...data.aclentries[0], principalType: "role", principalId: "USER", permBits: 1 };
  const viewed = await rest(EVE, "eve@example.com", "GET", `/${PROJECT}/page?path=status.md`);
  assert.equal(viewed.status, 200, "shared with their role");
  assert.equal((await grace("PUT", `/${PROJECT}/page`, { path: "status.md", content: "x", base: viewed.body.version })).status, 403, "read only now");

  assert.equal((await grace("GET", `/${PROJECT}/proposals`)).body.proposals.length, 0, "what waits is not for a reader");

  data.aclentries.length = 0;
  assert.equal((await grace("GET", `/${PROJECT}/pages`)).status, 404);
  assert.equal((await rest(ADA, "ada@example.com", "GET", `/${PROJECT}/pages`)).status, 200);
});

test("a project shared with a role reaches who holds it as a second head role", async () => {
  const data = {
    chatprojects: [{ _id: new ObjectId(PROJECT), name: "Rollout", user: ADA }],
    users: [{ _id: new ObjectId(GRACE), role: "USER", extraRoles: ["sales"], extraRolesFor: "support" }, { _id: new ObjectId(EVE), role: "support", extraRoles: ["sales"], extraRolesFor: "support" }],
    aclentries: [{ resourceType: "project", resourceId: new ObjectId(PROJECT), principalType: "role", principalId: "sales", permBits: 1 }],
    tenantsharedprojects: [],
  };
  const records = createRecords({ mongo: database(data) });
  assert.deepEqual((await records.list(EVE)).map((project) => [project.name, project.access]), [["Rollout", "viewer"]]);
  assert.deepEqual(await records.list(GRACE), [], "the extra roles of another role than the one they hold now count for nothing");
  Object.assign(data.users[1], { role: "GUEST", extraRolesFor: "GUEST" });
  assert.deepEqual(await records.list(EVE), [], "a guest holds no other role");
});

/** A state directory with a folder for each id, and what reads the database: `hidden` are the records the tenant's own reads do not see. */
async function orphans(t, { ids, records: kept, users = [{ _id: new ObjectId(ADA) }] }) {
  const data = { chatprojects: kept.map((id) => ({ _id: new ObjectId(id), name: "Rollout", user: ADA })), users, aclentries: [], tenantsharedprojects: [] };
  const dir = mkdtempSync(join(tmpdir(), "projects-gone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ root: join(dir, "repos") });
  const proposals = createProposals({ root: join(dir, "proposals") });
  const whole = database(data);
  const hidden = new Set();
  const state = { down: false, at: new Date("2026-12-01T00:00:00Z") };
  const scoped = database({ ...data, get chatprojects() { return data.chatprojects.filter((doc) => !hidden.has(String(doc._id))); } });
  const records = createRecords({ mongo: { db: scoped.db, everyTenant: async () => (state.down ? Promise.reject(new Error("unreachable")) : whole.db()) } });
  const logged = [];
  const removed = createRemoved({ stateDir: dir, records, log: (event) => logged.push(event), now: () => state.at });
  const projects = createProjects({ store, records, proposals, removed });
  const person = { kind: "person", email: "ada@example.com" };
  for (const id of ids) await store.write(id, [{ path: "status.md", content: "x" }], person);
  const sweep = () => removed.sweep([...store.ids(), ...proposals.ids()]);
  return { data, store, proposals, removed, projects, hidden, state, logged, sweep };
}
const id = (n) => String(n).repeat(24);

test("the folder of a project the head no longer has is set aside, put back when it is seen again, and removed after thirty days", async (t) => {
  const w = await orphans(t, { ids: [id(2), id(3), `frame-${ADA}`], records: [id(2)] });
  w.proposals.add(id(3), { path: "brief.md", content: "x", actor: {} });
  assert.deepEqual(await w.sweep(), { moved: 1, restored: 0, expired: 0 });
  assert.deepEqual(w.store.ids().sort(), [id(2), `frame-${ADA}`].sort());
  assert.deepEqual([w.removed.store.ids(), w.removed.proposals.ids(), w.proposals.ids()], [[id(3)], [id(3)], []]);

  w.data.chatprojects.push({ _id: new ObjectId(id(3)), name: "Back", user: ADA });
  assert.equal((await w.projects.read({ userId: ADA, email: "ada@example.com" }, id(3), "status.md")).content.toString(), "x", "read again, put back");
  assert.deepEqual([w.removed.ids(), w.proposals.ids()], [[], [id(3)]]);

  w.data.chatprojects.pop();
  await w.sweep();
  w.state.at = new Date("2026-12-30T00:00:00Z");
  assert.equal((await w.sweep()).expired, 0);
  w.state.at = new Date("2027-01-02T00:00:00Z");
  assert.equal((await w.sweep()).expired, 1);
  assert.deepEqual([w.removed.ids(), w.removed.store.ids()], [[], []]);
});

test("a record the tenant's own reads do not see is not taken for deleted", async (t) => {
  const w = await orphans(t, { ids: [id(2)], records: [id(2)] });
  w.hidden.add(id(2));
  assert.deepEqual(await w.sweep(), { moved: 0, restored: 0, expired: 0 });
  assert.equal(await w.projects.removeGone(id(2)), 0);
  assert.deepEqual(w.store.ids(), [id(2)]);
});

test("nothing moves while the database cannot say, or when most folders look deleted at once", async (t) => {
  const w = await orphans(t, { ids: [id(2), id(3), id(4), id(5)], records: [id(2)] });
  w.state.down = true;
  await assert.rejects(w.sweep(), /unreachable/);
  w.state.down = false;
  w.data.users.length = 0;
  assert.equal((await w.sweep()).moved, 0, "a database with nobody in it confirms nothing");
  w.data.users.push({ _id: new ObjectId(ADA) });
  assert.equal((await w.sweep()).moved, 0, "three of four");
  assert.equal(w.logged.at(-1).level, "error");
  assert.equal(w.store.ids().length, 4);
});

test("a person's own delete removes at once, set aside or not", async (t) => {
  const w = await orphans(t, { ids: [id(2), id(3)], records: [id(2)] });
  assert.equal(await w.projects.removeGone(id(2)), 0, "a project still there is not removed, whoever says so");
  assert.equal(await w.projects.removeGone(id(3)), 1);
  assert.deepEqual([w.store.ids(), w.removed.ids()], [[id(2)], []]);
});
