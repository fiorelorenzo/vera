import { test } from "node:test";
import assert from "node:assert/strict";
import { startAfterCreate } from "./start-now.mjs";

test("a refused dispatch after the issue was filed is reported, not thrown, so a retry cannot file a second issue", () => {
  const out = startAfterCreate(true, () => {
    throw new Error("two runs are already active");
  });
  assert.deepEqual(out, { dispatched: null, dispatchError: "two runs are already active" });
});

test("a dispatch that works is returned, and without startNow nothing is dispatched", () => {
  assert.deepEqual(startAfterCreate(true, () => ({ identifier: "LOR-9" })), { dispatched: { identifier: "LOR-9" } });
  let called = false;
  assert.deepEqual(startAfterCreate(false, () => (called = true)), { dispatched: null });
  assert.equal(called, false);
});
