// LOR-516: a retried write returns its receipt; an unknown outcome is surfaced and never re-run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceipts, withReceipts, receiptKey } from "./write-receipts.mjs";

function setup(start = Date.parse("2026-10-05T10:00:00Z")) {
  const dir = mkdtempSync(join(tmpdir(), "receipts-"));
  const clock = { t: start };
  const receipts = createReceipts({ dir, now: () => clock.t });
  const ran = [];
  const call = async (name, args) => {
    ran.push(name);
    return { isError: false, text: JSON.stringify({ created: `ISSUE-${ran.length}`, title: args.title }) };
  };
  return { dir, clock, receipts, ran, call, tool: withReceipts(call, receipts), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a retried write with the same tool-call id returns the receipt and does not run again", async () => {
  const s = setup();
  const first = await s.tool("dispatch_create_issue", { title: "A" }, "conv", "call-1");
  const retry = await s.tool("dispatch_create_issue", { title: "A" }, "conv", "call-1");
  assert.equal(s.ran.length, 1);
  assert.equal(JSON.parse(retry.text).alreadyDone, true);
  assert.equal(JSON.parse(JSON.parse(retry.text).result).created, JSON.parse(first.text).created, "the original result, not a new one");
  s.cleanup();
});

test("a retried dispatch_research does not start a second research run", async () => {
  const s = setup();
  await s.tool("dispatch_research", { question: "How long do heat pumps last?" }, "conv", "call-9");
  const retry = await s.tool("dispatch_research", { question: "How long do heat pumps last?" }, "conv", "call-9");
  assert.equal(s.ran.length, 1);
  assert.equal(JSON.parse(retry.text).alreadyDone, true);
  s.cleanup();
});

test("a different tool-call id with the same arguments is a new write", async () => {
  const s = setup();
  await s.tool("dispatch_create_issue", { title: "A" }, "conv", "call-1");
  await s.tool("dispatch_create_issue", { title: "A" }, "conv", "call-2");
  assert.equal(s.ran.length, 2);
  s.cleanup();
});

test("without a tool-call id, issue creation is deduped by content inside the window and key order does not matter", async () => {
  const s = setup();
  await s.tool("dispatch_create_issue", { title: "A", repo: "r" }, "conv");
  s.clock.t += 60_000;
  const dup = await s.tool("dispatch_create_issue", { repo: "r", title: "A" }, "conv");
  assert.equal(JSON.parse(dup.text).alreadyDone, true);
  assert.match(JSON.parse(dup.text).note, /second, distinct/);
  assert.equal(s.ran.length, 1);
  s.clock.t += 10 * 60_000;
  await s.tool("dispatch_create_issue", { title: "A", repo: "r" }, "conv");
  assert.equal(s.ran.length, 2, "deliberately repeated minutes later runs");
  await s.tool("dispatch_create_issue", { title: "A", repo: "r" }, "other-conv");
  assert.equal(s.ran.length, 3, "another conversation is another write");
  s.cleanup();
});

test("answers and sends are never deduped by content: a deliberate repeat reaches the worker", async () => {
  const s = setup();
  await s.tool("dispatch_answer_run", { identifier: "LOR-1", answer: "yes" }, "conv");
  await s.tool("dispatch_answer_run", { identifier: "LOR-1", answer: "yes" }, "conv");
  await s.tool("dispatch_send_to_run", { identifier: "LOR-1", message: "continue" }, "conv");
  await s.tool("dispatch_send_to_run", { identifier: "LOR-1", message: "continue" }, "conv");
  assert.equal(s.ran.length, 4);
  // With a real tool-call id the same retry IS recognised.
  await s.tool("dispatch_answer_run", { identifier: "LOR-1", answer: "yes" }, "conv", "call-7");
  const retry = await s.tool("dispatch_answer_run", { identifier: "LOR-1", answer: "yes" }, "conv", "call-7");
  assert.equal(JSON.parse(retry.text).alreadyDone, true);
  assert.equal(s.ran.length, 5);
  s.cleanup();
});

test("a reused tool-call id carrying a different write is a new write, not a replay", async () => {
  const s = setup();
  await s.tool("dispatch_create_issue", { title: "A" }, "conv-1", "call_1");
  const other = await s.tool("dispatch_create_issue", { title: "B" }, "conv-2", "call_1");
  assert.equal(JSON.parse(other.text).alreadyDone, undefined);
  assert.equal(s.ran.length, 2);
  s.cleanup();
});

test("a failed write is retried, and reads are never receipted", async () => {
  const s = setup();
  let n = 0;
  const flaky = withReceipts(async () => (++n === 1 ? { isError: true, text: "tracker down" } : { isError: false, text: "ok" }), s.receipts);
  assert.equal((await flaky("dispatch_create_issue", { title: "A" }, null, "c1")).text, "tracker down");
  assert.equal((await flaky("dispatch_create_issue", { title: "A" }, null, "c1")).text, "ok");
  const reads = withReceipts(async () => ({ isError: false, text: String(++n) }), s.receipts);
  await reads("list_runs", {}, null, "c2");
  assert.notEqual((await reads("list_runs", {}, null, "c2")).text, undefined);
  assert.equal(n, 4, "list_runs ran both times");
  s.cleanup();
});

test("a write cut off by a restart is an unknown outcome: shown, never re-run", async () => {
  const s = setup();
  // The first process dies mid-call: a pending receipt on disk, nothing in flight.
  const dying = createReceipts({ dir: s.dir, now: () => s.clock.t });
  dying.once({ key: receiptKey({ tool: "dispatch_issue", args: { n: 1 }, toolCallId: "call-9" }).key, windowMs: null, tool: "dispatch_issue" }, () => new Promise(() => {}));
  const reborn = createReceipts({ dir: s.dir, now: () => s.clock.t });
  const unknown = reborn.recover();
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].state, "outcome_unknown");
  const tool = withReceipts(s.call, reborn);
  const retry = await tool("dispatch_issue", { n: 1 }, null, "call-9");
  assert.equal(retry.isError, true);
  assert.match(retry.text, /may or may not have happened/);
  assert.equal(s.ran.length, 0, "not auto re-run");
  s.cleanup();
});

test("a duplicate arriving while the first is still running is blocked, not run twice", async () => {
  const s = setup();
  let release;
  const slow = withReceipts(() => new Promise((r) => (release = () => r({ isError: false, text: "done" }))), s.receipts);
  const first = slow("dispatch_issue", { n: 1 }, null, "call-5");
  const dup = await slow("dispatch_issue", { n: 1 }, null, "call-5");
  assert.match(dup.text, /already running/);
  release();
  assert.equal((await first).text, "done");
  s.cleanup();
});

// LOR-637: two people's identical writes are two writes; nobody is handed another's receipt.
test("the same write by two people is two writes, and each one's retry returns its own receipt", async () => {
  const s = setup();
  const alice = { userId: "u-alice" };
  const bob = { userId: "u-bob" };
  const a = await s.tool("dispatch_create_issue", { title: "A" }, "conv", undefined, alice);
  const b = await s.tool("dispatch_create_issue", { title: "A" }, "conv", undefined, bob);
  assert.equal(s.ran.length, 2, "Bob's write is not a replay of Alice's");
  assert.notEqual(JSON.parse(a.text).created, JSON.parse(b.text).created);
  const retry = await s.tool("dispatch_create_issue", { title: "A" }, "conv", undefined, alice);
  assert.equal(JSON.parse(retry.text).alreadyDone, true);
  assert.equal(s.ran.length, 2);
  assert.deepEqual(receiptKey({ tool: "dispatch_create_issue", args: { title: "A" }, conversationId: "c", toolCallId: undefined }), receiptKey({ tool: "dispatch_create_issue", args: { title: "A" }, conversationId: "c", toolCallId: undefined, userId: undefined }), "no person, no change to the key");
  s.cleanup();
});
