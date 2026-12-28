// A paired machine's reads are leases from the secrets broker. Through the Settings service's own routes: a lease with its value, the lease given back, the Settings area's view of
// the leases and the revoke, and that a lease on a personal key of someone else is not there for an administrator.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeVaultCredential } from "../../secrets/vault.mjs";
import { ADMIN, KEEPER, makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";

const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-shown`;
const KEY = "k".repeat(40);
const IDENTITIES = { admin: ADMIN, keeper: KEEPER };

const withSecrets = (text) => `${text.replace("owner: sam@example.com", `owner: ${ADMIN.email}`)}
secrets:
  keeper-own:
    file: secrets/keeper-own.secret
    owner: ${KEEPER.email}
    grants:
      - { surface: machine:laptop }
  admin-own:
    file: secrets/admin-own.secret
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
`;

async function setup(t) {
  const s = await makeSettings({ tenantText: withSecrets });
  const seal = (name, value) => writeVaultCredential(join(s.clients, "homebase", "secrets", `${name}.secret`), value, { aad: `homebase/secrets/${name}`, tenant: s.tenant(), env: s.env });
  seal("keeper-own", `${VALUE}-keeper`);
  seal("admin-own", `${VALUE}-admin`);
  const server = createServer({ settings: s.settings, bearer: () => KEY, identify: (headers) => (IDENTITIES[headers["x-vera-identity"]] ? { ok: true, caller: IDENTITIES[headers["x-vera-identity"]] } : { ok: false, status: 401, reason: "nobody" }) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, as = "admin" } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, "x-vera-identity": as, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text, cache: res.headers.get("cache-control") };
  };
  return { s, call };
}

test("a machine takes a lease on its key through the service, gives it back, and the broker ends it", async (t) => {
  const { s, call } = await setup(t);
  const body = { machineId: "desktop-2", owner: ADMIN.email };
  const got = await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { ...body, ttlSec: 30 } });
  assert.equal(got.status, 200);
  assert.equal(got.cache, "no-store");
  assert.equal(got.json.value, `${VALUE}-admin`);
  const { lease } = got.json;
  assert.match(lease.id, /^ls_[0-9a-f]{24}$/);
  assert.ok(Date.parse(lease.expiresAt) - Date.now() <= 30_000);
  assert.deepEqual((await s.broker.list({ state: "active" })).leases.map((l) => [l.id, l.holder.kind, l.holder.machine]), [[lease.id, "machine", "desktop-2"]]);
  // Another machine of the same person cannot give it back or read it.
  assert.equal((await call(`/v1/machine/leases/${lease.id}/release`, { method: "POST", body: { machineId: "laptop", owner: ADMIN.email } })).status, 404);
  const released = await call(`/v1/machine/leases/${lease.id}/release`, { method: "POST", body });
  assert.deepEqual(released.json, { released: true, lease: { id: lease.id, state: "released" } });
  assert.equal((await s.broker.list({ state: "active" })).leases.length, 0);
  // The route older clients call is the same lease, under the default time.
  const old = await call("/v1/secrets/admin-own/read", { method: "POST", body });
  assert.equal(old.json.value, `${VALUE}-admin`);
  assert.ok(old.json.lease.id);
  // The audit has both sides, without the value.
  assert.ok(s.audit.list({ limit: 50 }).some((e) => e.action === "secret.release" && e.outcome === "ok"));
  assert.ok(!JSON.stringify(s.audit.list({ limit: 500 })).includes(VALUE));
});

test("the Settings area lists the leases and ends one; a lease on another person's personal key is not there for an administrator", async (t) => {
  const { s, call } = await setup(t);
  const mine = (await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { machineId: "desktop-2", owner: ADMIN.email } })).json.lease;
  const theirs = (await call("/v1/machine/secrets/keeper-own/lease", { method: "POST", as: "keeper", body: { machineId: "laptop", owner: KEEPER.email } })).json.lease;
  const adminView = await call("/v1/leases?state=active");
  assert.deepEqual(adminView.json.leases.map((l) => l.id), [mine.id]);
  assert.ok(!adminView.text.includes(VALUE), "never a value");
  assert.deepEqual((await call("/v1/leases", { as: "keeper" })).json.leases.map((l) => l.id), [theirs.id]);
  // The administrator cannot end it, nor learn it exists; its owner can.
  assert.equal((await call(`/v1/leases/${theirs.id}/revoke`, { method: "POST" })).status, 404);
  assert.equal((await s.broker.list({ state: "active" })).leases.length, 2);
  assert.deepEqual((await call(`/v1/leases/${theirs.id}/revoke`, { method: "POST", as: "keeper" })).json, { revoked: 1 });
  assert.deepEqual((await call(`/v1/leases/${mine.id}/revoke`, { method: "POST" })).json, { revoked: 1 });
  assert.equal((await s.broker.list({ state: "active" })).leases.length, 0);
  // A machine whose lease was ended reads again by asking again.
  assert.equal((await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { machineId: "desktop-2", owner: ADMIN.email } })).status, 200);
});

test("a machine's request is checked before the broker is asked: the person it names, its machine id and its time", async (t) => {
  const { s, call } = await setup(t);
  const asked = [];
  const real = s.broker.issue;
  s.broker.issue = async (...args) => {
    asked.push(args);
    return real.apply(s.broker, args);
  };
  assert.equal((await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { machineId: "desktop-2", owner: KEEPER.email } })).status, 403, "the person is the one the request is signed for");
  assert.equal((await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { machineId: "Bad Id", owner: ADMIN.email } })).status, 400);
  assert.equal((await call("/v1/machine/secrets/admin-own/lease", { method: "POST", body: { machineId: "desktop-2", owner: ADMIN.email, ttlSec: "soon" } })).status, 400);
  assert.equal(asked.length, 0);
});

test("through the real broker door: Settings asks the broker over HTTP with the service key, and without it the broker gives nothing", async (t) => {
  const BROKER_KEY = `broker-key-${"d".repeat(40)}`;
  let door;
  const s = await makeSettings({
    tenantText: withSecrets,
    brokerFor: async (engine) => {
      door = createBrokerServer({ broker: engine, key: () => BROKER_KEY });
      await new Promise((resolve) => door.listen(0, "127.0.0.1", resolve));
      return createBrokerClient({ url: `http://127.0.0.1:${door.address().port}`, key: () => BROKER_KEY });
    },
  });
  t.after(() => {
    door.close();
    s.cleanup();
  });
  writeVaultCredential(join(s.clients, "homebase", "secrets", "admin-own.secret"), `${VALUE}-admin`, { aad: "homebase/secrets/admin-own", tenant: s.tenant(), env: s.env });
  const answer = await s.settings.secrets.lease(ADMIN, "admin-own", { machineId: "desktop-2", owner: ADMIN.email });
  assert.equal(answer.value, `${VALUE}-admin`);
  assert.deepEqual((await s.settings.secrets.listFor(ADMIN, "desktop-2")).secrets.map((r) => r.name), ["admin-own"]);
  await s.settings.secrets.release(ADMIN, answer.lease.id, { machineId: "desktop-2", owner: ADMIN.email });
  assert.equal((await s.broker.list({ state: "active" })).leases.length, 0);
  // A broker that answers 401 (the key is not Settings') is no value, and not another way to one.
  const wrong = createBrokerClient({ url: `http://127.0.0.1:${door.address().port}`, key: () => "not-the-key".repeat(4) });
  await assert.rejects(wrong.issue({ kind: "machine", machine: "desktop-2", person: ADMIN.email }, { secret: "admin-own", reveal: true }), (err) => err.status === 401);
  // The door is shut: the machine is told to try again, and the audit says why.
  await new Promise((resolve) => door.close(resolve));
  await assert.rejects(s.settings.secrets.lease(ADMIN, "admin-own", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 503 && err.code === "unavailable");
  assert.ok(s.audit.list({ limit: 5 }).some((e) => e.action === "secret.read" && e.outcome === "failed" && e.detail.reason === "the broker does not answer"));
});
