import { test } from "node:test";
import assert from "node:assert/strict";
import { createStuckGates } from "./stuck-gates.mjs";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test("a gate failing for less than the threshold is not reported, one failing longer is", () => {
  const c = clock();
  const gates = createStuckGates({ afterMs: 60_000, now: c.now });
  gates.failed("gate_a", "no device took the push");
  c.advance(59_000);
  assert.deepEqual(gates.report(), []);
  c.advance(1_000);
  assert.deepEqual(gates.report().map((g) => [g.gate, g.error]), [["gate_a", "no device took the push"]]);
});

test("failing repeatedly with the same reason keeps its start and asks for no new log line", () => {
  const c = clock();
  const gates = createStuckGates({ afterMs: 60_000, now: c.now });
  assert.equal(gates.failed("gate_a", "boom"), true);
  c.advance(30_000);
  assert.equal(gates.failed("gate_a", "boom"), false);
  c.advance(30_000);
  assert.equal(gates.report().length, 1, "the clock runs from the first failure, not the latest");
  assert.equal(gates.failed("gate_a", "other reason"), true);
  assert.equal(gates.report().length, 1, "a new reason does not restart the clock");
});

test("a gate that posts, or is no longer pending, stops being reported", () => {
  const c = clock();
  const gates = createStuckGates({ afterMs: 0, now: c.now });
  gates.failed("posted", "x");
  gates.failed("resolved", "x");
  gates.failed("still", "x");
  gates.cleared("posted");
  gates.prune(new Set(["still"]));
  assert.deepEqual(gates.report().map((g) => g.gate), ["still"]);
});
