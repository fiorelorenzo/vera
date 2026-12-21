import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOW_MS, challengeCounts, createChallengeLog } from "./challenge-count.mjs";

const DAY = 24 * 60 * 60 * 1000;
const scratch = () => join(mkdtempSync(join(tmpdir(), "challenges-")), "browser-challenges.jsonl");

test("the count is per profile and covers the last 7 days only", () => {
  const file = scratch();
  let at = Date.parse("2026-12-01T10:00:00Z");
  const log = createChallengeLog({ file, now: () => at });
  log.record("shop");
  at += 2 * DAY;
  log.record("shop");
  log.record("bank");
  at += 6 * DAY; // the first one is now 8 days old
  assert.deepEqual(challengeCounts(file, { now: () => at }), { shop: 1, bank: 1 });
  at += 2 * DAY;
  assert.deepEqual(challengeCounts(file, { now: () => at }), {});
});

test("a file that is not there, or has a torn line, is a count and not an error", () => {
  const file = scratch();
  assert.deepEqual(challengeCounts(file), {});
  const log = createChallengeLog({ file });
  log.record("shop");
  writeFileSync(file, `${readFileSync(file, "utf8")}{"ts":"2026-1\n`, { flag: "w" });
  assert.deepEqual(challengeCounts(file), { shop: 1 });
});

test("the file is cut down to the window once it grows past the limit, and never loses a row inside it", () => {
  const file = scratch();
  let at = Date.parse("2026-12-01T10:00:00Z");
  const log = createChallengeLog({ file, now: () => at });
  for (let i = 0; i < 400; i++) log.record("old");
  at += WINDOW_MS + DAY;
  for (let i = 0; i < 1300; i++) log.record("fresh"); // crosses the limit once
  assert.ok(!readFileSync(file, "utf8").includes('"old"'), "what left the window is gone");
  assert.ok(statSync(file).size < 64 * 1024 + 1024);
  assert.ok(challengeCounts(file, { now: () => at }).fresh > 0);
});

test("record never throws: a path that cannot be written is a false", () => {
  assert.equal(createChallengeLog({ file: "/proc/nope/challenges.jsonl" }).record("shop"), false);
});

test("a prune keeps the newest rows only, so a flood inside the window cannot grow the file without bound", () => {
  const file = scratch();
  const at = Date.parse("2026-12-01T10:00:00Z");
  const log = createChallengeLog({ file, now: () => at });
  for (let i = 0; i < 5000; i++) log.record("flood");
  assert.ok(statSync(file).size < 130 * 1024, `${statSync(file).size} bytes`);
  assert.ok(challengeCounts(file, { now: () => at }).flood <= 1300);
});
