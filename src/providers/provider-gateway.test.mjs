import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelGateway, modelGatewayFor, resolveModel, TRANSLATE_MAX_OUTPUT_TOKENS } from "./provider-gateway.mjs";
import { translationModelRef } from "./model-providers.mjs";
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

const ARGS = JSON.stringify({ text: "Ciao mondo" });
// What each kind answers with (`reply`, prose: a complete's answer) and, for a translation, the real shape of a forced call to
// `deliver_translation` (`call`), the wire form of that tool and of the forced choice (`wire`), and how the request carries the system prompt.
const KINDS = [
  { provider: ANTHROPIC, model: "claude-haiku-4-5", url: "https://api.anthropic.com/v1/messages", reply: { content: [{ type: "text", text: "Ciao mondo" }], stop_reason: "end_turn" }, call: { content: [{ type: "tool_use", id: "toolu_1", name: "deliver_translation", input: { text: "Ciao mondo" } }], stop_reason: "tool_use" }, wire: (b) => [b.tools[0].name, b.tool_choice], choice: { type: "tool", name: "deliver_translation" }, system: (b) => b.system },
  { provider: OPENAI, model: "gpt-5-mini", url: "https://api.openai.com/v1/responses", reply: { output: [{ type: "message", content: [{ type: "output_text", text: "Ciao mondo" }] }] }, call: { output: [{ type: "function_call", call_id: "call_1", name: "deliver_translation", arguments: ARGS }] }, wire: (b) => [b.tools[0].name, b.tool_choice], choice: { type: "function", name: "deliver_translation" }, system: (b) => b.instructions },
  { provider: GOOGLE, model: "gemini-2.5-flash", url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", reply: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Ciao mondo" }] } }] }, call: { candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "deliver_translation", args: { text: "Ciao mondo" } } }] } }] }, wire: (b) => [b.tools[0].functionDeclarations[0].name, b.toolConfig], choice: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["deliver_translation"] } }, system: (b) => b.systemInstruction.parts[0].text },
  { provider: COMPAT, model: "qwen-3", url: "https://llm.example.test/v1/chat/completions", reply: { choices: [{ finish_reason: "stop", message: { content: "Ciao mondo" } }] }, call: { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "deliver_translation", arguments: ARGS } }] } }] }, wire: (b) => [b.tools[0].function.name, b.tool_choice], choice: { type: "function", function: { name: "deliver_translation" } }, system: (b) => b.messages[0].content },
];

for (const { provider, model, url, call, wire, choice, system } of KINDS) {
  test(`translate through ${provider.kind}: the provider's own model and key`, async () => {
    const tenant = serviceTenant({ providers: [provider], model: `${provider.id}/${model}` });
    const f = fakeFetch({ body: call });
    const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f });
    assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it-IT" }), { text: "Ciao mondo" });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, url);
    assert.deepEqual(wire(f.calls[0].body), ["deliver_translation", choice], "the request carries the tool and forces it");
    assert.match(system(f.calls[0].body), /Translate the user's message into Italian\./);
    assert.match(JSON.stringify(f.calls[0].body), new RegExp(`"(?:model|max_tokens|max_output_tokens|maxOutputTokens)":(?:"${model}"|${TRANSLATE_MAX_OUTPUT_TOKENS})`));
    assert.match(JSON.stringify(f.calls[0].headers), new RegExp(`key-${provider.kind === "openai-compatible" ? "local" : provider.kind}`));
  });
}

test("the translation model is the translation service's, else the titles service's", async () => {
  const both = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5", translation: "openai/gpt-5-mini" });
  assert.equal(translationModelRef(both), "openai/gpt-5-mini");
  const f = fakeFetch({ body: KINDS[1].call });
  assert.deepEqual(await createModelGateway(both, { readCredential, fetchImpl: f }).translate({ text: "Hi", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(f.calls[0].body.model, "gpt-5-mini");

  const titles = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5" });
  assert.equal(translationModelRef(titles), "anthropic/claude-sonnet-5");
  const g = fakeFetch({ body: KINDS[0].call });
  assert.deepEqual(await createModelGateway(titles, { readCredential, fetchImpl: g }).translate({ text: "Hi", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(g.calls[0].body.model, "claude-sonnet-5");
});

test("translate keeps its contract: nothing to translate or English is not sent, a failure or a cut answer is the original, a refused key is said once", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-haiku-4-5" });
  const quiet = fakeFetch({ body: KINDS[0].call });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: quiet });
  assert.deepEqual(await gateway.translate({ text: "   ", targetLocale: "it" }), { text: "   " });
  assert.deepEqual(await gateway.translate({ text: "Hello", targetLocale: "en-GB" }), { text: "Hello" });
  assert.deepEqual(await gateway.translate({ text: "Hello" }), { text: "Hello" });
  assert.equal(quiet.calls.length, 0);

  const cut = fakeFetch({ body: { content: [{ type: "tool_use", id: "toolu_1", name: "deliver_translation", input: { text: "Ciao a met" } }], stop_reason: "max_tokens" } });
  assert.deepEqual(await createModelGateway(tenant, { readCredential, fetchImpl: cut }).translate({ text: "Hello there", targetLocale: "it" }), { text: "Hello there" });

  const errors = [];
  const original = console.error;
  console.error = (message) => errors.push(message);
  try {
    const refused = createModelGateway(tenant, { readCredential, fetchImpl: fakeFetch({ status: 401, body: { error: "bad key" } }) });
    for (let i = 0; i < 3; i += 1) assert.deepEqual(await refused.translate({ text: "Hello", targetLocale: "it" }), { text: "Hello" });
    const down = createModelGateway(tenant, { readCredential, fetchImpl: async () => { throw new Error("ECONNRESET"); } });
    assert.deepEqual(await down.translate({ text: "Hello", targetLocale: "it" }), { text: "Hello" });
    const noKey = createModelGateway(tenant, { readCredential: () => { throw new Error("credential ANTHROPIC_API_KEY cannot be read at /x (ENOENT)"); }, fetchImpl: quiet });
    assert.deepEqual(await noKey.translate({ text: "Hello", targetLocale: "it" }), { text: "Hello" });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 2, "the refused key once (not three times), the missing key once, the network failure not at all");
  assert.match(errors[0], /answered 401/);
  assert.match(errors[1], /ANTHROPIC_API_KEY cannot be read/);
});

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
  await assert.rejects(() => gateway.complete({ service: "research", messages: [{ role: "user", content: "x" }] }), (err) => err.name === "ServiceUnavailableError" && err.code === "no_model" && /models\.services\.research\.model/.test(err.message));
});

test("each service is routed to its own model: translation and skills sit on different providers", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5", translation: "openai/gpt-5-mini", skills: "anthropic/claude-sonnet-5" });
  const f = fakeFetch({ body: KINDS[1].call }, { body: KINDS[0].reply });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f });
  assert.deepEqual(await gateway.translate({ text: "Hi", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(f.calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal(f.calls[0].body.model, "gpt-5-mini");
  await gateway.complete({ service: "skills", messages: [{ role: "user", content: "x" }] });
  assert.equal(f.calls[1].url, "https://api.anthropic.com/v1/messages");
  assert.equal(f.calls[1].body.model, "claude-sonnet-5");
});

test("a service with no model keeps the original text (said once) and its complete throws", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-haiku-4-5", translation: false });
  const none = fakeFetch({ body: {} });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: none });
  const errors = [];
  const original = console.error;
  console.error = (message) => errors.push(message);
  try {
    for (let i = 0; i < 2; i += 1) assert.deepEqual(await gateway.translate({ text: "Hi", targetLocale: "it" }), { text: "Hi" });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /models\.services\.translation\.model/);
  assert.equal(none.calls.length, 0);
});

test("a provider a service cannot call (vertex) is refused with the reason: no silent fallback", async () => {
  const tenant = serviceTenant({ providers: [VERTEX], model: "vertex/claude-haiku-4-5", skills: "vertex/claude-haiku-4-5" });
  const none = fakeFetch({ body: {} });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: none });
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await gateway.translate({ text: "Hi", targetLocale: "it" }), { text: "Hi" });
  } finally {
    console.error = quiet;
  }
  await assert.rejects(() => gateway.complete({ service: "skills", messages: [{ role: "user", content: "x" }] }), (err) => err.code === "unreachable_kind" && /vertex/.test(err.message));
  assert.equal(none.calls.length, 0);
});

test("a Bedrock-only tenant: the skills learner's completion and a translation go to Bedrock's Converse API, signed with the instance role, and to nobody else", async () => {
  const haiku = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
  const role = { name: "vera-host", accessKeyId: "ASIAROLEROLEROLE01", secretAccessKey: "role-secret-access-key-for-the-test", sessionToken: "role-session-token-for-the-test" };
  const aws = stubAws({
    role,
    converse: ({ body }) =>
      body.toolConfig?.toolChoice
        ? { output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "tooluse_1", name: "deliver_translation", input: { text: "Ciao mondo" } } }] } }, stopReason: "tool_use", usage: { inputTokens: 7, outputTokens: 3 } }
        : { output: { message: { role: "assistant", content: [{ text: "reflection done" }] } }, stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } },
  });
  const tenant = serviceTenant({ providers: [BEDROCK], model: `bedrock/${haiku}`, skills: `bedrock/${haiku}` });
  const gateway = createModelGateway(tenant, { readCredential: () => assert.fail("an instance role reads no credential"), fetchImpl: aws.fetch, aws: { cache: new Map() } });
  assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it-IT" }), { text: "Ciao mondo" });
  const done = await gateway.complete({ service: "skills", system: "reflect", messages: [{ role: "user", content: "what did we learn" }] });
  assert.deepEqual(done.content, [{ type: "text", text: "reflection done" }]);
  assert.deepEqual(aws.calls.bedrock.map((call) => call.modelId), [haiku, haiku]);
  assert.equal(aws.calls.bedrock[0].body.toolConfig.toolChoice.tool.name, "deliver_translation");
  assert.match(aws.calls.bedrock[0].body.system[0].text, /Translate the user's message into Italian\./);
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

test("translate through a Claude plan: Anthropic Messages at the proxy, its client key, and the model named <account prefix>/<model id>", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", translation: "claude-plan/claude-haiku-4-5" });
  const f = fakeFetch({ body: KINDS[0].call });
  const asked = [];
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(["a0123456789abcdef01234567"], asked) });
  assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(f.calls[0].url, `${PROXY}/v1/messages`);
  assert.equal(f.calls[0].headers["x-api-key"], "proxy-client-key");
  assert.equal(f.calls[0].body.model, "a0123456789abcdef01234567/claude-haiku-4-5");
  assert.match(f.calls[0].body.system, /Translate the user's message into Italian\./);
  assert.deepEqual([f.calls[0].body.tools[0].name, f.calls[0].body.tool_choice], ["deliver_translation", { type: "tool", name: "deliver_translation" }]);
  assert.deepEqual(asked, ["translation"], "the accounts asked for are the translation service's");
});

test("translate through a ChatGPT plan: Chat Completions at the proxy, a Bearer client key, and the prefixed model", async () => {
  const tenant = serviceTenant({ providers: [CHATGPT_PLAN], model: "chatgpt-plan/gpt-5-codex" });
  const f = fakeFetch({ body: KINDS[3].call });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(["aabcdefabcdefabcdefabcdef"]) });
  assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(f.calls[0].url, `${PROXY}/v1/chat/completions`);
  assert.equal(f.calls[0].headers.authorization, "Bearer proxy-client-key");
  assert.equal(f.calls[0].body.model, "aabcdefabcdefabcdefabcdef/gpt-5-codex");
  assert.equal(f.calls[0].body.messages[0].role, "system");
  assert.deepEqual([f.calls[0].body.tools[0].function.name, f.calls[0].body.tool_choice], ["deliver_translation", { type: "function", function: { name: "deliver_translation" } }]);
});

test("a Claude plan that answers in prose (a text block, no call to deliver_translation) leaves the original text untouched", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", translation: "claude-plan/claude-haiku-4-5" });
  const prose = fakeFetch({ body: { content: [{ type: "text", text: "Sure! Here is a summary of the report you sent." }], stop_reason: "end_turn" } });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: prose, subscriptionFor: plan(["a0123456789abcdef01234567"]) });
  assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it" }), { text: "Hello world" });
  assert.equal(prose.calls.length, 1);
  assert.equal(prose.calls[0].body.tool_choice.name, "deliver_translation");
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

test("a service whose model is on a plan with no account given to it fails closed with the reason: translate keeps the text (said once), complete throws, no request is made", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", skills: "claude-plan/claude-sonnet-4-6" });
  const refusal = new ServiceUnavailableError('no Claude account is given to the "translation" service: give it one in Settings, Models and accounts, or choose a model on an API key', "no_account");
  const f = fakeFetch({ body: KINDS[0].call });
  const gateway = createModelGateway(tenant, { readCredential, fetchImpl: f, subscriptionFor: plan(refusal) });
  const errors = [];
  const original = console.error;
  console.error = (message) => errors.push(message);
  try {
    for (let i = 0; i < 3; i += 1) assert.deepEqual(await gateway.translate({ text: "Hello", targetLocale: "it" }), { text: "Hello" });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /no Claude account is given to the "translation" service/);
  await assert.rejects(() => gateway.complete({ service: "skills", messages: [{ role: "user", content: "x" }] }), (err) => err === refusal);
  assert.equal(f.calls.length, 0, "nothing is sent when no account is given");
});

test("modelGatewayFor: translation reaches the provider with a key typed in Settings (encrypted), built once per tenant", async (t) => {
  const { writeVaultCredential, credentialAad } = await import("../secrets/vault.mjs");
  const clients = mkdtempSync(join(tmpdir(), "provider-gateway-clients-"));
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-haiku-4-5" });
  mkdirSync(join(clients, tenant.id), { recursive: true });
  writeVaultCredential(join(clients, tenant.id, "anthropic.key"), "sk-typed-in-settings", { aad: credentialAad(tenant.id, "ANTHROPIC_API_KEY") });
  const saved = { clients: process.env.VERA_CLIENTS_DIR, fetch: globalThis.fetch };
  process.env.VERA_CLIENTS_DIR = clients;
  const f = fakeFetch({ body: KINDS[0].call });
  globalThis.fetch = f;
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.clients === undefined) delete process.env.VERA_CLIENTS_DIR;
    else process.env.VERA_CLIENTS_DIR = saved.clients;
  });
  const gateway = modelGatewayFor(tenant);
  assert.deepEqual(await gateway.translate({ text: "Hello world", targetLocale: "it" }), { text: "Ciao mondo" });
  assert.equal(f.calls[0].headers["x-api-key"], "sk-typed-in-settings");
  assert.equal(modelGatewayFor(tenant), gateway, "built once per tenant");

  // A key that is not provisioned yet: the original text, never a throw.
  writeFileSync(join(clients, tenant.id, "anthropic.key"), "");
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await modelGatewayFor(tenant).translate({ text: "Hello world", targetLocale: "it" }), { text: "Hello world" });
  } finally {
    console.error = quiet;
  }
});
