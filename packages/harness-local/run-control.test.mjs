import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitControlResult, controlPathOf, isSubagentId, sendControl, watchControl } from "./run-control.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the control file sits beside the events file, and a request is one line with its own id", () => {
  assert.equal(controlPathOf("/runs/task-1.events.jsonl"), "/runs/task-1.control.jsonl");
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  try {
    const file = join(dir, "x.control.jsonl");
    const a = sendControl(file, { type: "note", noteId: "n1", text: "hello" });
    const b = sendControl(file, { type: "subagent.cancel", subagentId: "OmpWorker" });
    assert.notEqual(a, b);
    assert.throws(() => sendControl(file, { type: "delete-everything" }), /control request is one of/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the watcher hands each request over once, in order, one at a time, however many are written and whenever they come", async () => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  const file = join(dir, "x.control.jsonl");
  const seen = [];
  let running = 0;
  let overlap = 0;
  const watch = watchControl(file, async (request) => {
    running += 1;
    overlap = Math.max(overlap, running);
    await sleep(30);
    seen.push(request.text);
    running -= 1;
  }, { pollMs: 10 });
  try {
    await sleep(40); // no file yet: nothing to read, nothing thrown
    sendControl(file, { type: "note", text: "one" });
    sendControl(file, { type: "note", text: "two" });
    await sleep(200);
    sendControl(file, { type: "note", text: "three" });
    await sleep(200);
    assert.deepEqual(seen, ["one", "two", "three"]);
    assert.equal(overlap, 1);
  } finally { watch.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a request already in the file when the supervisor looks is carried out; a torn line is read whole at the next look; a line that is not a request is skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  const file = join(dir, "x.control.jsonl");
  writeFileSync(file, `${JSON.stringify({ reqId: "r1", type: "note", text: "early" })}\nnot json\n{"reqId":"r2","type":"note","te`);
  const seen = [];
  const watch = watchControl(file, (request) => { seen.push(request.reqId); }, { pollMs: 10 });
  try {
    await sleep(100);
    assert.deepEqual(seen, ["r1"], "the torn line waits");
    appendFileSync(file, 'xt":"late"}\n');
    appendFileSync(file, `${JSON.stringify({ reqId: "r1", type: "note", text: "again" })}\n`);
    await sleep(100);
    assert.deepEqual(seen, ["r1", "r2"], "a request id is never carried out twice");
  } finally { watch.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a handler that throws does not stop the watch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  const file = join(dir, "x.control.jsonl");
  const seen = [];
  const watch = watchControl(file, (request) => { seen.push(request.text); if (request.text === "boom") throw new Error("boom"); }, { pollMs: 10 });
  try {
    sendControl(file, { type: "note", text: "boom" });
    sendControl(file, { type: "note", text: "after" });
    await sleep(150);
    assert.deepEqual(seen, ["boom", "after"]);
  } finally { watch.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the caller reads the supervisor's answer to its request from the events file, and gets null when none comes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  const events = join(dir, "x.events.jsonl");
  try {
    writeFileSync(events, `${JSON.stringify({ seq: 1, at: "t", type: "control.result", reqId: "other", ok: false })}\n`);
    setTimeout(() => appendFileSync(events, `${JSON.stringify({ seq: 2, at: "t", type: "control.result", reqId: "req-1", action: "note", ok: true, via: "steer" })}\n`), 120);
    const answer = await awaitControlResult(events, "req-1", { timeoutMs: 2000, pollMs: 10 });
    assert.deepEqual([answer.ok, answer.via], [true, "steer"]);
    assert.equal(await awaitControlResult(events, "req-never", { timeoutMs: 80, pollMs: 10 }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a sub-agent id is omp's name for it: letters, digits and . _ : -", () => {
  for (const ok of ["OmpWorker", "0-Explore", "a.b_c:d"]) assert.equal(isSubagentId(ok), true);
  for (const bad of ["", "a b", "../x", "x".repeat(81), 3, null]) assert.equal(isSubagentId(bad), false);
});
