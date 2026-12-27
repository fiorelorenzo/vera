// The database store and the reader over it, with the database in memory: the same Settings change path as the git store's, for two
// tenants in one process, with a reader that runs while they change.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tenantDb } from "../../shared/tenant-db.mjs";
import { databaseSettings, fileSettings } from "../../tenant/settings-reader.mjs";
import { openDatabaseStore } from "./database-store.mjs";
import { memoryMongo } from "./mongo.fixture.mjs";
import { ADMIN, fakeExecutor, makeSettings, makeTenantDir } from "./test-support.mjs";

const crew = (...members) => (text) => `${text}\nroles:\n  - name: crew\n    capabilities: {}\n    members: [${members.join(", ")}]\n`;
const members = (tenant) => tenant.roles[0].members;

/** One database in memory, `tenantDb` of it for each tenant, which a test can take away. */
function database() {
  const mongo = memoryMongo();
  const at = { away: false };
  const db = (tenantId) => async () => {
    if (at.away) throw new Error("connect ECONNREFUSED 127.0.0.1:27018");
    return tenantDb(await mongo.db(), tenantId);
  };
  return { db, at, data: mongo.data };
}

/** A Settings core of `tenantId` over the database store, with a folder of its own. */
async function core(t, shared, tenantId, options = {}) {
  const s = await makeSettings({ tenantText: crew("ann@example.test"), ...options, storeFor: (dirs) => openDatabaseStore({ tenantDir: dirs.dir, checkoutFile: join(dirs.scratch, "checkout.json"), db: shared.db(tenantId) }) });
  t.after(s.cleanup);
  return s;
}

const add = (email, extra = {}) => ({ ops: [{ op: "set", path: ["roles", 0, "members"], value: ["ann@example.test", email] }], ...extra });

/** Resolves with the next change the reader tells of for `tenantId`, within seconds. */
const next = (reader, tenantId) =>
  new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`no change of ${tenantId} was told`)), 5000);
    const stop = reader.subscribe((change) => {
      if (change.tenantId !== tenantId) return;
      clearTimeout(late);
      stop();
      resolve(change);
    });
  });

test("two tenants in one process keep their own members, and a running reader sees a change and keeps the last good ones while the database is away", async (t) => {
  const shared = database();
  const acme = await core(t, shared, "acme");
  const home = await core(t, shared, "homebase", { tenantText: crew("hal@example.test") });
  const reader = databaseSettings({ db: (tenantId) => shared.db(tenantId)(), tenants: ["acme", "homebase"], everyMs: 25 });
  t.after(reader.stop);
  await reader.start();
  assert.deepEqual(members(reader.current("acme")), ["ann@example.test"]);
  assert.deepEqual(members(reader.current("homebase")), ["hal@example.test"]);

  const told = next(reader, "acme");
  const result = await acme.settings.change(ADMIN, add("bea@example.test"));
  // Nothing restarts for somebody added: the job writes what the head reads and converges the roles.
  assert.equal(result.restart, "live");
  assert.deepEqual(result.job.steps.map((step) => step.spec), [{ kind: "apply", class: "access" }]);
  assert.equal((await told).revision, result.commit);
  assert.deepEqual(members(reader.current("acme")), ["ann@example.test", "bea@example.test"]);
  assert.deepEqual(members(reader.current("homebase")), ["hal@example.test"]);
  // What the head is given without a folder is the same list.
  const views = Object.fromEntries(shared.data.verasettings.map((doc) => [doc.tenantId, doc.view.access.roles[0].members]));
  assert.deepEqual(views, { acme: ["ann@example.test", "bea@example.test"], homebase: ["hal@example.test"] });
  assert.ok(shared.data.verasettingsrevisions.every((doc) => ["acme", "homebase"].includes(doc.tenantId)));

  shared.at.away = true;
  await reader.refresh();
  assert.deepEqual(members(reader.current("acme")), ["ann@example.test", "bea@example.test"]);
  // A change that cannot be committed is not left in the folder either, and the Settings area still answers from it.
  const before = readFileSync(join(acme.dir, "tenant.yaml"), "utf8");
  await assert.rejects(acme.settings.change(ADMIN, add("cyd@example.test")), /ECONNREFUSED/);
  assert.equal(readFileSync(join(acme.dir, "tenant.yaml"), "utf8"), before);
  assert.equal((await acme.settings.state(ADMIN)).revision, result.commit);
});

test("taking somebody out, moving them, or changing anything else with an addition still recreates the head", async (t) => {
  const s = await core(t, database(), "homebase");
  const removed = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles", 0, "members"], value: [] }] });
  assert.equal(removed.restart, "render");
  const together = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles", 0, "members"], value: ["dee@example.test"] }, { op: "set", path: ["welcome"], value: "Hello" }] });
  assert.equal(together.restart, "render");
  await s.jobs.idle();
});

test("history, patch and undo answer as the git store's do, and an edit by hand is a revision of its own", async (t) => {
  const s = await core(t, database(), "homebase");
  const added = await s.settings.change(ADMIN, add("bea@example.test", { note: "bea joins" }));
  writeFileSync(join(s.dir, "prompts", "voice", "chat.md"), "You are Aria, by hand.\n");
  const { entries } = await s.settings.history(ADMIN);
  assert.equal(entries[0].id, added.commit);
  assert.equal(entries[0].author.email, ADMIN.email);
  assert.equal(entries[0].details, "bea joins");
  assert.deepEqual(entries[0].paths, ["tenant.yaml"]);
  const { patch } = await s.settings.diff(ADMIN, added.commit.slice(0, 10));
  assert.match(patch, /^\+.*bea@example\.test/m);

  const undone = await s.settings.undo(ADMIN, { commit: added.commit });
  assert.equal(undone.restart, "render");
  assert.deepEqual(members(fileSettings(s.dir).current()), ["ann@example.test"]);
  // The edit made by hand in between is kept, attributed to nobody who did not make it.
  assert.equal(readFileSync(join(s.dir, "prompts", "voice", "chat.md"), "utf8"), "You are Aria, by hand.\n");
  const after = (await s.settings.history(ADMIN)).entries;
  assert.equal(after.find((entry) => entry.id === added.commit).undone, true);
  assert.equal(after[1].kind, "snapshot");
  await assert.rejects(s.settings.undo(ADMIN, { commit: added.commit }), { status: 409 });
  await s.jobs.idle();
});

test("of two writers at once on one tenant, one is told the settings changed and keeps what the other saved", async (t) => {
  const shared = database();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let waiting;
  const reached = new Promise((resolve) => (waiting = resolve));
  const slow = fakeExecutor();
  const run = slow.run;
  slow.run = async (step) => {
    if (step.kind === "preflight") {
      waiting();
      await held;
    }
    return run(step);
  };
  const first = await core(t, shared, "homebase");
  const second = await core(t, shared, "homebase", { executor: slow });
  const losing = second.settings.change(ADMIN, add("late@example.test"));
  await reached;
  const won = await first.settings.change(ADMIN, add("early@example.test"));
  release();
  await assert.rejects(losing, { status: 409, code: "conflict" });
  assert.equal((await second.settings.state(ADMIN)).revision, won.commit);
  assert.deepEqual(members(fileSettings(second.dir).current()), ["ann@example.test", "early@example.test"]);
  await first.jobs.idle();
});

test("a folder that was never checked out takes the database's, its own files set aside, and a file moved away comes back", async (t) => {
  const shared = database();
  const s = await core(t, shared, "homebase");
  const old = readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("ann@example.test", "ann@example.test, gone@example.test");

  const other = makeTenantDir();
  t.after(other.cleanup);
  writeFileSync(join(other.dir, "tenant.yaml"), old);
  const checkoutFile = join(other.scratch, "checkout.json");
  const elsewhere = openDatabaseStore({ tenantDir: other.dir, checkoutFile, db: shared.db("homebase") });
  assert.equal(await elsewhere.snapshot(), null);
  assert.doesNotMatch(readFileSync(join(other.dir, "tenant.yaml"), "utf8"), /gone@example/);
  const aside = readdirSync(other.scratch).find((name) => name.startsWith("checkout.json.aside-"));
  assert.equal(readFileSync(join(other.scratch, aside, "tenant.yaml"), "utf8"), old);

  await s.settings.change(ADMIN, add("bea@example.test"));
  rmSync(join(other.dir, "tenant.yaml"));
  writeFileSync(join(other.dir, "prompts", "voice", "chat.md"), "by hand\n");
  await elsewhere.pull();
  assert.match(readFileSync(join(other.dir, "tenant.yaml"), "utf8"), /bea@example/);
  assert.equal(readFileSync(join(other.dir, "prompts", "voice", "chat.md"), "utf8"), "by hand\n");
  await s.jobs.idle();
});

test("a database restored from an older copy leaves the folder as it is until the operator takes the database's", async (t) => {
  const shared = database();
  const s = await core(t, shared, "homebase");
  await s.settings.change(ADMIN, add("bea@example.test"));
  const older = shared.data.verasettingsrevisions.length;
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Hello" }] });
  const newer = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  shared.data.verasettingsrevisions.splice(older);

  await s.store.pull();
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), newer);
  await assert.rejects(s.settings.change(ADMIN, add("cyd@example.test")), { status: 409, message: /older one restored/ });
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), newer);

  rmSync(join(s.scratch, "checkout.json"));
  await s.store.pull();
  assert.doesNotMatch(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), /Hello/);
  assert.match(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), /bea@example\.test/);
  const aside = readdirSync(s.scratch).find((name) => name.startsWith("checkout.json.aside-"));
  assert.equal(readFileSync(join(s.scratch, aside, "tenant.yaml"), "utf8"), newer);
  await s.jobs.idle();
});

test("a change saved while the readers could not be told reaches them at the next look, and later changes follow it", async (t) => {
  const shared = database();
  let fail = false;
  const db = async () => {
    const real = await shared.db("homebase")();
    return {
      collection: (name) => {
        const calls = real.collection(name);
        return name === "verasettings" ? { ...calls, updateOne: (...args) => (fail ? Promise.reject(new Error("the connection dropped")) : calls.updateOne(...args)) } : calls;
      },
    };
  };
  const s = await makeSettings({ tenantText: crew("ann@example.test"), storeFor: (dirs) => openDatabaseStore({ tenantDir: dirs.dir, checkoutFile: join(dirs.scratch, "checkout.json"), db }) });
  t.after(s.cleanup);
  fail = true;
  const saved = await s.settings.change(ADMIN, add("bea@example.test"));
  assert.equal(shared.data.verasettings[0].revision === saved.commit, false);
  fail = false;
  await s.store.pull();
  assert.equal(shared.data.verasettings[0].revision, saved.commit);
  const next = await s.settings.change(ADMIN, add("cyd@example.test"));
  assert.equal(shared.data.verasettings[0].revision, next.commit);
  await s.jobs.idle();
});

test("a file imported is the file a folder filled from the database holds, and one edited on both sides is refused by name", async (t) => {
  const shared = database();
  const s = await core(t, shared, "homebase");
  const imported = readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("ann@example.test", "ann@example.test, eve@example.test") + "# imported\n";
  await s.settings.importText(ADMIN, imported);

  const other = makeTenantDir();
  t.after(other.cleanup);
  rmSync(other.dir, { recursive: true });
  mkdirSync(other.dir);
  const elsewhere = openDatabaseStore({ tenantDir: other.dir, checkoutFile: join(other.scratch, "checkout.json"), db: shared.db("homebase") });
  await elsewhere.pull();
  assert.equal(readFileSync(join(other.dir, "tenant.yaml"), "utf8"), imported);
  assert.equal(await elsewhere.snapshot(), null);
  assert.ok(existsSync(join(other.dir, "prompts", "voice", "chat.md")));

  writeFileSync(join(other.dir, "tenant.yaml"), `${imported}# by hand, elsewhere\n`);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Hello" }] });
  await assert.rejects(elsewhere.snapshot(), /tenant\.yaml was edited by hand/);
  assert.equal(readFileSync(join(other.dir, "tenant.yaml"), "utf8"), `${imported}# by hand, elsewhere\n`);
  await s.jobs.idle();
});
