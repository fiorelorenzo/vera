import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelGateway, modelGatewayFor, resolveModel } from "./provider-gateway.mjs";
import { ANTHROPIC, BEDROCK, CHATGPT_PLAN, CLAUDE_PLAN, COMPAT, GOOGLE, OPENAI, VERTEX, serviceTenant } from "../tenant/tenant-service-models.fixture.mjs";
import { ServiceUnavailableError } from "./service-subscription.mjs";
import { stubAws } from "./aws.fixture.mjs";

// The vault key of the integration test is created under a scratch config home, never the real one.
process.env.VERA_CONFIG_HOME = mkdtempSync(join(tmpdir(), "provider-gateway-config-home-"));

const KEYS = { ANTHROPIC_API_KEY: "key-anthropic", OPENAI_API_KEY: "key-openai", GOOGLE_KEY: "key-google", LOCAL_LLM_KEY: "key-local" };
const readCredential = (name) => {
  if (!(name in KEYS)) throw new Error(`credential ${name} cannot be read`);
  return KEYS[name];
};

function fakeFetch(...replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body, text: async () => JSON.stringify(reply.body) };
  };
  return Object.assign(fn, { calls });
}

const ASK = [{ role: "user", content: "Hello world" }];
const learn = (gateway) => gateway.complete({ service: "skills", system: "reflect", messages: ASK });
const text = (words) => ({ content: [{ type: "text", text: words }], stop_reason: "end_turn" });
// What each kind answers with, and how the request carries the system prompt.
const KINDS = [
  { provider: ANTHROPIC, model: "claude-haiku-4-5", url: "https://api.anthropic.com/v1/messages", reply: text("done"), system: (b) => b.system },
  { provider: OPENAI, model: "gpt-5-mini", url: "https://api.openai.com/v1/responses", reply: { output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] }, system: (b) => b.instructions },
  { provider: GOOGLE, model: "gemini-2.5-flash", url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", reply: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "done" }] } }] }, system: (b) => b.systemInstruction.parts[0].text },
  { provider: COMPAT, model: "qwen-3", url: "https://llm.example.test/v1/chat/completions", reply: { choices: [{ finish_reason: "stop", message: { content: "done" } }] }, system: (b) => b.messages[0].content },
];

for (const { provider, model, url, reply, system } of KINDS) {
  test(`complete through ${provider.kind}: the provider's own model and key`, async () => {
    const tenant = serviceTenant({ providers: [provider], model: `${provider.id}/${model}`, skills: `${provider.id}/${model}` });
    const f = fakeFetch({ body: reply });
    const out = await learn(createModelGateway(tenant, { readCredential, fetchImpl: f }));
    assert.deepEqual(out.content, [{ type: "text", text: "done" }]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, url);
    assert.equal(system(f.calls[0].body), "reflect");
    assert.match(url + JSON.stringify(f.calls[0].body), new RegExp(model));
    assert.match(JSON.stringify(f.calls[0].headers), new RegExp(`key-${provider.kind === "openai-compatible" ? "local" : provider.kind}`));
  });
}

test("complete routes by the service named: its model, on the provider that lists it, never the caller's own model name", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5", skills: "openai/gpt-5" });
  assert.deepEqual(resolveModel(tenant, "openai/gpt-5"), { provider: tenant.models.providers[1], modelId: "gpt-5" });
  assert.equal(resolveModel(tenant, "gpt-5"), null, "a model is a reference; a bare id is no longer guessed");
  assert.equal(resolveModel(tenant, "openai/gpt-9"), null);

  const f = fakeFetch({ body: { output: [{ type: "message", content: [{ type: "output_text", text: "via openai" }] }], usage: { input_tokens: 4, output_tokens: 2 } } });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f });
  const out = await gateway.complete({ service: "skills", model: "ignored/anything", system: "s", messages: [{ role: "user", content: "x" }], maxTokens: 9 });
  assert.deepEqual(out.content, [{ type: "text", text: "via openai" }]);
  assert.deepEqual(out.usage, { inputTokens: 4, outputTokens: 2 });
  assert.equal(f.calls[0].body.model, "gpt-5");

  await assert.rejects(() => gateway.complete({ messages: [{ role: "user", content: "x" }] }), /service/);
  await assert.rejects(() => gateway.complete({ service: "nap", messages: [{ role: "user", content: "x" }] }), (err) => err.name === "ServiceUnavailableError" && err.code === "unknown_service");
  await assert.rejects(() => gateway.complete({ service: "summaries", messages: [{ role: "user", content: "x" }] }), (err) => err.name === "ServiceUnavailableError" && err.code === "no_model" && /models\.services\.summaries\.model/.test(err.message));
});

test("each service is routed to its own model: the learner and research sit on different providers", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5", research: "openai/gpt-5-mini", skills: "anthropic/claude-sonnet-5" });
  const f = fakeFetch({ body: KINDS[1].reply }, { body: KINDS[0].reply });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f });
  await gateway.complete({ service: "research", messages: ASK });
  assert.equal(f.calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal(f.calls[0].body.model, "gpt-5-mini");
  await learn(gateway);
  assert.equal(f.calls[1].url, "https://api.anthropic.com/v1/messages");
  assert.equal(f.calls[1].body.model, "claude-sonnet-5");
});

test("a provider a service cannot call (vertex) is refused with the reason: no silent fallback", async () => {
  const tenant = serviceTenant({ providers: [VERTEX], model: "vertex/claude-haiku-4-5", skills: "vertex/claude-haiku-4-5" });
  const none = fakeFetch({ body: {} });
  await assert.rejects(() => learn(createModelGateway(tenant, { readCredential, fetchImpl: none })), (err) => err.code === "unreachable_kind" && /vertex/.test(err.message));
  assert.equal(none.calls.length, 0);
});

test("a Bedrock-only tenant: the learner's completion goes to Bedrock's Converse API, signed with the instance role, and to nobody else", async () => {
  const haiku = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
  const role = { name: "vera-host", accessKeyId: "ASIAROLEROLEROLE01", secretAccessKey: "role-secret-access-key-for-the-test", sessionToken: "role-session-token-for-the-test" };
  const aws = stubAws({ role, converse: () => ({ output: { message: { role: "assistant", content: [{ text: "reflection done" }] } }, stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } }) });
  const tenant = serviceTenant({ providers: [BEDROCK], model: `bedrock/${haiku}`, skills: `bedrock/${haiku}` });
  const gateway = createModelGateway(tenant, { readCredential: () => assert.fail("an instance role reads no credential"), fetchImpl: aws.fetch, aws: { cache: new Map() } });
  const done = await learn(gateway);
  await learn(gateway);
  assert.deepEqual(done.content, [{ type: "text", text: "reflection done" }]);
  assert.deepEqual(aws.calls.bedrock.map((call) => call.modelId), [haiku, haiku]);
  assert.equal(aws.calls.bedrock[0].body.system[0].text, "reflect");
  assert.equal(aws.calls.imds.length, 3, "the role is read once for both calls");
});

// ---- a plan, through the proxy, with the accounts given to the calling service ------------------------------------------

const PROXY = "http://127.0.0.1:8331";
/** The way in `createServiceSubscription` gives, with the accounts (prefixes) a test names; `ask` records which service asked. */
function plan(prefixes, ask = []) {
  return (serviceId) => {
    ask.push(serviceId);
    return {
      url: PROXY,
      apiKey: () => "proxy-client-key",
      prefixes: async () => {
        if (prefixes instanceof Error) throw prefixes;
        return prefixes;
      },
    };
  };
}

test("complete through a Claude plan: Anthropic Messages at the proxy, its client key, and the model named <account prefix>/<model id>", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", skills: "claude-plan/claude-haiku-4-5" });
  const f = fakeFetch({ body: KINDS[0].reply });
  const asked = [];
  await learn(createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(["a0123456789abcdef01234567"], asked) }));
  assert.equal(f.calls[0].url, `${PROXY}/v1/messages`);
  assert.equal(f.calls[0].headers["x-api-key"], "proxy-client-key");
  assert.equal(f.calls[0].body.model, "a0123456789abcdef01234567/claude-haiku-4-5");
  assert.deepEqual(asked, ["skills"], "the accounts asked for are the learner's");
});

test("complete through a ChatGPT plan: Chat Completions at the proxy, a Bearer client key, and the prefixed model", async () => {
  const tenant = serviceTenant({ providers: [CHATGPT_PLAN], model: "chatgpt-plan/gpt-5-codex", skills: "chatgpt-plan/gpt-5-codex" });
  const f = fakeFetch({ body: KINDS[3].reply });
  await learn(createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(["aabcdefabcdefabcdefabcdef"]) }));
  assert.equal(f.calls[0].url, `${PROXY}/v1/chat/completions`);
  assert.equal(f.calls[0].headers.authorization, "Bearer proxy-client-key");
  assert.equal(f.calls[0].body.model, "aabcdefabcdefabcdefabcdef/gpt-5-codex");
  assert.equal(f.calls[0].body.messages[0].role, "system");
});

test("the learner's complete on a plan is the skills service's: its accounts, in order, the next one when one is at its limit", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", skills: "claude-plan/claude-sonnet-4-6" });
  const f = fakeFetch({ status: 429, body: { error: "rate limited a-first" } }, { body: { content: [{ type: "text", text: "learned" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } } });
  const asked = [];
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(["a-first", "a-second"], asked) });
  const out = await gateway.complete({ service: "skills", system: "s", messages: [{ role: "user", content: "x" }] });
  assert.deepEqual(out.content, [{ type: "text", text: "learned" }]);
  assert.deepEqual(f.calls.map((call) => call.body.model), ["a-first/claude-sonnet-4-6", "a-second/claude-sonnet-4-6"]);
  assert.deepEqual(asked, ["skills"]);

  // Every account at its limit: the last answer, its detail scrubbed of the prefix and the key.
  const all = fakeFetch({ status: 429, body: { error: "limit for a-first and proxy-client-key" } });
  await assert.rejects(
    () => createModelGateway(tenant, { readCredential, fetchImpl: all, subscriptionFor: plan(["a-first", "a-second"]) }).complete({ service: "skills", messages: [{ role: "user", content: "x" }] }),
    (err) => err.name === "ProviderCallError" && err.status === 429 && !/a-first|a-second|proxy-client-key/.test(err.message),
  );
});

test("a service whose model is on a plan with no account given to it fails closed with the reason: complete throws, no request is made", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", skills: "claude-plan/claude-sonnet-4-6" });
  const refusal = new ServiceUnavailableError('no Claude account is given to the "skills" service: give it one in Settings, Models and accounts, or choose a model on an API key', "no_account");
  const f = fakeFetch({ body: KINDS[0].reply });
  await assert.rejects(() => learn(createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(refusal) })), (err) => err === refusal);
  assert.equal(f.calls.length, 0, "nothing is sent when no account is given");
});

test("modelGatewayFor: a service reaches the provider with a key typed in Settings (encrypted), built once per tenant", async (t) => {
  const { writeVaultCredential, credentialAad } = await import("../secrets/vault.mjs");
  const clients = mkdtempSync(join(tmpdir(), "provider-gateway-clients-"));
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-haiku-4-5", skills: "anthropic/claude-haiku-4-5" });
  mkdirSync(join(clients, tenant.id), { recursive: true });
  writeVaultCredential(join(clients, tenant.id, "anthropic.key"), "sk-typed-in-settings", { aad: credentialAad(tenant.id, "ANTHROPIC_API_KEY") });
  const saved = { clients: process.env.VERA_CLIENTS_DIR, fetch: globalThis.fetch };
  process.env.VERA_CLIENTS_DIR = clients;
  const f = fakeFetch({ body: KINDS[0].reply });
  globalThis.fetch = f;
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.clients === undefined) delete process.env.VERA_CLIENTS_DIR;
    else process.env.VERA_CLIENTS_DIR = saved.clients;
  });
  const gateway = modelGatewayFor(tenant);
  await learn(gateway);
  assert.equal(f.calls[0].headers["x-api-key"], "sk-typed-in-settings");
  assert.equal(modelGatewayFor(tenant), gateway, "built once per tenant");
});
