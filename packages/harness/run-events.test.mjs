import { test } from "node:test";
import assert from "node:assert/strict";
import { exitCodeOf, foldRunEvents, liteRows, parseRunEvents, readRunEvents, readRunEventsPage, renderRunText } from "./run-events.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ev = (list) => list.map((e, i) => ({ seq: i + 1, at: `2026-10-19T10:00:${String(i).padStart(2, "0")}.000Z`, ...e }));

test("a tool call is one row that changes from running to done; plan and usage are the latest", () => {
  const f = foldRunEvents(ev([
    { type: "run.started", agent: { name: "agent-a", version: "1" }, sessionId: "s" },
    { type: "tool", id: "t1", title: "$ pnpm test", toolKind: "execute", status: "pending", input: "pnpm test" },
    { type: "message", text: "running tests", final: false },
    { type: "tool", id: "t1", status: "in_progress" },
    { type: "tool", id: "t2", title: "Read a", toolKind: "read", status: "pending" },
    { type: "tool", id: "t1", status: "completed", output: "12 passed" },
    { type: "tool", id: "t2", status: "failed", output: "ENOENT" },
    { type: "plan", entries: [{ content: "a", status: "pending" }] },
    { type: "plan", entries: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] },
    { type: "usage", used: 10, size: 100, costUsd: 0.1 },
    { type: "usage", used: 20, size: 100, costUsd: 0.2 },
    { type: "message", text: "All done.", final: true },
    { type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "All done.", usage: { totalTokens: 9 } },
  ]));
  const tools = f.rows.filter((r) => r.type === "tool");
  assert.deepEqual(tools.map((t) => [t.id, t.status, t.output, t.title]), [["t1", "completed", "12 passed", "$ pnpm test"], ["t2", "failed", "ENOENT", "Read a"]]);
  assert.ok(tools[0].endedAt && tools[0].at < tools[0].endedAt);
  assert.deepEqual(f.rows.map((r) => r.type), ["tool", "message", "tool", "message"]);
  assert.equal(f.plan.length, 2);
  assert.equal(f.finished, true);
  assert.equal(f.ok, true);
  assert.equal(f.report, "All done.");
  assert.equal(f.usage.totalTokens, 9, "the run's own record of usage wins once it ended");
});

test("a live run has no report, a usage from the stream and no end", () => {
  const f = foldRunEvents(ev([{ type: "usage", used: 5, size: 50, costUsd: null }, { type: "message", text: "midway", final: false }]));
  assert.equal(f.finished, false);
  assert.equal(f.ok, null);
  assert.equal(f.report, null);
  assert.deepEqual(f.usage, { used: 5, size: 50, costUsd: null });
});

test("the report is the last message when the turn did not mark one final", () => {
  const f = foldRunEvents(ev([{ type: "message", text: "first", final: false }, { type: "message", text: "last words", final: false }, { type: "run.ended", ok: false, stopReason: "agent-exited", exitCode: 1, report: null }]));
  assert.equal(f.report, "last words");
  assert.equal(f.stopReason, "agent-exited");
});

test("a login failure is its own field, and an error ends up as the run's error", () => {
  const f = foldRunEvents(ev([{ type: "needs-login", message: "omp is not signed in" }, { type: "run.ended", ok: false, stopReason: "needs-login", exitCode: 3, report: null, error: "omp is not signed in" }]));
  assert.deepEqual(f.needsLogin, { message: "omp is not signed in" });
  assert.equal(f.error, "omp is not signed in");
  assert.equal(f.rows[0].type, "error");
});

test("a permission question is one row that moves from asked to answered", () => {
  const f = foldRunEvents(ev([
    { type: "permission", id: "p1", title: "gh pr merge", status: "asked", gateId: "g1" },
    { type: "permission", id: "p1", title: "gh pr merge", status: "answered", outcome: "allowed", decision: "ask", category: "merge", reason: "gh pr merge changes something" },
  ]));
  const rows = f.rows.filter((r) => r.type === "permission");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].outcome], ["answered", "allowed"]);
});

test("the text rendering is one line per row, a tool call with its latest state", () => {
  const f = foldRunEvents(ev([
    { type: "tool", id: "t", title: "$ ls", status: "pending" },
    { type: "tool", id: "t", status: "failed", output: "no such\nfile" },
    { type: "message", text: "next I will\nfix it", final: false },
  ]));
  assert.deepEqual(renderRunText(f).map((l) => l.slice(9)), ["FAILED $ ls: no such file", ". next I will fix it"]);
});

test("a torn last line is skipped, a missing file is empty, exit codes follow the stop reason", () => {
  assert.deepEqual(parseRunEvents('{"type":"a","seq":1}\n{"type":"b","se').map((e) => e.type), ["a"]);
  assert.deepEqual(readRunEvents("/no/such/file"), []);
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  try {
    writeFileSync(join(dir, "e.jsonl"), '{"type":"x","seq":1}\n\n{"nope":1}\n{"type":"y","seq":2}\n');
    assert.deepEqual(readRunEvents(join(dir, "e.jsonl")).map((e) => e.type), ["x", "y"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(["end_turn", "cancelled", "needs-login", "refusal", "agent-exited", "max_tokens"].map(exitCodeOf), [0, 130, 3, 1, 1, 1]);
});

// LOR-710: the whole transcript.
test("the transcript kinds fold into rows and fields; a tool row carries its input, content and locations", () => {
  const f = foldRunEvents(ev([
    { type: "thought", text: "I should read first.", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:00:04.000Z" },
    { type: "user", text: "fix the bug" },
    { type: "commands", commands: [{ name: "compact", description: "x" }] },
    { type: "mode", modeId: "code" },
    { type: "config", options: [{ id: "model", currentValue: "m1" }] },
    { type: "session.info", title: "Fix the bug", updatedAt: null },
    { type: "notice", severity: "warning", title: "Slow", description: "retrying" },
    { type: "tool", id: "t1", title: "Edit a", toolKind: "edit", status: "pending", input: "a.mjs", rawInput: { path: "a.mjs", content: "x" }, locations: [{ path: "a.mjs", line: 3 }], content: [{ type: "diff", path: "a.mjs", oldText: "a", newText: "b" }] },
    { type: "tool", id: "t1", status: "completed", content: [{ type: "diff", path: "a.mjs", oldText: "a", newText: "b" }, { type: "text", text: "saved" }] },
    { type: "tool", id: "t2", title: "$ ls", toolKind: "execute", status: "completed", content: [{ type: "terminal", terminalId: "x", output: "a\nb" }] },
  ]));
  assert.deepEqual(f.rows.map((r) => r.type), ["thought", "user", "info", "tool", "tool"]);
  const thought = f.rows[0];
  assert.deepEqual([thought.text, thought.at, thought.endedAt], ["I should read first.", "2026-10-19T10:00:00.000Z", "2026-10-19T10:00:04.000Z"]);
  const edit = f.rows[3];
  assert.deepEqual(edit.rawInput, { path: "a.mjs", content: "x" });
  assert.deepEqual(edit.locations, [{ path: "a.mjs", line: 3 }]);
  assert.equal(edit.content.length, 2, "a content list replaces the previous one");
  assert.equal(edit.output, "edited a.mjs\nsaved");
  assert.equal(f.rows[4].output, "a\nb", "terminal output is the output");
  assert.deepEqual([f.mode, f.title, f.commands.length, f.config[0].currentValue], ["code", "Fix the bug", 1, "m1"]);
  assert.equal(f.rows[2].severity, "warning");
});

test("a log written before the transcript existed still folds: the clipped `output` of a tool event is its output", () => {
  const f = foldRunEvents(ev([
    { type: "tool", id: "t1", title: "x", toolKind: "other", status: "pending" },
    { type: "tool", id: "t1", status: "completed", output: "old output" },
  ]));
  assert.equal(f.rows[0].output, "old output");
});

test("a truncated log says so, in the fold and as a row", () => {
  const f = foldRunEvents(ev([{ type: "message", text: "a", final: false }, { type: "truncated", maxBytes: 8388608 }, { type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "r" }]));
  assert.deepEqual(f.truncated, { at: "2026-10-19T10:00:01.000Z", maxBytes: 8388608 });
  assert.match(f.rows.at(-1).text, /size limit/);
});

test("the plain text of a run leaves out the reasoning and the echoed user text", () => {
  const f = foldRunEvents(ev([
    { type: "thought", text: "private musing", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:00:01.000Z" },
    { type: "user", text: "the brief" },
    { type: "tool", id: "t", title: "$ ls", toolKind: "execute", status: "completed" },
  ]));
  assert.deepEqual(renderRunText(f).map((l) => l.slice(9)), ["ok $ ls"]);
});

test("liteRows is what the live panel re-sends: no raw input, content or thoughts, and the display fields cut", () => {
  const f = foldRunEvents(ev([
    { type: "thought", text: "t", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:00:01.000Z" },
    { type: "tool", id: "t", title: "$ x", toolKind: "execute", status: "completed", input: "i".repeat(900), rawInput: { big: "r".repeat(5000) }, content: [{ type: "text", text: "o".repeat(5000) }], locations: [{ path: "a", line: 1 }] },
    { type: "message", text: "m", final: false },
  ]));
  const lite = liteRows(f.rows);
  assert.deepEqual(lite.map((r) => r.type), ["tool", "message"]);
  assert.equal("rawInput" in lite[0] || "content" in lite[0] || "locations" in lite[0], false);
  assert.equal(lite[0].input.length, 401);
  assert.equal(lite[0].output.length, 601);
  assert.equal(f.rows[1].output.length, 5000, "the fold itself keeps everything");
});

test("a page of events: after the cursor, at most the limit, with where the next page starts", () => {
  const dir = mkdtempSync(join(tmpdir(), "events-page-"));
  const file = join(dir, "e.jsonl");
  try {
    writeFileSync(file, `${Array.from({ length: 7 }, (_, i) => JSON.stringify({ seq: i + 1, at: "t", type: "message", text: `m${i + 1}`, final: false })).join("\n")}\n`);
    const first = readRunEventsPage(file, { limit: 3 });
    assert.deepEqual([first.events.map((e) => e.seq), first.nextCursor, first.more], [[1, 2, 3], 3, true]);
    const second = readRunEventsPage(file, { cursor: first.nextCursor, limit: 3 });
    assert.deepEqual([second.events.map((e) => e.seq), second.nextCursor, second.more], [[4, 5, 6], 6, true]);
    const last = readRunEventsPage(file, { cursor: second.nextCursor, limit: 3 });
    assert.deepEqual([last.events.map((e) => e.seq), last.nextCursor, last.more], [[7], 7, false]);
    const past = readRunEventsPage(file, { cursor: 7 });
    assert.deepEqual([past.events, past.nextCursor, past.more], [[], 7, false], "a reader that is up to date gets nothing and keeps its cursor");
    assert.deepEqual(readRunEventsPage(file, { cursor: 99 }), { events: [], nextCursor: 7, more: false }, "a cursor past the end is clamped, not an error");
    const bounded = readRunEventsPage(file, { limit: 100, maxChars: 150 });
    assert.ok(bounded.events.length >= 1 && bounded.events.length < 7 && bounded.more, "a page is bounded by size as well");
    assert.deepEqual(readRunEventsPage(join(dir, "nope.jsonl")), { events: [], nextCursor: 0, more: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a page does not take a line the writer is still appending, and counts a line that is not an event", () => {
  const dir = mkdtempSync(join(tmpdir(), "events-page-"));
  const file = join(dir, "e.jsonl");
  try {
    writeFileSync(file, '{"seq":1,"type":"a"}\nnot json\n{"seq":3,"type":"c"}\n{"seq":4,"typ');
    const page = readRunEventsPage(file);
    assert.deepEqual([page.events.map((e) => e.type), page.nextCursor, page.more], [["a", "c"], 3, false]);
    writeFileSync(file, '{"seq":1,"type":"a"}\nnot json\n{"seq":3,"type":"c"}\n{"seq":4,"type":"d"}\n');
    assert.deepEqual(readRunEventsPage(file, { cursor: 3 }).events.map((e) => e.type), ["d"], "the next read sees it whole");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub-agents fold by id: one row each, the last value of every field kept, an ended one stops being busy (LOR-1116)", () => {
  const at = (n) => `2026-12-03T10:00:0${n}.000Z`;
  const events = [
    { seq: 1, at: at(0), type: "subagent", id: "b", index: 1, agent: "task", status: "running", description: "Rewrite the parser" },
    { seq: 2, at: at(0), type: "subagent", id: "a", index: 0, agent: "explore", status: "running", description: "Map the routes" },
    { seq: 3, at: at(1), type: "subagent", id: "a", status: "running", tool: "grep: router", intent: "Looking for the table", toolCount: 3, costUsd: 0.01, tokens: 1200 },
    { seq: 4, at: at(2), type: "subagent", id: "a", status: "completed", costUsd: 0.02, result: "Found 12 routes." },
    { seq: 5, at: at(3), type: "subagent", id: "b", status: "aborted" },
  ];
  const { subagents } = foldRunEvents(events);
  assert.deepEqual(subagents.map((s) => [s.id, s.status]), [["a", "completed"], ["b", "aborted"]], "in the order they were started by omp");
  const a = subagents[0];
  assert.deepEqual([a.agent, a.description, a.toolCount, a.costUsd, a.result, a.intent, a.tool], ["explore", "Map the routes", 3, 0.02, "Found 12 routes.", null, null]);
  assert.deepEqual([a.startedAt, a.endedAt], [at(0), at(2)]);
  assert.equal(subagents[1].endedAt, at(3));
  assert.deepEqual(foldRunEvents([]).subagents, []);
});

test("what the person said, a plan waiting for them and an agent's question are rows that change in place (LOR-1116, LOR-1117)", () => {
  const events = [
    { seq: 1, at: "2026-12-03T10:00:00.000Z", type: "plan.proposed", id: "p1", title: "split-the-parser", status: "asked", gateId: "gate-1", text: "# Plan" },
    { seq: 2, at: "2026-12-03T10:00:05.000Z", type: "plan.proposed", id: "p1", title: "split-the-parser", status: "refine", feedback: "tests first" },
    { seq: 3, at: "2026-12-03T10:00:06.000Z", type: "person", id: "n1", to: "agent", text: "use staging", via: "steer" },
    { seq: 4, at: "2026-12-03T10:00:07.000Z", type: "ask", id: "ui-1", status: "asked", gateId: "gate-2", text: "Which store?" },
    { seq: 5, at: "2026-12-03T10:00:09.000Z", type: "ask", id: "ui-1", status: "answered", answers: "store: redis" },
    { seq: 6, at: "2026-12-03T10:00:10.000Z", type: "control.result", reqId: "req-1", action: "note", ok: true },
  ];
  const folded = foldRunEvents(events);
  assert.deepEqual(folded.rows.map((r) => r.type), ["plan-proposal", "person", "ask"], "a control answer is not drawn");
  const [plan, person, ask] = folded.rows;
  assert.deepEqual([plan.title, plan.status, plan.feedback, plan.gateId, plan.text], ["split-the-parser", "refine", "tests first", "gate-1", "# Plan"]);
  assert.deepEqual([person.to, person.text, person.via], ["agent", "use staging", "steer"]);
  assert.deepEqual([ask.status, ask.answers, ask.gateId], ["answered", "store: redis", "gate-2"]);
  const text = renderRunText(folded).join("\n");
  assert.match(text, /plan "split-the-parser" refine: tests first/);
  assert.match(text, /the person wrote to the agent: use staging/);
  assert.match(text, /question answered: store: redis/);
});
