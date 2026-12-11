// Proves `normalize()` reads the real content-part shape (librechat-data-provider's
// `Agents.ToolCallContent`: `{ type: "tool_call", tool_call: { name, args, output } }`, not a
// flat `{ type: "tool_call", name, ... }`) and the real token-accounting field path
// (`metadata.contextUsage.breakdown`, the one packages/core/tool-cost.mjs's header names as
// authoritative) - a plausible bug here (reading the flat shape, or `chars / 4`) would still
// "work" against an empty transcript and only surface grading a real tool-using reply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize } from "./transcript.mjs";

test("normalize extracts a tool call from the real nested tool_call shape", () => {
  const message = {
    content: [{ type: "tool_call", tool_call: { name: "web_search", args: { query: "x" }, output: "results" } }],
  };
  const { toolCalls } = normalize(message);
  assert.deepEqual(toolCalls, [{ name: "web_search", args: { query: "x" }, output: "results" }]);
});

test("normalize concatenates every text part into finalText, trimmed", () => {
  const message = { content: [{ type: "text", text: "The answer " }, { type: "text", text: "is 4." }] };
  assert.equal(normalize(message).finalText, "The answer is 4.");
});

test("normalize falls back to message.text when content[] carries no text part", () => {
  const message = { content: [{ type: "tool_call", tool_call: { name: "web_search" } }], text: "4" };
  assert.equal(normalize(message).finalText, "4");
});

test("normalize reads tokenCost from metadata.contextUsage.breakdown, null when absent", () => {
  const breakdown = { maxContextTokens: 200000, availableForMessages: 190000 };
  assert.deepEqual(normalize({ content: [], metadata: { contextUsage: { breakdown } } }).tokenCost, breakdown);
  assert.equal(normalize({ content: [] }).tokenCost, null);
});

test("normalize returns empty toolCalls/finalText for a message with no content array", () => {
  const result = normalize({});
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.finalText, "");
  assert.equal(result.tokenCost, null);
});
