import { test } from "node:test";
import assert from "node:assert/strict";
import { formatElapsed } from "./duration.mjs";

// The same table is in the head's `taskModel.spec.ts`: the two formatters agree on every row.
export const CASES = [
  [-5000, "0 s"],
  [0, "0 s"],
  [40_000, "40 s"],
  [59_999, "59 s"],
  [60_000, "1 min"],
  [4 * 60_000, "4 min"],
  [3_600_000, "1 h"],
  [72 * 60_000, "1 h 12 min"],
];

test("a run's length is written as seconds, minutes, or hours", () => {
  for (const [ms, text] of CASES) assert.equal(formatElapsed(ms), text, String(ms));
});
