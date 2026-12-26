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
import { createProposals } from "./proposals.mjs";
import { createRecords } from "./records.mjs";
import { createStore } from "./store.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const TOKEN = "t".repeat(40);
const [ADA, GRACE, EVE] = ["a", "b", "e"].map((c) => c.repeat(24));
const PROJECT = "1".repeat(24);
const TENANT = { access: { owner: "ada@example.com" }, roles: [{ name: "team", members: ["grace@example.com", "eve@example.com"] }] };

const matches = (doc, filter) =>
  Object.entries(filter).every(([key, wanted]) => {
    if (key === "$or") return wanted.some((one) => matches(doc, one));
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
  return { db: async () => ({ collection }), close: async () => {} };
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
  const projects = createProjects({ store: createStore({ root: join(dir, "repos") }), records: createRecords({ mongo: database(data) }), frame: () => ({ "status.md": "## Now\n" }), proposals: createProposals({ root: join(dir, "proposals") }) });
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

test("the folder of a project the head no longer has is removed, and nothing while the head cannot say", async (t) => {
  const [KEPT, GONE] = ["2".repeat(24), "3".repeat(24)];
  const data = { chatprojects: [{ _id: new ObjectId(KEPT), name: "Rollout", user: ADA }], users: [{ _id: new ObjectId(ADA) }], aclentries: [], tenantsharedprojects: [] };
  const dir = mkdtempSync(join(tmpdir(), "projects-gone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ root: join(dir, "repos") });
  const proposals = createProposals({ root: join(dir, "proposals") });
  const mongo = database(data);
  let down = false;
  const records = createRecords({ mongo: { ...mongo, db: async () => (down ? Promise.reject(new Error("unreachable")) : mongo.db()) } });
  const projects = createProjects({ store, records, proposals });
  const person = { kind: "person", email: "ada@example.com" };
  for (const id of [KEPT, GONE, `frame-${ADA}`]) await store.write(id, [{ path: "status.md", content: "x" }], person);
  proposals.add(GONE, { path: "brief.md", content: "x", actor: {} });

  down = true;
  await assert.rejects(projects.removeGone(), /unreachable/);
  down = false;
  data.users = [];
  assert.equal(await projects.removeGone(), 0, "a database with nobody in it confirms nothing");
  assert.equal(store.ids().length, 3);

  data.users = [{ _id: new ObjectId(ADA) }];
  assert.equal(await projects.removeGone([KEPT]), 0, "a project still there is not removed, whoever says so");
  assert.equal(await projects.removeGone(), 1);
  assert.deepEqual(store.ids().sort(), [KEPT, `frame-${ADA}`].sort());
  assert.deepEqual(proposals.ids(), []);
});
