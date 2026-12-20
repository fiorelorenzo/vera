import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryModel } from "./memory-model.mjs";

const tenant = (provider) => ({ id: "t", models: { providers: [{ id: "p", label: "P", models: [{ id: "m1", label: "m1" }], ...provider }], routing: { chat: "p/m1", memoryAgent: "p/m1" } }, credentials: { ANTHROPIC_API_KEY: "a.secret" } });

test("the cleanup calls the memory model chosen in Settings with its provider's key, the model id set for it", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ content: [{ type: "tool_use", name: "record_merges", input: { merges: [] } }], stop_reason: "tool_use", usage: {} }), { status: 200 });
  };
  const model = memoryModel(tenant({ kind: "anthropic" }), { readCredential: (name) => (name === "ANTHROPIC_API_KEY" ? "sk-ant-x" : null), fetchImpl });
  const answer = await model.call({ system: "s", messages: [{ role: "user", content: "q" }], tools: [{ name: "record_merges", input_schema: { type: "object" } }], toolChoice: "record_merges", maxTokens: 100 });
  assert.equal(answer.stopReason, "tool_use");
  assert.equal(sent[0].body.model, "m1");
  assert.deepEqual(sent[0].body.tool_choice, { type: "tool", name: "record_merges" });
  assert.equal(sent[0].headers["x-api-key"], "sk-ant-x");
});

test("a memory model the cleanup cannot call is a reason, never a guess: no model, a provider kind with no adapter, a plan with no account reachable, a key the gate is not given", () => {
  assert.match(memoryModel({ id: "t", models: { providers: [], routing: {} } }, { readCredential: () => null }).reason, /no memory model is set/);
  assert.match(memoryModel(tenant({ kind: "vertex" }), { readCredential: () => null }).reason, /vertex provider, which the cleanup cannot call/);
  assert.match(memoryModel(tenant({ kind: "bedrock", region: "eu-west-1" }), { readCredential: () => null }).reason, /bedrock provider, which memory cannot use until Hindsight runs on Bedrock \(LOR-1478\)/);
  assert.match(memoryModel(tenant({ kind: "subscription", service: "claude" }), { readCredential: () => null }).reason, /on a plan and no account of the memory role/);
  const missing = () => {
    throw new Error("no such file");
  };
  assert.match(memoryModel(tenant({ kind: "anthropic" }), { readCredential: missing }).reason, /an API key the memory gate is not given/);
});
