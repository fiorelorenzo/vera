import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryModel } from "./memory-model.mjs";
import { stubAws } from "../../providers/aws.fixture.mjs";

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
  assert.match(memoryModel(tenant({ kind: "subscription", service: "claude" }), { readCredential: () => null }).reason, /on a plan and no account of the memory role/);
  const missing = () => {
    throw new Error("no such file");
  };
  assert.match(memoryModel(tenant({ kind: "anthropic" }), { readCredential: missing }).reason, /an API key the memory gate is not given/);
});

// The cleanup's text must stay where the tenant put it: on Bedrock, merged by a Bedrock model, signed here with the instance role or the provider's `aws` credential.
test("the cleanup calls a Bedrock memory model with the instance role, with no credential file to read, and with the provider's credential when it names one", async () => {
  const role = { name: "vera-host", accessKeyId: "ASIAROLEROLEROLE02", secretAccessKey: "role-secret-access-key-for-the-test", sessionToken: "role-session-token-for-the-test" };
  const merges = { merges: [{ keep: "f1", drop: ["f2"] }] };
  const aws = stubAws({ role, converse: () => ({ output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "tooluse_1", name: "record_merges", input: merges } }] } }, stopReason: "tool_use", usage: { inputTokens: 9, outputTokens: 4 } }) });
  const bedrock = { kind: "bedrock", region: "eu-west-1" };
  const model = memoryModel(tenant(bedrock), { readCredential: () => assert.fail("an instance role has no file"), fetchImpl: aws.fetch, aws: { cache: new Map() } });
  const answer = await model.call({ system: "merge the duplicates", messages: [{ role: "user", content: "f1: Lorenzo uses Linear. f2: Lorenzo uses Linear." }], tools: [{ name: "record_merges", input_schema: { type: "object" } }], toolChoice: "record_merges", maxTokens: 500 });
  assert.deepEqual(answer.content, [{ type: "tool_use", id: "tooluse_1", name: "record_merges", input: merges }]);
  assert.equal(aws.calls.bedrock[0].modelId, "m1");
  assert.deepEqual(aws.calls.bedrock[0].body.toolConfig.toolChoice, { tool: { name: "record_merges" } });
  // A provider that names a credential the gate cannot read is a reason, as for an API key.
  const unreadable = () => {
    throw new Error("no such file");
  };
  assert.match(memoryModel(tenant({ ...bedrock, credential: "BEDROCK_AWS" }), { readCredential: unreadable }).reason, /the memory gate is not given/);
});
