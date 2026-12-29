// Who reads a project shared with a team, by the service's own reading of the head's database, held to the head's rule
// (`apps/librechat`, `teamAccess.spec.js`): the same people, at both levels, and the tenant's records alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "mongodb";
import { tenantDb } from "../../shared/tenant-db.mjs";
import { createProjects } from "./projects.mjs";
import { createProposals } from "./proposals.mjs";
import { createRecords } from "./records.mjs";
import { createStore } from "./store.mjs";

const same = (value, wanted) => (wanted === null ? value == null : String(value) === String(wanted));
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, wanted]) => {
    if (key === "$or") return wanted.some((one) => matches(doc, one));
    if (wanted?.$in) return wanted.$in.some((one) => same(doc[key], one));
    if (wanted && typeof wanted === "object" && "$ne" in wanted) return !same(doc[key], wanted.$ne);
    return same(doc[key], wanted);
  });

/** The head's database over plain arrays, read as the tenant `alpha`, as the service reads it. */
function database(data) {
  const collection = (name) => ({
    findOne: async (filter) => (data[name] ?? []).find((doc) => matches(doc, filter)) ?? null,
    find: (filter) => {
      const found = () => (data[name] ?? []).filter((doc) => matches(doc, filter));
      const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => found() };
      return cursor;
    },
  });
  return { db: async () => tenantDb({ collection }, "alpha") };
}

const oid = () => new ObjectId();
const people = Object.fromEntries(
  Object.entries({
    ada: {},
    bea: {},
    lee: {},
    jo: {},
    cat: {},
    hal: {},
    boss: { role: "ADMIN" },
    end: { accessEndedAt: new Date() },
    exp: { guestExpiresAt: new Date(Date.now() - 1000) },
    gil: { role: "GUEST", guestExpiresAt: new Date(Date.now() + 600_000) },
    pat: { role: "PERSON" },
    far: { role: "PERSON" },
  }).map(([name, extra]) => [name, { _id: oid(), role: "USER", tenantId: "alpha", ...extra }]),
);
const id = (name) => String(people[name]._id);

function installation() {
  const teams = { home: oid(), made: oid(), closed: oid(), foreign: oid() };
  const projects = { view: oid(), edit: oid(), home: oid() };
  const member = (teamId, name, tenantId = "alpha") => ({ teamId, userId: people[name]._id, tenantId });
  const grant = (project, teamId, permBits) => ({ resourceType: "project", resourceId: projects[project], principalType: "team", principalId: teamId, permBits, tenantId: "alpha" });
  const data = {
    users: Object.values(people),
    chatprojects: [
      { _id: projects.view, name: "Read", user: id("ada"), tenantId: "alpha" },
      { _id: projects.edit, name: "Write", user: id("ada"), tenantId: "alpha" },
      { _id: projects.home, name: "All", user: id("ada"), tenantId: "alpha" },
    ],
    verateams: [
      { _id: teams.home, kind: "home", tenantId: "alpha" },
      { _id: oid(), kind: "home", tenantId: "beta" },
      { _id: teams.made, kind: "made", tenantId: "alpha" },
      { _id: teams.closed, kind: "made", closedAt: new Date(), tenantId: "alpha" },
      { _id: teams.foreign, kind: "made", tenantId: "beta" },
    ],
    veramemberships: [
      ...["bea", "lee", "end", "exp", "pat"].map((name) => member(teams.made, name)),
      member(teams.closed, "cat"),
      member(teams.foreign, "far"),
      member(teams.made, "far", "beta"),
    ],
    aclentries: [grant("view", teams.made, 1), grant("edit", teams.made, 3), grant("home", teams.home, 1), grant("view", teams.closed, 1), grant("view", teams.foreign, 1)],
    tenantsharedprojects: [],
  };
  return { data, teams, projects, member };
}

const reach = async (records, name) => (await records.list(id(name))).filter((project) => project.userId !== id(name)).map((project) => [project.name, project.access]);
const ALL = [["All", "viewer"], ["Read", "viewer"], ["Write", "editor"]];
const HOME = [["All", "viewer"]];

test("a project shared with a team is read by who is in it now, and by nobody else", async () => {
  const { data } = installation();
  // The service's cursor does not sort in this stand-in.
  const records = createRecords({ mongo: database(data), teamsOn: () => true });
  const expected = {
    bea: ALL,
    hal: HOME,
    boss: HOME,
    cat: HOME,
    end: [],
    exp: [],
    gil: [],
    pat: [["Read", "viewer"], ["Write", "editor"]],
    far: [],
  };
  for (const [name, seen] of Object.entries(expected)) assert.deepEqual((await reach(records, name)).sort(), seen, name);
});

test("leaving and joining count at the next call, and with teams off no grant to one counts", async () => {
  const { data, teams, member } = installation();
  const records = createRecords({ mongo: database(data), teamsOn: () => true });
  assert.deepEqual((await reach(records, "lee")).sort(), ALL);
  assert.deepEqual(await reach(records, "jo"), HOME);
  data.veramemberships.splice(data.veramemberships.findIndex((each) => each.userId === people.lee._id), 1);
  data.veramemberships.push(member(teams.made, "jo"));
  assert.deepEqual(await reach(records, "lee"), HOME);
  assert.deepEqual((await reach(records, "jo")).sort(), ALL);
  assert.deepEqual(await reach(createRecords({ mongo: database(data) }), "bea"), []);
  assert.deepEqual(await reach(createRecords({ mongo: database(data), teamsOn: async () => false }), "bea"), []);
});

test("a project a team reads is a shared one: a machine does not write in it, and no first brief is on offer above it", async (t) => {
  const { data, projects: ids } = installation();
  const dir = mkdtempSync(join(tmpdir(), "projects-teams-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const records = createRecords({ mongo: database(data), teamsOn: () => true });
  const projects = createProjects({ store: createStore({ root: join(dir, "repos") }), records, frame: () => ({ "brief.md": "# Brief\n" }), proposals: createProposals({ root: join(dir, "proposals") }) });
  const [ada] = [{ userId: id("ada"), email: "ada@example.com" }];
  const listed = await records.list(ada.userId);
  assert.ok(listed.every((project) => project.shared && project.everShared));
  await assert.rejects(projects.write({ ...ada, machine: "desk" }, String(ids.view), [{ path: "drafts/x.md", content: "x" }], { kind: "machine", machine: "desk" }), /this project is shared/);

  // LOR-2081's rule: a new project with a sub-project a team reads asks for no first brief, since its members would get it with no card.
  const parent = oid();
  data.chatprojects.push({ _id: parent, name: "New", user: id("ada"), firstBriefUntil: new Date(Date.now() + 60_000), tenantId: "alpha" });
  assert.equal((await projects.pages(ada, String(parent))).firstBrief, true);
  data.chatprojects.find((doc) => doc._id === ids.view).parentProjectId = String(parent);
  assert.equal((await projects.pages(ada, String(parent))).firstBrief, false);
});

// The head's matrix (`teamShares.spec.js`, "a project a team owns"), by the service's reading of the same records.
test("a project a team owns is its managers' and nobody's by name, the person it came from included", async () => {
  const { data, teams, member } = installation();
  const ours = oid();
  data.chatprojects.push({ _id: ours, name: "Ours", user: id("bea"), teamId: teams.made, trackerLinks: [{ server: "s", kind: "k", name: "n" }], tenantId: "alpha" });
  data.veramemberships.splice(0, data.veramemberships.length, ...[["ada", "owner"], ["bea", "member"], ["boss", "administrator"], ["lee", "member"], ["end", "owner"]].map(([name, role]) => ({ ...member(teams.made, name), roles: [role] })));
  data.aclentries.push({ resourceType: "project", resourceId: ours, principalType: "team", principalId: teams.made, permBits: 3, tenantId: "alpha" });
  data.aclentries.push({ resourceType: "project", resourceId: ours, principalType: "user", principalId: people.jo._id, permBits: 1, tenantId: "alpha" });
  const records = createRecords({ mongo: database(data), teamsOn: () => true });
  const seen = async (name) => {
    const found = (await records.list(id(name))).find((project) => project.id === String(ours));
    return found ? [found.access, found.trackerLinks.length] : null;
  };
  const expected = { ada: ["manager", 1], boss: ["manager", 1], bea: ["editor", 0], lee: ["editor", 0], jo: ["viewer", 0], hal: null, end: null, cat: null };
  for (const [name, row] of Object.entries(expected)) assert.deepEqual(await seen(name), row, name);
  // A team that changes what its administrators may do changes who manages.
  data.verateams.find((team) => team._id === teams.made).roles = [{ key: "administrator", can: ["members"] }];
  assert.deepEqual(await seen("boss"), ["editor", 0]);
  // With teams off no grant to a team counts, and the record is still nobody's by name.
  const off = createRecords({ mongo: database(data) });
  assert.equal((await off.list(id("bea"))).find((project) => project.id === String(ours)).access, "owner");
  assert.equal((await off.list(id("ada"))).some((project) => project.id === String(ours)), false);
});

test("a team's project dies with whom it came from only where no other person of the team stays", async () => {
  const { data, teams, member } = installation();
  const ours = oid();
  data.chatprojects.push({ _id: ours, name: "Ours", user: id("bea"), teamId: teams.made, tenantId: "alpha" });
  data.veramemberships.splice(0, data.veramemberships.length, member(teams.made, "bea"), member(teams.made, "lee"));
  data.tenanterasures = [];
  const records = createRecords({ mongo: database(data) });
  assert.deepEqual(await records.diesWith(id("bea")), []);
  data.tenanterasures.push({ userId: id("lee"), state: "waiting", tenantId: "alpha" });
  assert.deepEqual(await records.diesWith(id("bea")), [String(ours)]);
  data.tenanterasures.length = 0;
  data.veramemberships.pop();
  assert.deepEqual(await records.diesWith(id("bea")), [String(ours)]);
});

test("a team that closes with whom owns it takes every project's pages, the others' too", async () => {
  const { data, teams, member } = installation();
  const [hers, theirs] = [oid(), oid()];
  data.chatprojects.push({ _id: hers, name: "Hers", user: id("bea"), teamId: teams.made, tenantId: "alpha" });
  data.chatprojects.push({ _id: theirs, name: "Theirs", user: id("lee"), teamId: teams.made, tenantId: "alpha" });
  data.veramemberships.splice(0, data.veramemberships.length, { ...member(teams.made, "bea"), roles: ["owner"] }, { ...member(teams.made, "lee"), roles: ["member"] });
  data.tenanterasures = [{ userId: id("bea"), state: "running", tenantId: "alpha" }, { userId: id("lee"), state: "waiting", tenantId: "alpha" }];
  const records = createRecords({ mongo: database(data) });
  assert.deepEqual((await records.diesWith(id("bea"))).sort(), [String(hers), String(theirs)].sort());
  // Who does not own it takes their own alone: it is the owner's erasure that closes the team.
  assert.deepEqual(await records.diesWith(id("lee")), [String(theirs)]);
});
