// LOR-1150: the access record says who held which key, for longer than the ledger keeps a lease, narrowed by key and by person, and never holds a value.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "@assistant/core/broker-client.mjs";
import { summarize } from "@assistant/core/secret-access.mjs";
import { KEEPER, MEMBER, OWNER, RUN, VALUE, makeBroker } from "./broker.fixture.mjs";
import { KEEP_ENDED_MS } from "./ledger.mjs";

test("the access record says who held which key, outlives the ledger, narrows by key and by person, and holds no value", async (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  const { lease } = await f.broker.issue(RUN(), { secret: "deploy-token" });
  await f.broker.use(RUN(), lease.id);
  await f.broker.use(RUN(), lease.id);
  await f.broker.release(RUN(), lease.id);
  f.tick(1000);
  const keeper = await f.broker.issue({ kind: "machine", machine: "laptop", person: KEEPER }, { secret: "keeper-own", reveal: true });
  await assert.rejects(f.broker.issue(RUN({ person: MEMBER }), { secret: "deploy-token" }), (err) => err instanceof BrokerError && err.status === 404);
  f.tick(1000);
  const run2 = await f.broker.issue(RUN({ runId: "run_9" }), { secret: "deploy-token" });
  await f.broker.revoke({ id: run2.lease.id }, { label: "settings", email: OWNER });

  const all = await f.broker.access();
  const mine = all.rows.find((row) => row.id === lease.id);
  assert.deepEqual({ secret: mine.secret, uses: mine.uses, state: mine.state, run: mine.holder.run }, { secret: "deploy-token", uses: 2, state: "released", run: "LOR-1149" });
  assert.equal(all.rows.find((row) => row.id === run2.lease.id).endedBy, "settings");
  assert.equal(all.rows.find((row) => row.id === keeper.lease.id).holder.machine, "laptop");
  assert.ok(all.rows.some((row) => row.refused && row.holder.person === MEMBER && row.secret === "deploy-token"), "a refused ask is a row too");
  assert.deepEqual((await f.broker.access({ secret: "keeper-own" })).rows.map((row) => row.holder.person), [KEEPER]);
  assert.deepEqual(summarize((await f.broker.access({ person: OWNER })).rows).people.map((p) => p.person), [OWNER]);
  const deploy = summarize(all.rows).secrets.find((s) => s.secret === "deploy-token");
  assert.equal(deploy.leases, 2);
  assert.equal(deploy.uses, 2);
  assert.deepEqual(deploy.people, [MEMBER, OWNER].sort());
  assert.equal((await f.broker.access({ limit: 1 })).rows.length, 1);
  await assert.rejects(f.broker.access({ since: "not a time" }), (err) => err.status === 400);
  // A day later the ledger forgets the lease; the chain does not.
  f.tick(KEEP_ENDED_MS + 1000);
  await f.broker.issue(RUN({ runId: "run_10" }), { secret: "deploy-token" });
  assert.equal((await f.broker.list({ run: "LOR-1149", runId: "run_1" })).leases.length, 0);
  assert.equal((await f.broker.access()).rows.some((row) => row.id === lease.id), true);
  assert.equal(JSON.stringify(await f.broker.access()).includes(VALUE), false);
});
