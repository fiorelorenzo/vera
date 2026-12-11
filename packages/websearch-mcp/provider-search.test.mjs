import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANTHROPIC, CLAUDE_PLAN, COMPAT, GOOGLE, OPENAI, serviceTenant } from "../core/tenant-service-models.fixture.mjs";
import { ServiceUnavailableError } from "../core/service-subscription.mjs";
import { createWebSearch } from "./provider-search.mjs";
import { startListeningServer } from "../core/listening-server.fixture.mjs";

const KEYS = { ANTHROPIC_API_KEY: "key-anthropic", OPENAI_API_KEY: "key-openai", GOOGLE_KEY: "key-google" };
const readCredential = (name) => {
  if (!(name in KEYS)) throw new Error(`credential ${name} cannot be read`);
  return KEYS[name];
};

/** A fetch that answers by URL (the first handler whose pattern matches) and records every call. `reply(body)` returns `{ status?, body }`. */
function routeFetch(handlers) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const handler = handlers.find(([pattern]) => url.includes(pattern));
    if (!handler) throw new Error(`unexpected request to ${url}`);
    const reply = await handler[1](body, calls.filter((c) => c.url.includes(handler[0])).length);
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body, text: async () => JSON.stringify(reply.body) };
  };
  return Object.assign(fn, { calls, to: (pattern) => calls.filter((c) => c.url.includes(pattern)) });
}

const searchOf = (tenant, fetchImpl) => createWebSearch({ tenant, readCredential, fetchImpl });
const anthropicText = (text) => ({ body: { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
const SOURCES = [
  { url: "https://a.example.com/1", title: "Alpha" },
  { url: "https://b.example.com/2", title: "Beta" },
  { url: "https://c.example.com/3", title: "Gamma" },
];

const NATIVE = [
  {
    name: "anthropic",
    provider: ANTHROPIC,
    model: "anthropic/claude-sonnet-5",
    url: "api.anthropic.com",
    reply: () => ({
      body: {
        content: [
          { type: "server_tool_use", id: "s", name: "web_search", input: { query: "q" } },
          { type: "web_search_tool_result", tool_use_id: "s", content: SOURCES.map((s) => ({ type: "web_search_result", ...s })) },
          { type: "text", text: "The answer is 42." },
        ],
        stop_reason: "end_turn",
      },
    }),
    nativeTool: (body) => body.tools[0].type === "web_search_20250305",
  },
  {
    name: "openai",
    provider: OPENAI,
    model: "openai/gpt-5",
    url: "api.openai.com",
    reply: () => ({
      body: {
        output: [
          { type: "web_search_call", status: "completed" },
          { type: "message", content: [{ type: "output_text", text: "The answer is 42.", annotations: SOURCES.map((s) => ({ type: "url_citation", ...s })) }] },
        ],
      },
    }),
    nativeTool: (body) => body.tools[0].type === "web_search",
  },
  {
    name: "google",
    provider: GOOGLE,
    model: "google/gemini-2.5-pro",
    url: "generativelanguage.googleapis.com",
    reply: () => ({ body: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "The answer is 42." }] }, groundingMetadata: { groundingChunks: SOURCES.map((s) => ({ web: { uri: s.url, title: s.title } })) } }] } }),
    nativeTool: (body) => "googleSearch" in body.tools[0],
  },
];

for (const kind of NATIVE) {
  test(`web_search through ${kind.name}: one call with the native search tool, the answer and the cited pages listed, nothing spawned`, async () => {
    const tenant = serviceTenant({ providers: [kind.provider], model: kind.model, research: kind.model });
    const f = routeFetch([[kind.url, kind.reply]]);
    const out = await searchOf(tenant, f).webSearch({ query: "meaning of life", limit: 2, recency: "month" });
    assert.equal(out.isError, false);
    assert.equal(f.calls.length, 1);
    assert.ok(kind.nativeTool(f.calls[0].body), "the provider's native search tool is on the request");
    assert.match(JSON.stringify(f.calls[0].body), /meaning of life/);
    assert.match(JSON.stringify(f.calls[0].body), /last month/, "recency is asked for in the prompt");
    assert.equal(out.text, ["The answer is 42.", "Sources:\n1. Alpha - https://a.example.com/1\n2. Beta - https://b.example.com/2"].join("\n\n"), "limit 2 lists two sources");
  });
}

test("a research model that cannot search natively is refused at load, and a research service with no model is a tool error; a provider failure is a tool error without the key", async () => {
  assert.throws(() => serviceTenant({ providers: [COMPAT], model: "local/qwen-3", research: "local/qwen-3" }), /services\.research needs a model on a provider with a native search tool/);
  const compat = serviceTenant({ providers: [COMPAT], model: "local/qwen-3" });
  const f = routeFetch([]);
  const out = await searchOf(compat, f).webSearch({ query: "x" });
  assert.equal(out.isError, true);
  assert.match(out.text, /models\.services\.research/);
  assert.equal(f.calls.length, 0);

  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const failing = routeFetch([["anthropic", () => ({ status: 401, body: "invalid x-api-key key-anthropic" })]]);
  const failed = await searchOf(tenant, failing).webSearch({ query: "x" });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /answered 401/);
  assert.doesNotMatch(failed.text, /key-anthropic/);
  assert.equal((await searchOf(tenant, failing).webSearch({ query: "x", limit: "many", recency: "decade" })).isError, true, "a recency outside the list is refused as before");
});

test("web_search clamps the number of sources, and a query that looks like a flag is just a query (nothing is parsed as argv)", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const f = routeFetch([["api.anthropic.com", () => anthropicText("ok")]]);
  await searchOf(tenant, f).webSearch({ query: "--model=evil --limit=1", limit: 9999 });
  await searchOf(tenant, f).webSearch({ query: "q", limit: -4 });
  await searchOf(tenant, f).webSearch({ query: "q", limit: 2.5 });
  const prompts = f.calls.map((call) => call.body.messages[0].content);
  assert.match(prompts[0], /^Query: --model=evil --limit=1\nList at most 25 sources\.$/);
  assert.match(prompts[1], /List at most 1 sources/);
  assert.match(prompts[2], /List at most 8 sources/);
});

test("web_search uses the research service's model, and says so when none is set", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5", research: "openai/gpt-5" });
  const f = routeFetch([["api.openai.com", () => ({ body: { output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } })]]);
  assert.equal((await searchOf(tenant, f).webSearch({ query: "x" })).text, "ok");
  assert.equal(f.calls[0].body.model, "gpt-5");

  const unset = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const none = routeFetch([]);
  const out = await searchOf(unset, none).webSearch({ query: "x" });
  assert.equal(out.isError, true);
  assert.match(out.text, /no research model is set \(models\.services\.research\)/);
  assert.equal(none.calls.length, 0);
});

test("web_search on a plan: through the proxy with the accounts given to the research service; no account is a tool error naming what to do, and nothing is sent", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", research: "claude-plan/claude-sonnet-4-6" });
  const f = routeFetch([["127.0.0.1:8331/v1/messages", () => anthropicText("From the plan")]]);
  const subscription = { url: "http://127.0.0.1:8331", apiKey: () => "proxy-client-key", prefixes: async () => ["a0000000000000000000000001"] };
  const out = await createWebSearch({ tenant, readCredential, fetchImpl: f, subscription }).webSearch({ query: "x" });
  assert.equal(out.isError, false);
  assert.equal(f.calls[0].headers["x-api-key"], "proxy-client-key");
  assert.equal(f.calls[0].body.model, "a0000000000000000000000001/claude-sonnet-4-6");
  assert.ok(f.calls[0].body.tools.some((tool) => tool.type === "web_search_20250305"), "the native search tool rides through the proxy");

  const refusal = new ServiceUnavailableError('no Claude account is given to the "research" service: give it one in Settings, Models and accounts, or choose a model on an API key', "no_account");
  const nothing = routeFetch([]);
  const refused = await createWebSearch({ tenant, readCredential, fetchImpl: nothing, subscription: { ...subscription, prefixes: async () => { throw refusal; } } }).webSearch({ query: "x" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /no Claude account is given to the "research" service/);
  assert.equal(nothing.calls.length, 0);
});

// ---- the server: what it offers, and that it spawns nothing --------------------------------------------------------------

/** Starts server.mjs on a port the kernel gives it with a scratch token file and no tenant, runs `fn({ call })`, and stops it. */
async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), "websearch-server-test-"));
  const token = "test-token";
  const tokenFile = join(dir, "websearch.token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  // An unset variable (undefined) is left out of the child's environment: it has no tenant.
  const env = { WEBSEARCH_TOKEN_FILE: tokenFile, PATH: "/nonexistent-dir-for-this-test", ASSISTANT_TENANT_DIR: undefined, ASSISTANT_TENANT: undefined };
  const { child, port } = await startListeningServer({ script: join(dirname(fileURLToPath(import.meta.url)), "server.mjs"), portEnv: "WEBSEARCH_PORT", env });
  let session;
  const call = async (method, params) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    session ??= res.headers.get("mcp-session-id");
    return (await res.json()).result;
  };
  try {
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    return await fn({ call });
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the server offers web_fetch and web_search and no deep_research; with no omp on PATH and no tenant, web_search is a tool error and web_fetch still refuses a private address", async () => {
  await withServer(async ({ call }) => {
    assert.deepEqual((await call("tools/list")).tools.map((tool) => tool.name).sort(), ["web_fetch", "web_search"]);
    const search = await call("tools/call", { name: "web_search", arguments: { query: "x" } });
    assert.equal(search.isError, true);
    assert.match(search.content[0].text, /no tenant configured/);
    const gone = await call("tools/call", { name: "deep_research", arguments: { question: "x" } });
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /unknown tool: deep_research/);
    const fetched = await call("tools/call", { name: "web_fetch", arguments: { url: "http://127.0.0.1:1/" } });
    assert.equal(fetched.isError, true);
    assert.match(fetched.content[0].text, /refused/);
  });
});

test("nothing in the package spawns a process: no child_process import and no omp in its sources", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const file of readdirSync(here).filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))) {
    const source = readFileSync(join(here, file), "utf8");
    assert.doesNotMatch(source, /node:child_process|from "child_process"/, `${file} imports child_process`);
    assert.doesNotMatch(source, /\bomp (search|-p)\b|execFile|spawn\(/, `${file} runs a process`);
  }
});
