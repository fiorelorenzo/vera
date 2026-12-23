import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderCallError, ProviderUnreachableError, createProviderClient } from "./provider-client.mjs";

const KEYS = { KEY: "sk-secret-key" };
const readCredential = (name) => {
  if (!(name in KEYS)) throw new Error(`no credential ${name}`);
  return KEYS[name];
};

/** A fetch that records every call and answers the next of `replies` (the last one repeats). */
function fakeFetch(...replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    const ok = reply.status === undefined || reply.status < 400;
    return { ok, status: reply.status ?? 200, json: async () => reply.body, text: async () => (typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)) };
  };
  return Object.assign(fn, { calls });
}

const client = (kind, fetchImpl, extra = {}) => createProviderClient({ provider: { id: `p-${kind}`, kind, credential: "KEY", ...extra }, readCredential, fetchImpl });
const ASK = [{ role: "user", content: "hi" }];
const TOOL = { name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };
// One tool round: the model called the tool, the caller answered it.
const TOOL_ROUND = [
  { role: "user", content: "read it" },
  { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "hello" }] },
];

test("anthropic: the key goes as x-api-key, a tool_use comes back as a block, usage is read", async () => {
  const f = fakeFetch({ body: { content: [{ type: "text", text: "Ok" }, { type: "tool_use", id: "t1", name: "read_file", input: { path: "x" } }], stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 2 } } });
  const out = await client("anthropic", f).call({ model: "claude-x", system: "be brief", messages: ASK, tools: [TOOL], maxTokens: 100 });
  assert.equal(f.calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(f.calls[0].headers["x-api-key"], "sk-secret-key");
  assert.equal(f.calls[0].headers.authorization, undefined);
  assert.deepEqual(f.calls[0].body, { model: "claude-x", max_tokens: 100, system: "be brief", messages: ASK, tools: [TOOL] });
  assert.deepEqual(out.content, [{ type: "text", text: "Ok" }, { type: "tool_use", id: "t1", name: "read_file", input: { path: "x" } }]);
  assert.equal(out.stopReason, "tool_use");
  assert.deepEqual(out.usage, { inputTokens: 5, outputTokens: 2 });
});

test("anthropic native web search: the server tool is added, citations and results become sources, other schemes are dropped", async () => {
  const f = fakeFetch({
    body: {
      content: [
        { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
        { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a.example.com/1", title: "A" }, { type: "web_search_result", url: "javascript:alert(1)", title: "bad" }] },
        { type: "text", text: "Answer", citations: [{ type: "web_search_result_location", url: "https://b.example.com/2", title: "B" }, { type: "web_search_result_location", url: "https://a.example.com/1", title: "A again" }] },
      ],
      stop_reason: "end_turn",
    },
  });
  const out = await client("anthropic", f).call({ model: "m", messages: ASK, webSearch: { maxUses: 2 } });
  assert.deepEqual(f.calls[0].body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }]);
  assert.deepEqual(out.sources, [{ url: "https://a.example.com/1", title: "A" }, { url: "https://b.example.com/2", title: "B" }]);
  assert.equal(out.searches, 1);
  assert.deepEqual(out.content, [{ type: "text", text: "Answer" }]);
});

test("anthropic pause_turn: Vera's own blocks are sent back to continue, a bounded number of times", async () => {
  const paused = { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }], stop_reason: "pause_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  const done = { content: [{ type: "text", text: "Done" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } };
  const f = fakeFetch({ body: paused }, { body: done });
  const out = await client("anthropic", f).call({ model: "m", messages: ASK, webSearch: {} });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].body.messages.at(-1), { role: "assistant", content: paused.content });
  assert.equal(out.stopReason, "end_turn");
  assert.deepEqual(out.usage, { inputTokens: 3, outputTokens: 4 });

  const endless = fakeFetch({ body: paused });
  const stuck = await client("anthropic", endless).call({ model: "m", messages: ASK, webSearch: {} });
  assert.equal(endless.calls.length, 4, "the first call and three continuations");
  assert.equal(stuck.stopReason, "pause_turn");
});

test("openai: the Responses API, with instructions, function items for a tool round and web_search", async () => {
  const f = fakeFetch({
    body: {
      status: "completed",
      output: [
        { type: "web_search_call", id: "ws1", status: "completed" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello", annotations: [{ type: "url_citation", url: "https://c.example.com", title: "C", start_index: 0, end_index: 5 }] }] },
        { type: "function_call", call_id: "call_9", name: "read_file", arguments: '{"path":"z"}' },
      ],
      usage: { input_tokens: 7, output_tokens: 4 },
    },
  });
  const out = await client("openai", f).call({ model: "gpt-x", system: "sys", messages: TOOL_ROUND, tools: [TOOL], maxTokens: 50 });
  assert.equal(f.calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal(f.calls[0].headers.authorization, "Bearer sk-secret-key");
  const body = f.calls[0].body;
  assert.equal(body.instructions, "sys");
  assert.equal(body.max_output_tokens, 50);
  assert.equal(body.store, false);
  assert.deepEqual(body.input, [
    { role: "user", content: "read it" },
    { role: "assistant", content: "Reading." },
    { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' },
    { type: "function_call_output", call_id: "call_1", output: "hello" },
  ]);
  assert.deepEqual(body.tools, [{ type: "function", name: "read_file", description: "Read a file", parameters: TOOL.input_schema }]);
  assert.deepEqual(out.content, [{ type: "text", text: "Hello" }, { type: "tool_use", id: "call_9", name: "read_file", input: { path: "z" } }]);
  assert.equal(out.stopReason, "tool_use");
  assert.deepEqual(out.sources, [{ url: "https://c.example.com", title: "C" }]);
  assert.equal(out.searches, 1);

  const cut = fakeFetch({ body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "Half" }] }] } });
  assert.equal((await client("openai", cut).call({ model: "m", messages: ASK })).stopReason, "max_tokens");
  const search = fakeFetch({ body: { output: [] } });
  await client("openai", search).call({ model: "m", messages: ASK, webSearch: {} });
  assert.deepEqual(search.calls[0].body.tools, [{ type: "web_search" }]);
});

test("openai-compatible: Chat Completions at the provider's baseURL, tool results as tool messages", async () => {
  const f = fakeFetch({ body: { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c7", type: "function", function: { name: "read_file", arguments: '{"path":"q"}' } }] } }], usage: { prompt_tokens: 11, completion_tokens: 6 } } });
  const out = await client("openai-compatible", f, { baseURL: "https://llm.example.com/v1/" }).call({ model: "local-1", system: "sys", messages: TOOL_ROUND, tools: [TOOL], maxTokens: 64 });
  assert.equal(f.calls[0].url, "https://llm.example.com/v1/chat/completions");
  assert.equal(f.calls[0].headers.authorization, "Bearer sk-secret-key");
  assert.deepEqual(f.calls[0].body.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "read it" },
    { role: "assistant", content: "Reading.", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "hello" },
  ]);
  assert.equal(f.calls[0].body.max_tokens, 64);
  assert.deepEqual(f.calls[0].body.tools, [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: TOOL.input_schema } }]);
  assert.deepEqual(out.content, [{ type: "tool_use", id: "c7", name: "read_file", input: { path: "q" } }]);
  assert.equal(out.stopReason, "tool_use");
  assert.deepEqual(out.usage, { inputTokens: 11, outputTokens: 6 });
  const length = fakeFetch({ body: { choices: [{ finish_reason: "length", message: { content: "cut" } }] } });
  assert.equal((await client("openai-compatible", length, { baseURL: "https://llm.example.com" }).call({ model: "m", messages: ASK })).stopReason, "max_tokens");
});

test("google: generateContent with the key in a header, a systemInstruction, a functionResponse that names its function, and googleSearch grounding", async () => {
  const f = fakeFetch({
    body: {
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ text: "thinking", thought: true }, { text: "Grounded" }] },
          groundingMetadata: { webSearchQueries: ["a", "b"], groundingChunks: [{ web: { uri: "https://g.example.com/x", title: "g.example.com" } }, { web: { uri: "ftp://nope", title: "n" } }] },
        },
      ],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 },
    },
  });
  const c = client("google", f);
  const out = await c.call({ model: "gemini-x", system: "sys", messages: ASK, webSearch: {}, maxTokens: 30 });
  assert.equal(f.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent");
  assert.equal(f.calls[0].headers["x-goog-api-key"], "sk-secret-key");
  assert.deepEqual(f.calls[0].body.systemInstruction, { parts: [{ text: "sys" }] });
  assert.deepEqual(f.calls[0].body.tools, [{ googleSearch: {} }]);
  assert.equal(f.calls[0].body.generationConfig.maxOutputTokens, 30);
  assert.deepEqual(out.content, [{ type: "text", text: "Grounded" }]);
  assert.deepEqual(out.sources, [{ url: "https://g.example.com/x", title: "g.example.com" }]);
  assert.equal(out.searches, 2);
  assert.deepEqual(out.usage, { inputTokens: 9, outputTokens: 3 });

  const tools = fakeFetch({ body: { candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "read_file", args: { path: "w" } } }] } }] } });
  const called = await client("google", tools).call({ model: "gemini-x", messages: TOOL_ROUND, tools: [TOOL] });
  assert.deepEqual(tools.calls[0].body.contents, [
    { role: "user", parts: [{ text: "read it" }] },
    { role: "model", parts: [{ text: "Reading." }, { functionCall: { name: "read_file", args: { path: "a.txt" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "hello" } } }] },
  ]);
  assert.deepEqual(tools.calls[0].body.tools[0].functionDeclarations[0].parameters, { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, "Gemini refuses additionalProperties");
  assert.equal(called.stopReason, "tool_use");
  assert.equal(called.content[0].name, "read_file");

  const blocked = fakeFetch({ body: { promptFeedback: { blockReason: "SAFETY" } } });
  await assert.rejects(client("google", blocked).call({ model: "m", messages: ASK }), /blocked \(SAFETY\)/);
});

test("a kind a service cannot call is refused, and nothing is sent or read", async () => {
  let read = 0;
  for (const kind of ["vertex"]) {
    const f = fakeFetch({ body: {} });
    const c = createProviderClient({ provider: { id: "x", kind, credential: "KEY" }, readCredential: (n) => (read += 1, n), fetchImpl: f });
    await assert.rejects(c.call({ model: "m", messages: ASK }), ProviderUnreachableError);
    assert.equal(f.calls.length, 0);
  }
  assert.equal(read, 0);
});

// ---- subscription: a plan through the proxy -----------------------------------------------------------------------------

const via = (service, fetchImpl, prefixes = ["a1111111111111111111111111"]) =>
  createProviderClient({
    provider: { id: "plan", kind: "subscription", service, credential: null },
    readCredential: () => assert.fail("a plan has no credential of its own"),
    fetchImpl,
    subscription: { url: "http://127.0.0.1:8331", apiKey: () => "proxy-client-key", prefixes: async (plan) => (assert.equal(plan, service), prefixes) },
  });

test("subscription (claude): Anthropic Messages at the proxy, the proxy's client key as x-api-key, and the model carries the account's prefix", async () => {
  const f = fakeFetch({ body: { content: [{ type: "text", text: "Ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
  const out = await via("claude", f).call({ model: "claude-haiku-4-5", system: "be brief", messages: ASK, tools: [TOOL], maxTokens: 50 });
  assert.equal(f.calls[0].url, "http://127.0.0.1:8331/v1/messages");
  assert.equal(f.calls[0].headers["x-api-key"], "proxy-client-key");
  assert.deepEqual(f.calls[0].body, { model: "a1111111111111111111111111/claude-haiku-4-5", max_tokens: 50, system: "be brief", messages: ASK, tools: [TOOL] });
  assert.deepEqual(out.content, [{ type: "text", text: "Ok" }]);
});

test("subscription (claude): the native web search tool rides to the proxy like to Anthropic", async () => {
  const f = fakeFetch({ body: { content: [{ type: "text", text: "Found", citations: [{ url: "https://a.example.com/1", title: "A" }] }], stop_reason: "end_turn" } });
  const out = await via("claude", f).call({ model: "claude-sonnet-4-6", messages: ASK, webSearch: { maxUses: 2 } });
  assert.deepEqual(f.calls[0].body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }]);
  assert.deepEqual(out.sources, [{ url: "https://a.example.com/1", title: "A" }]);
});

test("subscription (codex): Chat Completions at the proxy with a Bearer client key; a web search is the Responses API", async () => {
  const chat = fakeFetch({ body: { choices: [{ finish_reason: "stop", message: { content: "Ciao" } }], usage: { prompt_tokens: 2, completion_tokens: 1 } } });
  const out = await via("codex", chat).call({ model: "gpt-5-codex", system: "be brief", messages: ASK, maxTokens: 70 });
  assert.equal(chat.calls[0].url, "http://127.0.0.1:8331/v1/chat/completions");
  assert.equal(chat.calls[0].headers.authorization, "Bearer proxy-client-key");
  assert.equal(chat.calls[0].body.model, "a1111111111111111111111111/gpt-5-codex");
  assert.deepEqual(chat.calls[0].body.messages, [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }]);
  assert.deepEqual(out.content, [{ type: "text", text: "Ciao" }]);

  const search = fakeFetch({ body: { output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: "Found", annotations: [{ type: "url_citation", url: "https://b.example.com", title: "B" }] }] }] } });
  const found = await via("codex", search).call({ model: "gpt-5-codex", messages: ASK, webSearch: {} });
  assert.equal(search.calls[0].url, "http://127.0.0.1:8331/v1/responses");
  assert.equal(search.calls[0].headers.authorization, "Bearer proxy-client-key");
  assert.deepEqual(search.calls[0].body.tools, [{ type: "web_search" }]);
  assert.equal(found.searches, 1);
});

test("subscription: the next account answers when one is at its limit or signed out; any other failure stops, and no prefix or key reaches an error", async () => {
  const f = fakeFetch({ status: 429, body: "limit for a1111111111111111111111111" }, { status: 401, body: "signed out a2222222222222222222222222" }, { body: { content: [{ type: "text", text: "third" }], stop_reason: "end_turn" } });
  const out = await via("claude", f, ["a1111111111111111111111111", "a2222222222222222222222222", "a3333333333333333333333333"]).call({ model: "m", messages: ASK });
  assert.deepEqual(f.calls.map((call) => call.body.model), ["a1111111111111111111111111/m", "a2222222222222222222222222/m", "a3333333333333333333333333/m"]);
  assert.equal(out.content[0].text, "third");

  const broken = fakeFetch({ status: 500, body: "boom a1111111111111111111111111 proxy-client-key" });
  const error = await via("claude", broken, ["a1111111111111111111111111", "a2222222222222222222222222"]).call({ model: "m", messages: ASK }).catch((e) => e);
  assert.ok(error instanceof ProviderCallError);
  assert.equal(broken.calls.length, 1, "a server error is not an account's limit");
  assert.doesNotMatch(error.message, /a1111|proxy-client-key/);
});

test("subscription with no way in (no proxy context) is unreachable, and nothing is sent", async () => {
  const f = fakeFetch({ body: {} });
  const c = createProviderClient({ provider: { id: "plan", kind: "subscription", service: "claude", credential: null }, readCredential: () => "", fetchImpl: f });
  await assert.rejects(c.call({ model: "m", messages: ASK }), ProviderUnreachableError);
  assert.equal(f.calls.length, 0);
});

test("a native search tool never rides with function tools, and openai-compatible has none", async () => {
  const f = fakeFetch({ body: {} });
  await assert.rejects(client("anthropic", f).call({ model: "m", messages: ASK, tools: [TOOL], webSearch: {} }), /cannot be combined/);
  await assert.rejects(client("openai-compatible", f, { baseURL: "https://x.example.com" }).call({ model: "m", messages: ASK, webSearch: {} }), /no native web search/);
  assert.equal(f.calls.length, 0);
});

test("an error status names the provider and never carries the key; a bad body and a missing credential are readable", async () => {
  const echoing = fakeFetch({ status: 401, body: "Incorrect API key provided: sk-secret-key" });
  const error = await client("openai", echoing).call({ model: "m", messages: ASK }).catch((e) => e);
  assert.ok(error instanceof ProviderCallError);
  assert.equal(error.status, 401);
  assert.match(error.message, /provider "p-openai" \(openai\): answered 401/);
  assert.doesNotMatch(error.message, /sk-secret-key/);

  const notJson = { ok: true, status: 200, json: async () => { throw new SyntaxError("x"); }, text: async () => "" };
  await assert.rejects(client("anthropic", async () => notJson).call({ model: "m", messages: ASK }), /not JSON/);
  await assert.rejects(createProviderClient({ provider: { id: "p", kind: "anthropic", credential: "MISSING" }, readCredential, fetchImpl: fakeFetch({ body: {} }) }).call({ model: "m", messages: ASK }), /no credential MISSING/);
});

test("a call that outlives its timeout aborts and says so", async () => {
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  await assert.rejects(client("anthropic", hang).call({ model: "m", messages: ASK, timeoutMs: 20 }), /timed out/);
});

test("a toolChoice that names no tool of the call is refused before anything is read or sent", async () => {
  for (const kind of ["anthropic", "openai", "openai-compatible", "google"]) {
    const f = fakeFetch({ body: {} });
    const c = client(kind, f, kind === "openai-compatible" ? { baseURL: "https://llm.example.test/v1" } : {});
    await assert.rejects(c.call({ model: "m", messages: ASK, toolChoice: "deliver_translation" }), /toolChoice "deliver_translation" names no tool/);
    await assert.rejects(c.call({ model: "m", messages: ASK, tools: [TOOL], toolChoice: "deliver_translation" }), /names no tool/);
    assert.equal(f.calls.length, 0, kind);
  }
});

test("a model that refuses max_tokens is asked again with max_completion_tokens, once, and remembered", async () => {
  const sent = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(Object.keys(body).filter((key) => key.startsWith("max_")));
    if ("max_tokens" in body) return new Response(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  };
  const client = createProviderClient({ provider: { id: "models", kind: "openai-compatible", baseURL: "http://10.0.0.20:8000/v1", credential: "K" }, readCredential: () => "local-key", fetchImpl });
  const ask = () => client.call({ model: "new-model", messages: [{ role: "user", content: "hi" }], maxTokens: 8 });
  assert.deepEqual((await ask()).content, [{ type: "text", text: "ok" }]);
  await ask();
  assert.deepEqual(sent, [["max_tokens"], ["max_completion_tokens"], ["max_completion_tokens"]]);
});

test("another 400 is not retried", async () => {
  let calls = 0;
  const client = createProviderClient({ provider: { id: "models", kind: "openai-compatible", baseURL: "http://10.0.0.20:8000/v1", credential: "K" }, readCredential: () => "k", fetchImpl: async () => { calls += 1; return new Response('{"error":"bad"}', { status: 400 }); } });
  await assert.rejects(client.call({ model: "m", messages: [{ role: "user", content: "hi" }] }), /400/);
  assert.equal(calls, 1);
});

test("a model that refuses a forced tool is asked for it in the last user turn, asked once more when it answers without it, and then the call fails", async () => {
  const prose = { body: { content: [{ type: "text", text: "Nothing to merge." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } };
  const called = { body: { content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "x" } }], stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 2 } } };
  const request = { messages: TOOL_ROUND, tools: [TOOL], toolChoice: "read_file", maxTokens: 100 };
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-6", "eu.anthropic.claude-sonnet-5-5-v1:0", "anthropic/claude-opus-5.6", "claude-fable-5-1"]) {
    const f = fakeFetch(prose, called);
    const out = await client("anthropic", f).call({ ...request, model });
    assert.equal(f.calls.length, 2, model);
    for (const { body } of f.calls) {
      assert.equal(body.tool_choice, undefined, model);
      assert.ok(body.max_tokens > 100, "the thinking these models always do has room beside the answer");
      assert.match(body.messages.at(-1).content.at(-1).text, /"read_file" tool/);
      assert.equal(body.messages.at(-1).content[0].type, "tool_result", "what the turn carried is kept");
    }
    assert.deepEqual(out.content.map((b) => b.name), ["read_file"]);
    assert.deepEqual(out.usage, { inputTokens: 6, outputTokens: 3 });
  }
  const never = fakeFetch(prose);
  await assert.rejects(client("anthropic", never).call({ ...request, model: "claude-opus-5-6" }), /answered twice without calling the "read_file" tool/);
  assert.equal(never.calls.length, 2);
  for (const model of ["claude-opus-5", "claude-sonnet-5-20261001", "claude-haiku-5-5", "claude-fable-5", "claude-3-opus-20240229", "claude-opus-4-8"]) {
    const f = fakeFetch(called);
    await client("anthropic", f).call({ ...request, model });
    assert.deepEqual(f.calls[0].body.tool_choice, { type: "tool", name: "read_file" }, model);
  }
});
