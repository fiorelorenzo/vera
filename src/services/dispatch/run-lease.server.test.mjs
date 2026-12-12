// LOR-1149 at the door of the real service: a run's own key opens `GET /worker/<id>/secrets` and `POST /worker/<id>/leases...` on a running `server.mjs`, loopback and the run channel's socket, with
// the real secrets broker behind it (the engine and its HTTP server, in this process) and the real run key. A run receives a lease, uses it, and loses it when it ends or is revoked.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { USERS } from "./multi-user.fixture.mjs";
import { DEPLOY, VALUE } from "../secrets-broker/broker.fixture.mjs";
import { OWNER, startLeaseStack } from "./lease-stack.fixture.mjs";

let stack;
let server;
let client;
let broker;
let writeRun;
let keyOf;

before(async () => {
  stack = await startLeaseStack();
  ({ server, client, broker, writeRun, keyOf } = stack);
});

after(async () => {
  await stack.stop();
});

/** A request to the run channel's socket, as an agent's container makes it through its forwarder. */
const viaSocket = (path, { method = "GET", key, body } = {}) => new Promise((resolve, reject) => {
  const req = httpRequest({ socketPath: server.socket, path, method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) } }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["cache-control"], text: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(body ? JSON.stringify(body) : undefined);
});
const onLoopback = async (path, { method = "GET", key, body } = {}) => {
  const res = await fetch(`${server.base}${path}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, cache: res.headers.get("cache-control"), text: await res.text() };
};
const until = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("the condition did not come true");
};

test("a run receives a lease through its own channel, uses it, and the value is in the answer to the use alone, on the loopback and on the socket", async () => {
  writeRun("LOR-1149");
  for (const [where, via] of [["loopback", onLoopback], ["socket", viaSocket]]) {
    const granted = await via("/worker/LOR-1149/secrets", { key: keyOf("LOR-1149") });
    assert.equal(granted.status, 200, where);
    assert.deepEqual(JSON.parse(granted.text).secrets.map((s) => s.name), ["ask-key", "aws-keys", "deploy-token", "registry-login", "run-only"], where);
    const issued = await via("/worker/LOR-1149/leases", { method: "POST", key: keyOf("LOR-1149"), body: { secret: "deploy-token", ttlSec: 120 } });
    assert.equal(issued.status, 201, where);
    assert.equal(issued.text.includes(DEPLOY), false, "the lease carries no value");
    const { lease } = JSON.parse(issued.text);
    assert.equal(lease.holder.run, "LOR-1149");
    const used = await via(`/worker/LOR-1149/leases/${lease.id}/value`, { method: "POST", key: keyOf("LOR-1149") });
    assert.equal(used.status, 200, where);
    assert.equal(used.cache, "no-store");
    assert.equal(JSON.parse(used.text).value, DEPLOY);
    const back = await via(`/worker/LOR-1149/leases/${lease.id}/release`, { method: "POST", key: keyOf("LOR-1149") });
    assert.equal(back.status, 200);
    assert.equal((await via(`/worker/LOR-1149/leases/${lease.id}/value`, { method: "POST", key: keyOf("LOR-1149") })).status, 409, "released: it is not read again");
  }
  assert.equal((await viaSocket("/mcp", { method: "POST" })).status, 404, "the socket still serves a run's channel and nothing else");
  assert.ok(!broker.auditText().includes(VALUE));
});

test("a wrong key, another run's key, the dispatch bearer and a missing key are all the same 401, and nothing reaches the broker", async () => {
  writeRun("LOR-2000");
  writeRun("LOR-2001", { userId: USERS.alice.uid, userEmail: USERS.alice.email });
  const before = (await client.list()).leases.length;
  for (const [what, key] of [["wrong", "wrong"], ["none", undefined], ["bearer", server.bearer], ["another run", keyOf("LOR-2001")]]) {
    for (const via of [onLoopback, viaSocket]) {
      const answer = await via("/worker/LOR-2000/leases", { method: "POST", key, body: { secret: "deploy-token" } });
      assert.equal(answer.status, 401, what);
    }
  }
  assert.equal((await client.list()).leases.length, before);
  assert.equal((await onLoopback("/worker/LOR-2000/leases", { method: "GET", key: keyOf("LOR-2000") })).status, 405);
});

test("a run that is not live gets no lease and cannot read one it holds; a lease it holds when it ends is ended with it", async () => {
  writeRun("LOR-3000");
  const issued = await viaSocket("/worker/LOR-3000/leases", { method: "POST", key: keyOf("LOR-3000"), body: { secret: "deploy-token" } });
  const { lease } = JSON.parse(issued.text);
  // The run ends without anyone telling the broker: the channel refuses it, whatever the broker still says.
  const key = keyOf("LOR-3000");
  writeRun("LOR-3000", { state: "done" });
  assert.equal((await viaSocket(`/worker/LOR-3000/leases/${lease.id}/value`, { method: "POST", key })).status, 410);
  assert.equal((await viaSocket("/worker/LOR-3000/leases", { method: "POST", key, body: { secret: "deploy-token" } })).status, 410);
  assert.equal((await client.list({ run: "LOR-3000" })).leases[0].state, "active", "the broker alone would still have honoured it until its clock");
  // Dispatch ends the run: the broker ends every lease the run holds.
  writeRun("LOR-3001");
  const second = JSON.parse((await viaSocket("/worker/LOR-3001/leases", { method: "POST", key: keyOf("LOR-3001"), body: { secret: "deploy-token" } })).text).lease;
  const dispatch = await import("./dispatch.mjs");
  dispatch.finishRun("LOR-3001", { state: "done" });
  await until(async () => (await client.list({ run: "LOR-3001" })).leases[0].state === "revoked");
  await assert.rejects(client.use({ kind: "run", run: "LOR-3001", runId: "run_LOR-3001", person: OWNER.email }, second.id), (err) => err.code === "lease_ended");
});

test("a lease a run holds can be revoked from outside, and the run is told on its next use", async () => {
  const key = keyOf("LOR-1149");
  const { lease } = JSON.parse((await viaSocket("/worker/LOR-1149/leases", { method: "POST", key, body: { secret: "run-only" } })).text);
  assert.equal(JSON.parse((await viaSocket(`/worker/LOR-1149/leases/${lease.id}/value`, { method: "POST", key })).text).value, `${VALUE}-run-only`);
  assert.deepEqual(await client.revoke({ id: lease.id }, { label: "an operator" }), { revoked: 1 });
  const gone = await viaSocket(`/worker/LOR-1149/leases/${lease.id}/value`, { method: "POST", key });
  assert.equal(gone.status, 409);
  assert.equal(JSON.parse(gone.text).code, "lease_ended");
  // A key granted to another assignment is not this run's, and the answer does not say it exists.
  writeRun("LOR-4001");
  const other = await viaSocket("/worker/LOR-4001/leases", { method: "POST", key: keyOf("LOR-4001"), body: { secret: "run-only" } });
  assert.equal(other.status, 404);
});

test("a broker that does not answer is a 502 for the run, never a value from anywhere else", async () => {
  writeRun("LOR-5000");
  // The service holds the address it started with: stop the broker instead.
  await new Promise((resolve) => stack.brokerServer.close(resolve));
  const answer = await viaSocket("/worker/LOR-5000/leases", { method: "POST", key: keyOf("LOR-5000"), body: { secret: "deploy-token" } });
  assert.equal(answer.status, 502);
  assert.equal(answer.text.includes(DEPLOY), false);
});
