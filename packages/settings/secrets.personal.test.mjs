// LOR-1147: a personal key is its owner's alone. An administrator is not shown it, cannot read, set or grant it, and a shared key belongs to its roles.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeVaultCredential } from "@assistant/core/vault.mjs";
import { ADMIN, KEEPER, EDITOR, makeSettings } from "./test-support.mjs";

const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-shown`;
const KEY_TEXT = `-----BEGIN FIXTURE KEY-----\n${VALUE}\n-----END FIXTURE KEY-----`;

// ADMIN is the installation's owner here, so the tenant file makes them an administrator; KEEPER and EDITOR are members.
const withSecrets = (text) => `${text.replace("owner: sam@example.com", `owner: ${ADMIN.email}`)}
secrets:
  keeper-own:
    file: secrets/keeper-own.secret
    owner: ${KEEPER.email}
    machines: [laptop]
  admin-own:
    file: secrets/admin-own.secret
    owner: ${ADMIN.email}
    machines: [desktop-2]
  team-deploy:
    file: secrets/team-deploy.secret
    class: shared
    roles: [member]
    type: ssh-key
    owner: ${ADMIN.email}
    machines: [ci-1]
`;

async function setup(t) {
  const s = await makeSettings({ tenantText: withSecrets });
  t.after(() => s.cleanup());
  const seal = (name, value) => writeVaultCredential(join(s.clients, "homebase", "secrets", `${name}.secret`), value, { aad: `homebase/secrets/${name}`, env: s.env });
  seal("keeper-own", VALUE);
  seal("admin-own", `${VALUE}-admin`);
  seal("team-deploy", KEY_TEXT);
  return { s, api: s.settings.secrets, read: (who, name, body) => s.settings.secrets.read(who, name, body) };
}

test("an administrator is not shown a personal key of someone else: not in the list, not in the configuration, not in the history's patch", async (t) => {
  const { s, api } = await setup(t);
  const names = async (who) => (await api.list(who)).secrets.map((row) => row.name);
  assert.deepEqual(await names(ADMIN), ["admin-own", "team-deploy"]);
  assert.deepEqual(await names(KEEPER), ["keeper-own", "team-deploy"]);
  const adminView = (await s.settings.state(ADMIN)).config.secrets;
  assert.deepEqual(Object.keys(adminView), ["admin-own", "team-deploy"]);
  assert.deepEqual(Object.keys((await s.settings.state(KEEPER)).config.secrets), ["keeper-own", "team-deploy"]);
  // A key made later by its owner leaves a history entry only its author reads.
  await api.put(KEEPER, "keeper-later", { value: VALUE, machineId: "laptop" });
  const entry = (await s.settings.history(ADMIN, { limit: 5 })).entries.find((e) => /keeper-later/.test(JSON.stringify(e)) || e.fields?.some?.((f) => /keeper-later/.test(f)));
  assert.ok(entry, "the change is in the history");
  const asAdmin = await s.settings.diff(ADMIN, entry.id);
  assert.equal(asAdmin.redacted, true);
  assert.equal(asAdmin.patch, "");
  assert.ok((await s.settings.diff(KEEPER, entry.id)).patch.includes("keeper-later"), "its author reads it");
  assert.ok(!(await names(ADMIN)).includes("keeper-later"));
});

test("an administrator cannot read, set, grant, re-point or remove a personal key of someone else, and is told only that it is not there", async (t) => {
  const { s, api, read } = await setup(t);
  const refusals = [];
  const keep = (err) => {
    refusals.push({ status: err.status, code: err.code });
    return true;
  };
  await assert.rejects(read(ADMIN, "keeper-own", { machineId: "laptop", owner: ADMIN.email }), keep);
  await assert.rejects(read(ADMIN, "no-such-key", { machineId: "laptop", owner: ADMIN.email }), keep);
  assert.equal(new Set(refusals.map((r) => JSON.stringify(r))).size, 1, "a key of someone else and a name nobody made look the same");
  await assert.rejects(api.put(ADMIN, "keeper-own", { value: "x" }), (err) => err.status === 404);
  await assert.rejects(api.put(ADMIN, "keeper-own", { value: "x", machineId: "laptop" }), (err) => err.status === 404);
  const head = await s.store.head();
  const refuse = (ops) => assert.rejects(s.settings.change(ADMIN, { ops, expectedRevision: head }), (err) => err.status === 403, JSON.stringify(ops));
  await refuse([{ op: "set", path: ["secrets", "keeper-own", "machines"], value: ["laptop", "desktop-2"] }]);
  await refuse([{ op: "unset", path: ["secrets", "keeper-own"] }]);
  await refuse([{ op: "set", path: ["secrets", "made-for-keeper"], value: { file: "secrets/made-for-keeper.secret", owner: KEEPER.email, machines: [] } }]);
  // Their own owner reads it; the audit holds no value.
  assert.equal((await read(KEEPER, "keeper-own", { machineId: "laptop", owner: KEEPER.email })).value, VALUE);
  assert.ok(!JSON.stringify(s.audit.list({ limit: 500 })).includes(VALUE));
});

test("a shared key is held by its roles: listed to them and to administrators, read from a granted machine by the people of its roles only", async (t) => {
  const { api, read } = await setup(t);
  const answer = await read(KEEPER, "team-deploy", { machineId: "ci-1", owner: KEEPER.email });
  assert.deepEqual({ ...answer, lease: undefined }, { name: "team-deploy", kind: "value", type: "ssh-key", path: null, value: KEY_TEXT, lease: undefined });
  await assert.rejects(read(KEEPER, "team-deploy", { machineId: "laptop", owner: KEEPER.email }), (err) => err.status === 404, "a machine it is not granted to");
  await assert.rejects(read(ADMIN, "team-deploy", { machineId: "ci-1", owner: ADMIN.email }), (err) => err.status === 404, "the administrator holds the admin role, which the key does not name");
  const row = (await api.list(ADMIN)).secrets.find((r) => r.name === "team-deploy");
  assert.deepEqual([row.class, row.type, row.roles, row.machines], ["shared", "ssh-key", ["member"], ["ci-1"]]);
  assert.deepEqual((await api.listFor(KEEPER, "ci-1")).secrets.map((r) => [r.name, r.type]), [["team-deploy", "ssh-key"]]);
  assert.deepEqual((await api.listFor(ADMIN, "ci-1")).secrets, []);
  // Anyone of its roles with secrets.write sets its value, from a granted machine; a multi-line value belongs to its type.
  const set = await api.put(KEEPER, "team-deploy", { value: `${KEY_TEXT}\n`, machineId: "ci-1" });
  assert.equal(set.created, false);
  await assert.rejects(api.put(EDITOR, "team-deploy", { value: "x" }), (err) => err.status === 403, "without secrets.write nothing is set");
});

test("a new key is typed: its type decides whether it may have several lines, and a shared one names the roles that hold it", async (t) => {
  const { s, api, read } = await setup(t);
  await api.put(KEEPER, "deploy-key", { value: KEY_TEXT, type: "ssh-key", machineId: "laptop" });
  await api.put(KEEPER, "db-url", { value: "postgres://u:p@db.example.test/app", type: "dsn", machineId: "laptop" });
  await assert.rejects(api.put(KEEPER, "db-two-lines", { value: "a\nb", type: "dsn" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "bad-type", { value: "a", type: "github-app" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "clash", { value: "a", kind: "env", type: "ssh-key" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "no-roles", { value: "a", roles: [] }), (err) => err.status === 422);
  await api.put(KEEPER, "team-token", { value: "tt", roles: ["member"], machineId: "laptop" });
  const rows = Object.fromEntries((await api.list(KEEPER)).secrets.map((r) => [r.name, r]));
  assert.deepEqual([rows["deploy-key"].type, rows["deploy-key"].class, rows["db-url"].type, rows["team-token"].class, rows["team-token"].roles], ["ssh-key", "personal", "dsn", "shared", ["member"]]);
  assert.equal((await read(KEEPER, "deploy-key", { machineId: "laptop", owner: KEEPER.email })).value, KEY_TEXT);
  assert.equal(s.audit.verify().ok, true);
});
