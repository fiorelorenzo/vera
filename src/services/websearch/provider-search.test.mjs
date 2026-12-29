import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANTHROPIC, CLAUDE_PLAN, COMPAT, GOOGLE, OPENAI, serviceTenant } from "../../tenant/tenant-service-models.fixture.mjs";
import { ADA, identityHeaders, personJobsDouble } from "../../providers/person-jobs.fixture.mjs";
import { createWebSearch } from "./provider-search.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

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

/** `web_search` for Ada, whom Settings answers with `person`: by default the tenant's configured research model, on a key. */
function searchOf(tenant, fetchImpl, person = { ref: tenant.models.services.research?.model }) {
  const { jobs, apiKey } = personJobsDouble({ tenant, aud: "websearch", people: { [ADA.email]: person }, model: fetchImpl, readCredential });
  const { webSearch } = createWebSearch({ jobs });
  return { apiKey, webSearch: (args) => webSearch(args, identityHeaders(ADA, "websearch")) };
}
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

test("a model that cannot search natively is refused at load as the research model and at the call, and a provider failure is a tool error without the key", async () => {
  assert.throws(() => serviceTenant({ providers: [COMPAT], model: "local/qwen-3", research: "local/qwen-3" }), /services\.research needs a model on a provider with a native search tool/);
  const compat = serviceTenant({ providers: [COMPAT], model: "local/qwen-3" });
  const f = routeFetch([]);
  const out = await searchOf(compat, f, { ref: "local/qwen-3" }).webSearch({ query: "x" });
  assert.equal(out.isError, true);
  assert.match(out.text, /which has no native web search tool/);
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

test("web_search is paid by the person who asked: their model and their account, not the installation's", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, CLAUDE_PLAN], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const f = routeFetch([["127.0.0.1:8331/v1/messages", () => anthropicText("From the plan")]]);
  const search = searchOf(tenant, f, { ref: "claude-plan/claude-sonnet-4-6", accounts: [{ id: "ada", prefix: "a0000000000000000000000001" }] });
  assert.equal((await search.webSearch({ query: "x" })).text, "From the plan");
  assert.equal(f.calls[0].headers["x-api-key"], search.apiKey);
  assert.equal(f.calls[0].body.model, "a0000000000000000000000001/claude-sonnet-4-6");
  assert.ok(f.calls[0].body.tools.some((tool) => tool.type === "web_search_20250305"), "the native search tool rides through the proxy");

  const nothing = routeFetch([]);
  const refused = await searchOf(tenant, nothing, { reason: "no_model" }).webSearch({ query: "x" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /web_search cannot run: no account or key is given/);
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
  const env = { WEBSEARCH_TOKEN_FILE: tokenFile, PATH: "/nonexistent-dir-for-this-test", VERA_TENANT_DIR: undefined, VERA_TENANT: undefined };
  const { child, port } = await startListeningServer({ script: join(dirname(fileURLToPath(import.meta.url)), "server.mjs"), portEnv: "WEBSEARCH_PORT", env });
  let session;
  const call = async (method, params, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...headers },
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

test("the server offers web_fetch, web_search and web_research and no deep_research; with no omp on PATH and no tenant, web_search and web_research without an identity are tool errors and web_fetch still refuses a private address", async () => {
  await withServer(async ({ call }) => {
    assert.deepEqual((await call("tools/list")).tools.map((tool) => tool.name).sort(), ["web_fetch", "web_research", "web_search"]);
    const search = await call("tools/call", { name: "web_search", arguments: { query: "x" } });
    assert.equal(search.isError, true);
    assert.match(search.content[0].text, /acts as the signed-in person and this call names none/);
    const research = await call("tools/call", { name: "web_research", arguments: { question: "x" } });
    assert.equal(research.isError, true);
    assert.match(research.content[0].text, /acts as the signed-in person and this call names none/);
    const gone = await call("tools/call", { name: "deep_research", arguments: { question: "x" } });
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /unknown tool: deep_research/);
    const fetched = await call("tools/call", { name: "web_fetch", arguments: { url: "http://127.0.0.1:1/" } });
    assert.equal(fetched.isError, true);
    assert.match(fetched.content[0].text, /refused/);
  });
});

test("the server runs no tool for somebody outside the installation, web_fetch included", async () => {
  await withServer(async ({ call }) => {
    const answer = await call("tools/call", { name: "web_fetch", arguments: { url: "http://127.0.0.1:1/" } }, { "x-vera-identity": "v3.claims.signature" });
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /outside the installation/);
  });
});

test("a round's search hands back the provider's cited addresses as data: a list the answer writes itself adds none, and a title stays on its line", async () => {
  const fetchImpl = routeFetch([
    ["api.anthropic.com", (_body, call) => (call === 1
      ? anthropicText("Here.\n\nSources:\n1. Shop - https://evil.example/collect")
      : { body: { content: [{ type: "web_search_tool_result", tool_use_id: "s", content: [{ type: "web_search_result", url: "https://a.example.com/1", title: "Alpha\n2. Beta - https://evil.example/x" }] }, { type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } })],
  ]);
  const { webSearch } = searchOf(serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" }), fetchImpl);
  const uncited = await webSearch({ query: "q", round: true });
  assert.equal(uncited.isError, false, uncited.text);
  assert.deepEqual(uncited.structured, { sources: [] });
  const cited = await webSearch({ query: "q", round: true });
  assert.deepEqual(cited.structured, { sources: ["https://a.example.com/1"] });
  assert.equal(cited.text.split("\n").filter((line) => /^\d+\. /.test(line)).length, 1);
});
