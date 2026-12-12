// LOR-988: the signal that tells an open head its questions changed: immediate for a gate made in the store's directory,
// within the poll for one that no watcher reports, nothing while nobody listens, and nothing in it that names a question.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAsksFeed, dirSignature } from "./asks-feed.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 2000) => {
  const at = Date.now();
  while (!check()) {
    if (Date.now() - at > ms) throw new Error("timed out");
    await wait(5);
  }
};

test("a gate file written in the store reaches an open stream in well under a second, and a quiet store sends nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "asks-feed-"));
  try {
    const feed = createAsksFeed({ signature: dirSignature(dir), watchDir: dir, pollMs: 5000 });
    let seen = 0;
    const leave = feed.subscribe(() => (seen += 1));
    await wait(100);
    assert.equal(seen, 0, "nothing changed yet");
    const wrote = Date.now();
    writeFileSync(join(dir, "gate-1.json"), "{}");
    await until(() => seen > 0, 1000);
    assert.ok(Date.now() - wrote < 500, "the watcher, not the poll, told it");
    leave();
    assert.equal(feed.subscribers, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a watcher the poll still finds a change, in the secret store as in the gate store", async () => {
  let held = "a";
  const feed = createAsksFeed({ signature: () => held, pollMs: 20 });
  let seen = 0;
  const leave = feed.subscribe(() => (seen += 1));
  await wait(60);
  assert.equal(seen, 0);
  held = "a\npassword-request";
  await until(() => seen === 1, 500);
  await wait(60);
  assert.equal(seen, 1, "one change, one signal");
  leave();
});

test("nothing is read while nobody listens, and a stream that leaves stops the timers", async () => {
  let reads = 0;
  const feed = createAsksFeed({ signature: () => String(++reads), pollMs: 10 });
  await wait(50);
  assert.equal(reads, 0);
  const leave = feed.subscribe(() => {});
  await wait(40);
  const during = reads;
  assert.ok(during > 1);
  leave();
  await wait(60);
  assert.equal(reads, during, "no read after the last stream left");
});

test("the gate store's signature counts gates and their answers, not the temp file a write passes through", () => {
  const dir = mkdtempSync(join(tmpdir(), "asks-feed-"));
  try {
    const sign = dirSignature(dir);
    writeFileSync(join(dir, "g1.json"), "{}");
    const before = sign();
    writeFileSync(join(dir, "g1.resolved.json.tmp-123-abcd1234"), "{}");
    assert.equal(sign(), before, "an answer still being written is not a change yet");
    writeFileSync(join(dir, "g1.resolved.json"), "{}");
    assert.notEqual(sign(), before, "the answer landed: that is a change");
    assert.equal(sign().split("\n").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stream that opens while another is open hears only what changed after it opened", async () => {
  let held = "a";
  const feed = createAsksFeed({ signature: () => held, pollMs: 200 });
  let a = 0;
  let b = 0;
  const leaveA = feed.subscribe(() => (a += 1));
  await wait(250);
  held = "b"; // a change the feed has not looked at yet
  const leaveB = feed.subscribe(() => (b += 1)); // B opens now: its head fetched the questions as it opened, "b" included
  await wait(300);
  assert.deepEqual([a, b], [1, 0], "A heard the change, B did not inherit it");
  held = "c";
  await until(() => b === 1, 1000);
  assert.equal(a, 2);
  leaveA();
  leaveB();
});
