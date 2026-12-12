// LOR-1170: a key that says `inject` is lent to a run's egress proxy and to nobody else of the run: the proxy leases it for one of the hosts the key names, its leases are its own, and the run is told
// where the proxy adds it and is refused the value.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "@assistant/core/broker-client.mjs";
import { OWNER, RUN, VALUE, makeBroker } from "./broker.fixture.mjs";

const fixture = (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  f.seal("linear-api", `${VALUE}-linear`);
  f.edit((text) => `${text}
  linear-api:
    file: secrets/linear-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.linear.test", "alt.linear.test:8443"], header: X-Api-Key }
    grants:
      - { surface: machine:devbox-2 }
      - { person: ${OWNER}, surface: run }
`);
  return f;
};
const egress = (over = {}) => RUN({ via: "egress", ...over });
const refused = (status, code) => (err) => err instanceof BrokerError && err.status === status && (code === undefined || err.code === code);
const rows = (f) => f.auditText().trim().split("\n").map((line) => JSON.parse(line));

test("the egress proxy leases the key for a host the key names, and reads it; the run's own lease on it is refused and says where the proxy adds it", async (t) => {
  const f = fixture(t);
  const { lease } = await f.broker.issue(egress(), { secret: "linear-api", scope: "host:api.linear.test" });
  assert.equal(lease.holder.via, "egress");
  assert.equal(lease.scope, "host:api.linear.test");
  assert.equal((await f.broker.use(egress(), lease.id)).value, `${VALUE}-linear`);
  // The run, asking for itself: a refusal that tells it what it needs to know and nothing it does not.
  await assert.rejects(f.broker.issue(RUN(), { secret: "linear-api" }), (err) => refused(403, "egress_only")(err) && /api\.linear\.test, alt\.linear\.test:8443/.test(err.message) && !err.message.includes(VALUE));
  // And it cannot use or give back the proxy's lease: another principal.
  await assert.rejects(f.broker.use(RUN(), lease.id), refused(404, "not_found"));
  await assert.rejects(f.broker.release(RUN(), lease.id), refused(404, "not_found"));
});

test("the proxy's lease is for one host of the key and no other, and with a host it must name one; a key that is not injected is not the proxy's", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.issue(egress(), { secret: "linear-api", scope: "host:elsewhere.test" }), refused(403, "egress_only"));
  await assert.rejects(f.broker.issue(egress(), { secret: "linear-api" }), refused(403, "egress_only"));
  await assert.rejects(f.broker.issue(egress(), { secret: "linear-api", scope: "repo:acme/widgets" }), refused(403, "egress_only"));
  await f.broker.issue(egress(), { secret: "linear-api", scope: "host:alt.linear.test" });
  await assert.rejects(f.broker.issue(egress(), { secret: "deploy-token", scope: "host:api.linear.test" }), refused(404, "not_found"), "a plain key is the run's to lease, not the proxy's");
  assert.ok((await f.broker.issue(RUN(), { secret: "deploy-token" })).lease, "and it still is");
});

test("the run is listed an injected key with where the proxy adds it, and the proxy is listed only injected keys", async (t) => {
  const f = fixture(t);
  const forRun = (await f.broker.grants(RUN())).secrets.find((secret) => secret.name === "linear-api");
  assert.deepEqual(forRun.inject, { hosts: ["api.linear.test", "alt.linear.test:8443"], header: "X-Api-Key", prefix: "" });
  const forProxy = (await f.broker.grants(egress())).secrets;
  assert.deepEqual(forProxy.map((secret) => secret.name), ["linear-api"]);
  // A machine reads it as it always did: the key is injected into a run's requests, not withdrawn from the person's machines.
  const read = await f.broker.issue({ kind: "machine", machine: "devbox-2", person: OWNER }, { secret: "linear-api", reveal: true });
  assert.equal(read.value, `${VALUE}-linear`);
});

test("each use is a row of the audit with the host it was for and who held it, and no row holds a value; a grant taken away ends the proxy's lease at its next use", async (t) => {
  const f = fixture(t);
  const { lease } = await f.broker.issue(egress(), { secret: "linear-api", scope: "host:api.linear.test" });
  await f.broker.use(egress(), lease.id);
  const use = rows(f).find((row) => row.action === "lease.use");
  assert.deepEqual([use.target, use.detail.scope, use.detail.via, use.detail.lease], ["linear-api", "host:api.linear.test", "egress", lease.id]);
  assert.ok(!f.auditText().includes(VALUE));
  f.edit((text) => text.replace(/\n {2}linear-api:\n(?: {4}.*\n)+/, "\n"));
  await assert.rejects(f.broker.use(egress(), lease.id), refused(404, "not_found"));
  assert.equal((await f.broker.list({ run: "LOR-1149" })).leases[0].state, "revoked");
});

test("the run ending takes the proxy's leases with it", async (t) => {
  const f = fixture(t);
  await f.broker.issue(egress(), { secret: "linear-api", scope: "host:api.linear.test" });
  assert.deepEqual(await f.broker.revoke({ run: "LOR-1149" }, { label: "run ended" }), { revoked: 1 });
});

test("only egress is a way a run is asked on behalf of: any other word is refused", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.issue(RUN({ via: "run" }), { secret: "deploy-token" }), refused(400, "invalid"));
});
