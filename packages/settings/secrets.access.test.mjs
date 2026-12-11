// LOR-1150, LOR-1151: the Access views and the standing approvals as Settings answers them. A person sees their own rows and approvals; whoever reads settings also sees those on keys they
// may see, so a personal key of someone else is not there for an administrator; and no answer holds a value.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeVaultCredential } from "@assistant/core/vault.mjs";
import { ADMIN, ALICE, EDITOR, KEEPER, makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";

const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-shown`;
const HOST = "host:prod.example.com";

// ADMIN is the installation's owner, so an administrator; KEEPER and EDITOR are members who read settings; ALICE is a member who does not.
const withSecrets = (text) => `${text.replace("owner: sam@example.com", `owner: ${ADMIN.email}`)}
secrets:
  admin-own:
    file: secrets/admin-own.secret
    owner: ${ADMIN.email}
    grants:
      - { person: ${ADMIN.email}, surface: run }
  keeper-own:
    file: secrets/keeper-own.secret
    owner: ${KEEPER.email}
    grants:
      - { person: ${KEEPER.email}, surface: run, mode: ask }
  team-deploy:
    file: secrets/team-deploy.secret
    class: shared
    roles: [member, admin]
    type: ssh-key
    owner: ${ADMIN.email}
    grants:
      - { surface: run, mode: ask }
`;

const run = (person, over = {}) => ({ kind: "run", run: "LOR-1150", runId: `run-${person.split("@")[0]}`, person, ...over });

async function setup(t) {
  const s = await makeSettings({ tenantText: withSecrets });
  t.after(() => s.cleanup());
  for (const name of ["admin-own", "keeper-own", "team-deploy"]) writeVaultCredential(join(s.clients, "homebase", "secrets", `${name}.secret`), `${VALUE}-${name}`, { aad: `homebase/secrets/${name}`, env: s.env });
  const lend = async (person, secret, scope) => {
    if (secret !== "admin-own") await s.broker.approve({ person, caller: run(person), secret, kind: "once", scope });
    const { lease } = await s.broker.issue(run(person), { secret, scope });
    await s.broker.use(run(person), lease.id);
    await s.broker.release(run(person), lease.id);
    return lease;
  };
  await lend(ADMIN.email, "admin-own");
  await lend(KEEPER.email, "keeper-own");
  await lend(KEEPER.email, "team-deploy");
  await lend(ADMIN.email, "team-deploy");
  return { s, api: s.settings.secrets };
}

test("whoever reads settings sees who held every key they may see, a personal key of someone else is not there for an administrator, and nobody sees a value", async (t) => {
  const { api } = await setup(t);
  const admin = await api.access(ADMIN);
  assert.deepEqual([...new Set(admin.rows.map((row) => row.secret))].sort(), ["admin-own", "team-deploy"]);
  assert.deepEqual(admin.summary.secrets.find((s) => s.secret === "team-deploy").people, [ADMIN.email, KEEPER.email].sort());
  assert.deepEqual(admin.summary.people.map((p) => p.person).sort(), [ADMIN.email, KEEPER.email].sort());
  // The administrator asks for that person by name: the shared key shows, their personal key does not.
  assert.deepEqual((await api.access(ADMIN, { person: KEEPER.email })).rows.map((row) => row.secret), ["team-deploy"]);
  assert.deepEqual((await api.access(ADMIN, { secret: "keeper-own" })).rows, []);
  // The keeper sees their own personal key and the shared one, and not the administrator's.
  assert.deepEqual([...new Set((await api.access(KEEPER)).rows.map((row) => row.secret))].sort(), ["keeper-own", "team-deploy"]);
  // A member who reads settings sees the shared key's rows of everyone, and not another's personal key.
  assert.deepEqual([...new Set((await api.access(EDITOR)).rows.map((row) => row.secret))], ["team-deploy"]);
  // What each key is, for the ones the viewer may see: an administrator is told nothing of a personal key of someone else, not even its type.
  assert.deepEqual(admin.keys, { "admin-own": { type: "token", class: "personal", asks: false }, "team-deploy": { type: "ssh-key", class: "shared", asks: true } });
  assert.deepEqual(Object.keys((await api.access(KEEPER)).keys).sort(), ["keeper-own", "team-deploy"]);
  assert.equal(JSON.stringify([admin, await api.access(KEEPER)]).includes(VALUE), false);
});

test("someone who does not read settings sees their own rows and is refused another person's", async (t) => {
  const { s, api } = await setup(t);
  assert.deepEqual((await api.access(ALICE)).rows, []);
  await assert.rejects(api.access(ALICE, { person: KEEPER.email }), (err) => err.status === 403);
  await assert.rejects(api.access(ALICE, { secret: "bad name" }), (err) => err.status === 400);
});

test("standing approvals are listed to their giver and to whoever reads settings for keys they may see, and withdrawn by their giver or by whoever holds secrets.write for such a key", async (t) => {
  const { s, api } = await setup(t);
  const mine = (await s.broker.approve({ person: ADMIN.email, secret: "team-deploy", kind: "standing", scope: HOST })).approval;
  const keepers = (await s.broker.approve({ person: KEEPER.email, secret: "keeper-own", kind: "standing", scope: "repo:acme/site" })).approval;
  assert.deepEqual((await api.approvals(ADMIN, { state: "active" })).approvals.map((a) => a.id), [mine.id], "the administrator does not see a personal key's approval of someone else");
  assert.deepEqual((await api.approvals(KEEPER, { state: "active" })).approvals.map((a) => a.id).sort(), [mine.id, keepers.id].sort());
  assert.deepEqual((await api.approvals(ALICE, { state: "active" })).approvals, []);
  // The administrator cannot withdraw it, and is told only that it is not there; EDITOR reads but does not hold secrets.write.
  await assert.rejects(api.withdrawApproval(ADMIN, keepers.id), (err) => err.status === 404);
  await assert.rejects(api.withdrawApproval(EDITOR, mine.id), (err) => err.status === 404);
  // The next lease asks again once the approval that served it is withdrawn.
  const lease = (await s.broker.issue(run(ADMIN.email, { runId: "run-x" }), { secret: "team-deploy", scope: HOST })).lease;
  assert.equal(lease.approval.id, mine.id);
  assert.equal((await api.withdrawApproval(KEEPER, mine.id)).approval.state, "withdrawn");
  await assert.rejects(s.broker.issue(run(ADMIN.email, { runId: "run-x" }), { secret: "team-deploy", scope: HOST }), (err) => err.code === "approval_required");
  assert.equal((await api.withdrawApproval(KEEPER, keepers.id)).approval.state, "withdrawn");
  assert.deepEqual((await api.approvals(KEEPER, { state: "active" })).approvals, []);
  assert.ok(s.audit.list({ limit: 20 }).some((e) => e.action === "approval.withdraw" && e.outcome === "ok"), "a withdrawal is in Settings' own trail");
});

test("over HTTP the Access view, the lease approvals and a person's own approval settings are three different routes, each answered for the person who signed it", async (t) => {
  const { s } = await setup(t);
  const people = { admin: ADMIN, keeper: KEEPER };
  const server = createServer({
    settings: s.settings,
    approvals: { read: async (caller) => ({ own: "approval settings", of: caller.email }) },
    bearer: () => "k".repeat(40),
    identify: (headers) => (people[headers["x-assistant-identity"]] ? { ok: true, caller: people[headers["x-assistant-identity"]] } : { ok: false, status: 401, reason: "nobody" }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const call = async (path, { method = "GET", as = "admin" } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { authorization: `Bearer ${"k".repeat(40)}`, "x-assistant-identity": as } });
    return { status: res.status, json: await res.json(), cache: res.headers.get("cache-control") };
  };
  const access = await call("/v1/access?secret=team-deploy");
  assert.deepEqual([access.status, access.cache, [...new Set(access.json.rows.map((row) => row.secret))]], [200, "no-store", ["team-deploy"]]);
  assert.deepEqual((await call("/v1/lease-approvals?state=active")).json, { approvals: [] });
  assert.deepEqual((await call("/v1/approvals", { as: "keeper" })).json, { own: "approval settings", of: KEEPER.email });
  assert.equal((await call(`/v1/lease-approvals/ap_${"0".repeat(24)}/withdraw`, { method: "POST", as: "keeper" })).status, 404);
});
