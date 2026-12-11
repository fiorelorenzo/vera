import { test } from "node:test";
import assert from "node:assert/strict";
import { EventMapper, RPC_EVENTS, inputLabel, titleOf } from "./rpc-events.mjs";

function mapper(now, cwd = "/work/tree") {
  const out = [];
  return { out, m: new EventMapper((type, f) => out.push({ type, ...f }), { now, cwd }) };
}
// The frames are shaped as omp's `set_event_filter` with `messageUpdates: "delta"` writes them (docs/rpc.md, rpc-types.ts).
const delta = (text, messageId = "m1", type = "text_delta") => ({ type: "message_update", messageId, message: { role: "assistant" }, assistantMessageEvent: { type, contentIndex: 0, delta: text } });
const start = (id, toolName, args, intent) => ({ type: "tool_execution_start", toolCallId: id, toolName, args, ...(intent ? { intent } : {}) });
const end = (id, toolName, result, isError = false) => ({ type: "tool_execution_end", toolCallId: id, toolName, result, isError });
const result = (text, details = {}) => ({ content: text ? [{ type: "text", text }] : [], details });

test("the supervisor asks omp for the events the panel shows and nothing that does not map", () => {
  assert.deepEqual([...RPC_EVENTS].sort(), ["auto_retry_start", "message_update", "notice", "retry_fallback_applied", "todo_auto_clear", "todo_reminder", "tool_execution_end", "tool_execution_start", "tool_execution_update", "turn_end"]);
});

test("message deltas join into one message, flushed at a tool call and at the end", () => {
  const { m, out } = mapper();
  m.push(delta("Reading "));
  m.push(delta("the file."));
  m.push(start("t", "read", { path: "a.txt" }));
  m.push(delta("Done.", "m2"));
  m.flushMessage(true);
  assert.deepEqual(out.map((e) => [e.type, e.text ?? e.id, e.final]), [["message", "Reading the file.", false], ["tool", "t", undefined], ["message", "Done.", true]]);
  assert.equal(m.lastMessage, "Done.");
});

test("a message omp names differently is another message", () => {
  const { m, out } = mapper();
  m.push(delta("one", "a"));
  m.push(delta(" two", "a"));
  m.push(delta("three", "b"));
  m.flushMessage(true);
  assert.deepEqual(out.map((e) => [e.text, e.final]), [["one two", false], ["three", true]]);
});

test("thinking deltas are accumulated like a message, with when the thought started and ended, and are never the report", () => {
  let t = Date.parse("2026-10-22T10:00:00.000Z");
  const { m, out } = mapper(() => t);
  m.push(delta("Let me ", "m1", "thinking_delta"));
  t += 4000;
  m.push(delta("think.", "m1", "thinking_delta"));
  t += 1000;
  m.push(delta("Answer."));
  assert.deepEqual(out.at(-1), { type: "thought", text: "Let me think.", startedAt: "2026-10-22T10:00:00.000Z", endedAt: "2026-10-22T10:00:04.000Z" });
  m.flushMessage(true);
  assert.deepEqual(out.map((e) => e.type), ["thought", "message"], "the thought comes before the answer it led to");
  assert.equal(m.lastMessage, "Answer.");
});

test("an update that carries no text (a block opening, a tool call being written) adds nothing", () => {
  const { m, out } = mapper();
  m.push({ type: "message_update", messageId: "m", message: { role: "assistant" }, assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, block: { type: "toolCall", id: "t", name: "bash", arguments: {} } } });
  m.push({ type: "message_update", messageId: "m", message: { role: "assistant" }, assistantMessageEvent: { type: "text_start", contentIndex: 0, block: { type: "text", text: "" } } });
  m.flushMessage(true);
  assert.deepEqual(out, []);
});

test("a bash call is a command: its title, its label, its input and the command as content", () => {
  const { m, out } = mapper();
  m.push(start("t1", "bash", { command: "pnpm test" }));
  m.push(end("t1", "bash", result("exit 0\nok")));
  assert.deepEqual(out, [
    { type: "tool", id: "t1", title: "$ pnpm test", toolKind: "execute", status: "in_progress", input: "pnpm test", rawInput: { command: "pnpm test" }, content: [{ type: "text", text: "$ pnpm test" }] },
    { type: "tool", id: "t1", status: "completed", content: [{ type: "text", text: "$ pnpm test" }, { type: "text", text: "exit 0\nok" }] },
  ]);
});

test("a failed tool call says so, and a call omp words an intent for is titled by it", () => {
  const { m, out } = mapper();
  m.push(start("t", "grep", { pattern: "TODO", path: "src" }, "Looking for leftovers"));
  m.push(end("t", "grep", result("no such directory"), true));
  assert.equal(out[0].title, "Looking for leftovers");
  assert.deepEqual(out[0].toolKind, "search");
  assert.deepEqual(out[0].locations, [{ path: "/work/tree/src", line: null }]);
  assert.equal(out[1].status, "failed");
});

test("titles: the command, the intent, tool and subject, an internal address whole, else the tool", () => {
  assert.equal(titleOf("bash", { command: "ls -la" }), "$ ls -la");
  assert.equal(titleOf("read", { path: "src/a.ts" }), "read: src/a.ts");
  assert.equal(titleOf("read", { path: "skill://react" }), "skill://react");
  assert.equal(titleOf("web_search", { query: "omp rpc" }), "web_search: omp rpc");
  assert.equal(titleOf("mcp__assistant_run_status", {}), "mcp__assistant_run_status");
  assert.equal(titleOf("eval", { cells: [{ language: "py", title: "sum", code: "1+1" }] }), "[py] sum\n1+1");
  assert.equal(inputLabel({ pattern: "a" }), "a");
  assert.equal(inputLabel({ x: 1 }), '{"x":1}');
  assert.equal(inputLabel("x".repeat(400)).length, 301, "a label is cut; the whole input travels as rawInput");
});

test("an edit's diff is kept whole, with the path it changed", () => {
  const { m, out } = mapper();
  m.push(start("e1", "edit", { path: "a.ts", edits: [] }));
  m.push(end("e1", "edit", result("Updated a.ts", { perFileResults: [{ path: "/work/tree/a.ts", oldText: "a", newText: "b" }, { path: "/work/tree/bad.ts", isError: true }] })));
  assert.deepEqual(out[1].content, [{ type: "text", text: "Updated a.ts" }, { type: "diff", path: "/work/tree/a.ts", oldText: "a", newText: "b" }]);
  assert.equal(out[0].toolKind, "edit");
});

test("streaming output of a command is written at most once a second; the end always carries the final content", () => {
  let t = 0;
  const { m, out } = mapper(() => t);
  m.push(start("t", "bash", { command: "make" }));
  t = 200;
  m.push({ type: "tool_execution_update", toolCallId: "t", toolName: "bash", args: {}, partialResult: result("line 1") });
  t = 1500;
  m.push({ type: "tool_execution_update", toolCallId: "t", toolName: "bash", args: {}, partialResult: result("line 1\nline 2") });
  m.push({ type: "tool_execution_update", toolCallId: "t", toolName: "bash", args: {}, partialResult: result("line 1\nline 2") });
  m.push(end("t", "bash", result("line 1\nline 2\ndone")));
  assert.deepEqual(out.map((e) => [e.type, e.status ?? ""]), [["tool", "in_progress"], ["tool", "in_progress"], ["tool", "completed"]]);
  assert.equal(out[1].content.at(-1).text, "line 1\nline 2", "the first update came too soon after the start, the repeat is nothing new");
  assert.equal(out[2].content.at(-1).text, "line 1\nline 2\ndone");
});

test("a call that was running when omp's process ended is closed as failed, once", () => {
  const { m, out } = mapper();
  m.push(start("a", "bash", { command: "sleep 30" }));
  m.push(start("b", "read", { path: "x" }));
  m.push(end("b", "read", result("x")));
  m.abandonTools("omp's process ended");
  m.abandonTools("again");
  assert.deepEqual(out.slice(-1), [{ type: "tool", id: "a", status: "failed", content: [{ type: "text", text: "$ sleep 30" }, { type: "text", text: "omp's process ended" }] }]);
});

test("an update or an end for a call that never started is dropped, and omp's own agents talking to each other stay off the log", () => {
  const { m, out } = mapper();
  m.push({ type: "tool_execution_update", toolCallId: "ghost", toolName: "bash", args: {}, partialResult: result("x") });
  m.push(end("ghost", "bash", result("x")));
  m.push(start("c", "write", { path: "agent://reviewer", content: "hi" }));
  m.push(end("c", "write", result("sent")));
  assert.deepEqual(out, []);
});

test("the plan is the todo list: a todo call's phases, a reminder, and its clearing", () => {
  const { m, out } = mapper();
  const phases = [{ name: "A", tasks: [{ content: "one", status: "completed" }, { content: "two", status: "in_progress" }] }, { name: "B", tasks: [{ content: "three", status: "abandoned" }, { content: "", status: "pending" }] }];
  m.push(start("p", "todo", { ops: [] }));
  m.push(end("p", "todo", result("ok", { phases })));
  m.push({ type: "todo_reminder", todos: [{ content: "left", status: "pending" }], attempt: 1, maxAttempts: 3 });
  m.push({ type: "todo_auto_clear" });
  const plans = out.filter((e) => e.type === "plan").map((e) => e.entries);
  assert.deepEqual(plans, [
    [{ content: "one", status: "completed", priority: "medium" }, { content: "two", status: "in_progress", priority: "medium" }, { content: "three", status: "completed", priority: "medium" }],
    [{ content: "left", status: "pending", priority: "medium" }],
    [],
  ]);
});

test("a failed todo call changes no plan", () => {
  const { m, out } = mapper();
  m.push(start("p", "todo", {}));
  m.push(end("p", "todo", result("bad", { phases: [] }), true));
  assert.equal(out.filter((e) => e.type === "plan").length, 0);
});

test("notices and retries are notices", () => {
  const { m, out } = mapper();
  m.push(delta("working"));
  m.push({ type: "notice", level: "warning", message: "Rate limited", source: "provider" });
  m.push({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" });
  m.push({ type: "retry_fallback_applied", from: "a/x", to: "b/y", role: "default", reason: "503" });
  assert.deepEqual(out.map((e) => [e.type, e.severity ?? e.text, e.title ?? ""]), [
    ["message", "working", ""],
    ["notice", "warning", "Rate limited"],
    ["notice", "warning", "Retrying after an error (attempt 2 of 3)"],
    ["notice", "warning", "Switched model: a/x to b/y"],
  ]);
  assert.equal(out[1].description, "provider");
  assert.equal(out[2].description, "overloaded");
});

test("usage is the context in use and the cost, written at most every two seconds and again when forced", () => {
  let t = 10_000;
  const { m, out } = mapper(() => t);
  m.reportUsage({ cost: 0.5, contextUsage: { tokens: 100, contextWindow: 1000 } });
  t += 500;
  m.reportUsage({ cost: 0.6, contextUsage: { tokens: 200, contextWindow: 1000 } });
  assert.deepEqual(out, [{ type: "usage", used: 100, size: 1000, costUsd: 0.5 }]);
  m.flushUsage();
  assert.deepEqual(out.at(-1), { type: "usage", used: 200, size: 1000, costUsd: 0.6 });
  m.flushUsage();
  assert.equal(out.length, 2, "nothing new, nothing written");
  m.reportUsage({ cost: 0, contextUsage: {} });
  assert.deepEqual(m.usage, { used: null, size: null, costUsd: null }, "a cost of nothing is not reported as 0");
});

test("text with NUL bytes is cleaned", () => {
  const { m, out } = mapper();
  m.push(delta("a\u0000b"));
  m.flushMessage(false);
  assert.equal(out[0].text, "ab");
});
