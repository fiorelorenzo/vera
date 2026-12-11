import { test } from "node:test";
import assert from "node:assert/strict";
import { SubagentMapper, messageText, resultOf } from "./subagent-events.mjs";

const lifecycle = (payload) => ({ type: "subagent_lifecycle", payload: { agentSource: "bundled", index: 0, ...payload } });
const progress = (id, p = {}, outer = {}) => ({ type: "subagent_progress", payload: { index: 0, agent: "explore", agentSource: "bundled", task: "Do work", ...outer, progress: { index: 0, id, agent: "explore", agentSource: "bundled", status: "running", task: "Do work", recentTools: [], recentOutput: [], toolCount: 0, requests: 1, tokens: 0, cost: 0, durationMs: 0, ...p } } });

function mapper(readResult, clock = { t: 0 }) {
  const out = [];
  const m = new SubagentMapper((type, fields) => out.push({ type, ...fields }), { readResult, now: () => clock.t });
  return { m, out, clock };
}

test("a progress line is written when it says something new and at most once a second per sub-agent; the newest state still goes out", async () => {
  const { m, out, clock } = mapper();
  m.push(lifecycle({ id: "a", agent: "explore", description: "Map", status: "started" }));
  m.push(progress("a", { currentTool: "grep", currentToolArgs: "router", toolCount: 1, cost: 0.01, tokens: 10 }));
  assert.deepEqual(out.map((e) => [e.status, e.tool]), [["running", undefined], ["running", "grep: router"]], "the first report is not held back by the start");
  m.push(progress("a", { currentTool: "grep", currentToolArgs: "router", toolCount: 1, cost: 0.02 }));
  assert.equal(out.length, 2, "nothing new, nothing written (the cost rides on the next line)");
  clock.t = 200;
  m.push(progress("a", { currentTool: "read", currentToolArgs: "a.mjs", toolCount: 2, cost: 0.03 }));
  assert.equal(out.length, 2, "too soon after the last line");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(out.length, 3, "the newest state goes out when the bound allows");
  assert.deepEqual([out[2].tool, out[2].toolCount, out[2].costUsd], ["read: a.mjs", 2, 0.03]);
  m.abandon();
});

test("the line that says a sub-agent ended carries its result, read from its transcript, and the last numbers it reported", async () => {
  const { m, out } = mapper(async (id) => `result of ${id}`);
  m.push(lifecycle({ id: "a", status: "started", parentToolCallId: "call-1" }));
  m.push(progress("a", { toolCount: 4, tokens: 900, cost: 0.5, durationMs: 7000, description: "Map the routes", lastIntent: "Reading routes" }));
  m.push(lifecycle({ id: "a", status: "completed" }));
  await m.settle();
  const ended = out.at(-1);
  assert.deepEqual([ended.status, ended.result, ended.costUsd, ended.tokens, ended.durationMs, ended.toolCount, ended.parentToolCallId, ended.description], ["completed", "result of a", 0.5, 900, 7000, 4, "call-1", "Map the routes"]);
  m.push(progress("a", { toolCount: 9 }));
  m.push(lifecycle({ id: "a", status: "failed" }));
  await m.settle();
  assert.equal(out.length, 3, "an ended sub-agent says nothing more");
});

test("a transcript that cannot be read does not hold the end back: it is reported without a result", async () => {
  const { m, out } = mapper(async () => { throw new Error("no transcript"); });
  m.push(lifecycle({ id: "a", status: "started" }));
  m.push(lifecycle({ id: "a", status: "failed" }));
  await m.settle();
  assert.deepEqual([out.at(-1).status, out.at(-1).result], ["failed", undefined]);
});

test("a sub-agent that never says it ended is closed as aborted when the run does", () => {
  const { m, out } = mapper();
  m.push(lifecycle({ id: "a", status: "started" }));
  m.push(lifecycle({ id: "b", status: "started" }));
  m.push(lifecycle({ id: "b", status: "aborted" }));
  m.abandon();
  assert.deepEqual(out.filter((e) => e.id === "a").map((e) => e.status), ["running", "aborted"]);
});

test("the text a sub-agent ended with is its last message that said anything", () => {
  const transcript = { messages: [{ role: "user", content: "task" }, { role: "assistant", content: [{ type: "text", text: "Found 12 routes." }, { type: "toolCall", name: "yield" }] }, { role: "assistant", content: [{ type: "toolCall", name: "read" }] }, { role: "toolResult", content: "x" }] };
  assert.equal(resultOf(transcript), "Found 12 routes.");
  assert.equal(resultOf({ messages: [] }), null);
  assert.equal(messageText({ content: "plain" }), "plain");
  assert.equal(resultOf({ messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(7000) }] }] }).length, 6001, "bounded, and says so with an ellipsis");
});

test("a frame of another kind or one with no id is ignored", () => {
  const { m, out } = mapper();
  m.push({ type: "subagent_event", payload: { id: "a", event: {} } });
  m.push(lifecycle({ status: "started" }));
  m.push({ type: "subagent_progress", payload: { progress: {} } });
  assert.deepEqual(out, []);
});
