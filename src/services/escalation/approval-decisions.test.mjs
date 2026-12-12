// LOR-515: a phone answer resolves its gate once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideGate, authorizeDecision } from "./approval-decisions.mjs";

function harness() {
  const calls = [];
  return {
    calls,
    record: { runId: "r1", decisionId: "d1" },
    claims: new Set(),
    save: () => calls.push("save"),
    resolve: async () => calls.push("resolve"),
  };
}

test("an answer resolves the gate and the record is marked answered", async () => {
  const h = harness();
  const out = await decideGate({ gateId: "g1", ...h });
  assert.equal(out, "resolved");
  assert.deepEqual(h.calls, ["resolve", "save"]);
  assert.ok(h.record.resolvedAt);
});

test("a second answer on the same gate does nothing", async () => {
  const h = harness();
  await decideGate({ gateId: "g1", ...h });
  h.calls.length = 0;
  assert.equal(await decideGate({ gateId: "g1", ...h }), "already-answered");
  assert.deepEqual(h.calls, []);
});

test("two answers racing in the same tick: exactly one resolves", async () => {
  const h = harness();
  let resolves = 0;
  const resolve = async () => {
    resolves += 1;
    await new Promise((r) => setTimeout(r, 10));
  };
  const results = await Promise.all([decideGate({ gateId: "g1", ...h, resolve }), decideGate({ gateId: "g1", ...h, resolve })]);
  assert.deepEqual(results.sort(), ["already-answered", "resolved"]);
  assert.equal(resolves, 1);
});

test("a resolve that fails releases the claim so he can answer again", async () => {
  const h = harness();
  const boom = async () => {
    throw new Error("orca down");
  };
  await assert.rejects(() => decideGate({ gateId: "g1", ...h, resolve: boom }), /orca down/);
  assert.equal(h.record.resolvedAt, undefined);
  assert.equal(await decideGate({ gateId: "g1", ...h }), "resolved");
});

test("an answer that lost the race to another process is 'already-answered', recorded, and the claim is released", async () => {
  const h = harness();
  const lost = async () => { throw Object.assign(new Error("gate g1 is already resolved"), { code: "ALREADY_RESOLVED" }); };
  assert.equal(await decideGate({ gateId: "g1", ...h, resolve: lost }), "already-answered");
  assert.ok(h.record.resolvedAt, "the gate is marked answered so it is not offered again");
  assert.equal(h.claims.size, 0);
  assert.equal(await decideGate({ gateId: "g1", ...h }), "already-answered");
});

test("authorizeDecision is pure: an already-resolved record is answered", () => {
  assert.equal(authorizeDecision({ record: { resolvedAt: "x" }, claimed: false }).reason, "already-answered");
  assert.equal(authorizeDecision({ record: {}, claimed: true }).reason, "already-answered");
  assert.equal(authorizeDecision({ record: {}, claimed: false }).ok, true);
});
