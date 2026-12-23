// The provider test call against a real HTTP server on loopback standing in for each provider. As in the connector test, the
// address policy is not bypassed (the public address it sees is an injected resolver's) and only the transport (`https.request`'s
// stand-in) is pointed at the stand-in server, so each provider's protocol is exercised for real.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createModelLister, createModelTest } from "./model-test.mjs";
import { ADMIN, EDITOR, READER, makeSettings } from "./test-support.mjs";

// Invented per run, so no value that looks like a key is committed (gitleaks).
const KEY = randomBytes(16).toString("hex");
const PUBLIC = async () => [{ address: "93.184.216.34", family: 4 }];

/** A provider on loopback. `mode` picks what it answers; every request is recorded with its headers and parsed body. */
async function provider(t, { mode = "ok", listed } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw === "" ? null : JSON.parse(raw) });
      if (mode === "hang") return;
      const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (mode === "newer" && req.method === "POST" && "max_tokens" in seen.at(-1).body) return json(400, { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } });
      if (mode === "auth") return json(401, { error: { message: `bad key ${KEY}` } });
      if (mode === "rate") return json(429, { error: "slow down" });
      if (mode === "down") return json(503, {});
      if (mode === "refused") return json(400, { error: "bad request" });
      if (mode === "redirect") return res.writeHead(302, { location: "http://127.0.0.1:1/x" }).end();
      if (mode === "missing" && req.method === "POST") return json(404, { error: "no such model" });
      if (req.method === "POST") return json(200, { id: "x", content: [{ type: "text", text: "pong" }] });
      if (mode === "nolist") return json(404, {});
      if (mode === "garbled") return res.writeHead(200, { "content-type": "application/json" }).end("not json");
      return json(200, listed ?? { data: [{ id: "model-a", display_name: "Model A" }, { id: "model-b" }, { id: "" }], models: [{ name: "models/gem-1", displayName: "Gem One", supportedGenerationMethods: ["generateContent"] }, { name: "models/embed-1", supportedGenerationMethods: ["embedContent"] }] });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const port = server.address().port;
  const hosts = [];
  const transport = (url, opts, cb) => {
    hosts.push(url.host);
    return http.request({ host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method, headers: opts.headers, signal: opts.signal, agent: false }, cb);
  };
  return { seen, transport, hosts };
}

const run = (p, input, options = {}) => createModelTest({ resolveHost: PUBLIC, transport: p.transport, ...options })({ key: KEY, ...input });

test("Anthropic: one Messages request with the key in x-api-key, then the models list; the answer carries no key", async (t) => {
  const p = await provider(t);
  const answer = await run(p, { kind: "anthropic", model: "claude-x" });
  assert.equal(answer.ok, true);
  assert.equal(answer.status, 200);
  assert.ok(Number.isInteger(answer.latencyMs) && answer.latencyMs >= 0);
  assert.deepEqual(answer.models, [{ id: "model-a", label: "Model A" }, { id: "model-b" }], "an empty id is dropped");
  assert.equal(answer.modelsListed, true);
  assert.ok(!JSON.stringify(answer).includes(KEY));
  assert.deepEqual(p.hosts, ["api.anthropic.com", "api.anthropic.com"]);
  const [call, list] = p.seen;
  assert.equal(`${call.method} ${call.url}`, "POST /v1/messages");
  assert.equal(call.headers["x-api-key"], KEY);
  assert.equal(call.headers["anthropic-version"], "2023-06-01");
  assert.equal(call.headers.authorization, undefined);
  assert.deepEqual(call.body, { model: "claude-x", max_tokens: 1, messages: [{ role: "user", content: "ping" }] });
  assert.equal(`${list.method} ${list.url.split("?")[0]}`, "GET /v1/models");
});

test("OpenAI: one Responses request, a bearer key, and the list; Google: generateContent with x-goog-api-key, only models that generate", async (t) => {
  const openai = await provider(t);
  const a = await run(openai, { kind: "openai", model: "gpt-x" });
  assert.equal(a.ok, true);
  assert.equal(`${openai.seen[0].method} ${openai.seen[0].url}`, "POST /v1/responses");
  assert.equal(openai.seen[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(openai.seen[0].body, { model: "gpt-x", input: [{ role: "user", content: "ping" }], max_output_tokens: 16, store: false });
  assert.deepEqual(openai.hosts, ["api.openai.com", "api.openai.com"]);

  const google = await provider(t);
  const b = await run(google, { kind: "google", model: "models/gem-1" });
  assert.equal(b.ok, true);
  assert.equal(google.seen[0].url, "/v1beta/models/gem-1:generateContent");
  assert.equal(google.seen[0].headers["x-goog-api-key"], KEY);
  assert.equal(google.seen[0].headers.authorization, undefined);
  assert.deepEqual(google.seen[0].body.generationConfig, { maxOutputTokens: 16 });
  assert.deepEqual(b.models, [{ id: "gem-1", label: "Gem One" }], "an embedding model is not a model to chat with");
  assert.deepEqual(google.hosts, ["generativelanguage.googleapis.com", "generativelanguage.googleapis.com"]);
});

test("an OpenAI-compatible service: chat completions and models under its own address, a path kept, no trailing slash doubled", async (t) => {
  const p = await provider(t);
  const answer = await run(p, { kind: "openai-compatible", baseURL: "https://llm.example.com/v1/", model: "local-1" });
  assert.equal(answer.ok, true);
  assert.deepEqual(p.hosts, ["llm.example.com", "llm.example.com"]);
  assert.equal(`${p.seen[0].method} ${p.seen[0].url}`, "POST /v1/chat/completions");
  assert.deepEqual(p.seen[0].body, { model: "local-1", messages: [{ role: "user", content: "ping" }], max_tokens: 512 });
  assert.equal(p.seen[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(p.seen[1].url, "/v1/models");
});

test("an address that is not a public https address is refused before anything is sent, and the key goes nowhere", async (t) => {
  const p = await provider(t);
  for (const baseURL of ["http://llm.example.com/v1", "https://127.0.0.1/v1", "https://169.254.169.254/latest", "https://box.internal/v1", "not an address", ""]) {
    const answer = await run(p, { kind: "openai-compatible", baseURL, model: "m" });
    assert.equal(answer.ok, false, baseURL);
    assert.match(answer.code, /^(blocked|bad_url)$/, baseURL);
  }
  const rebinding = await run(p, { kind: "openai-compatible", baseURL: "https://llm.example.com/v1", model: "m" }, { resolveHost: async () => [{ address: "10.0.0.5", family: 4 }] });
  assert.equal(rebinding.code, "blocked");
  assert.equal(p.seen.length, 0, "no request was made");
});

test("each failure has a code and a sentence of ours; a provider's own text is never repeated", async (t) => {
  const cases = { auth: [401, "auth"], rate: [429, "rate_limited"], down: [503, "server"], refused: [400, "refused"], redirect: [302, "refused"], missing: [404, "not_found"] };
  for (const [mode, [status, code]] of Object.entries(cases)) {
    const p = await provider(t, { mode });
    const answer = await run(p, { kind: "anthropic", model: "m" });
    assert.equal(answer.ok, false, mode);
    assert.equal(answer.status, status, mode);
    assert.equal(answer.code, code, mode);
    assert.ok(answer.reason.length > 10);
    assert.ok(!JSON.stringify(answer).includes(KEY), "a provider that echoes the key back is not repeated");
    // The list is asked for only when it can help: after a call that worked or a model that was not found.
    assert.equal(p.seen.length, mode === "missing" ? 2 : 1, mode);
  }
});

test("a model that is not found still gets the list, so the person can pick one that exists", async (t) => {
  const p = await provider(t, { mode: "missing" });
  const answer = await run(p, { kind: "openai", model: "typo" });
  assert.equal(answer.code, "not_found");
  assert.deepEqual(answer.models?.map((m) => m.id), ["model-a", "model-b"]);
});

test("a list that cannot be read never fails the test: ok, with modelsListed false", async (t) => {
  for (const mode of ["nolist", "garbled"]) {
    const p = await provider(t, { mode });
    const answer = await run(p, { kind: "openai", model: "m" });
    assert.equal(answer.ok, true, mode);
    assert.equal(answer.modelsListed, false, mode);
    assert.equal("models" in answer, false, mode);
  }
});

test("the list is capped at 200 models", async (t) => {
  const p = await provider(t, { listed: { data: Array.from({ length: 450 }, (_, i) => ({ id: `m-${i}` })) } });
  const answer = await run(p, { kind: "openai", model: "m" });
  assert.equal(answer.models.length, 200);
});

test("a provider that never answers is given up on after the timeout, in words", async (t) => {
  const p = await provider(t, { mode: "hang" });
  const started = Date.now();
  const answer = await run(p, { kind: "anthropic", model: "m" }, { timeoutMs: 150 });
  assert.equal(answer.code, "timeout");
  assert.match(answer.reason, /did not answer within/);
  assert.ok(Date.now() - started < 3000);
});

test("the default timeout is fifteen seconds", async () => {
  const { MODEL_TEST_TIMEOUT_MS } = await import("./model-test.mjs");
  assert.equal(MODEL_TEST_TIMEOUT_MS, 15_000);
});

test("no key, a key a header cannot hold, no model, and kinds with nothing to try: said in words, nothing sent", async (t) => {
  const p = await provider(t);
  assert.equal((await run(p, { kind: "anthropic", model: "m", key: "" })).code, "no_key");
  assert.equal((await run(p, { kind: "anthropic", model: "m", key: "a\r\nx-evil: 1" })).code, "bad_key");
  assert.equal((await run(p, { kind: "anthropic", model: "  " })).code, "no_model");
  for (const kind of ["bedrock", "vertex", "subscription", "something-new"]) assert.equal((await run(p, { kind, model: "m" })).code, "not_testable", kind);
  assert.equal(p.seen.length, 0);
});

// ---- through the service ---------------------------------------------------------------------------------------------------------------

/** A tenant with the gateway the fixture has plus one OpenAI-compatible provider whose key is typed in the same change. */
async function withCompatible(t, transportOptions) {
  const p = await provider(t, transportOptions);
  const s = await makeSettings({ modelTransport: p.transport });
  t.after(s.cleanup);
  await s.settings.change(ADMIN, {
    ops: [
      { op: "set", path: ["credentials", "CONN_LOCAL_KEY"], value: "conn-local-key.secret" },
      { op: "append", path: ["models", "providers"], value: { id: "local", kind: "openai-compatible", label: "Local", baseURL: "https://llm.example.com/v1", credential: "CONN_LOCAL_KEY", models: [{ id: "local-1", label: "Local one" }] } },
    ],
    credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: KEY }],
  });
  return { p, s };
}

test("a saved provider is tried with its stored key, the outcome is remembered for the Models area, and the key is nowhere in the answer, the state or the audit", async (t) => {
  const { p, s } = await withCompatible(t);
  const answer = await s.settings.testModel(ADMIN, { provider: "local" });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.models?.map((m) => m.id), ["model-a", "model-b"]);
  assert.equal(p.seen[0].headers.authorization, `Bearer ${KEY}`, "the stored key was sent, to the provider's own address");
  assert.equal(p.seen[0].body.model, "local-1", "the provider's first model is the default");

  const state = await s.settings.state(ADMIN);
  assert.equal(state.modelTests.local.ok, true);
  assert.equal(state.modelTests.local.models, 2);
  assert.ok(Date.parse(state.modelTests.local.at) > Date.now() - 60_000);
  assert.deepEqual(Object.keys(state.modelTests), ["local"], "only providers with a test are listed");

  for (const text of [JSON.stringify(answer), JSON.stringify(state), readFileSync(join(s.state, "audit.jsonl"), "utf8"), readFileSync(join(s.state, "model-tests.json"), "utf8")]) assert.ok(!text.includes(KEY));
  const entry = s.audit.list({ limit: 5 }).find((e) => e.action === "model.test");
  assert.deepEqual([entry.target, entry.outcome], ["local", "ok"]);
  assert.equal(s.audit.verify().ok, true);
});

test("a failed test is remembered with its code; a draft is tried with the typed key and remembers nothing; a model the provider does not list is a 422", async (t) => {
  const { p, s } = await withCompatible(t, { mode: "auth" });
  assert.equal((await s.settings.testModel(ADMIN, { provider: "local" })).code, "auth");
  const remembered = (await s.settings.state(ADMIN)).modelTests.local;
  assert.deepEqual([remembered.ok, remembered.code, Number.isInteger(remembered.latencyMs)], [false, "auth", true]);

  p.seen.length = 0;
  const typed = "typed-draft-key-abcdefgh";
  const draft = await s.settings.testModel(ADMIN, { kind: "openai-compatible", baseURL: "https://other.example.com/v1", model: "x", key: typed });
  assert.equal(draft.code, "auth");
  assert.equal(p.seen[0].headers.authorization, `Bearer ${typed}`);
  assert.ok(!JSON.stringify(await s.settings.state(ADMIN)).includes(typed));

  await assert.rejects(s.settings.testModel(ADMIN, { provider: "local", model: "not-listed" }), (err) => err.status === 422 && /does not list that model/.test(err.message));
  await assert.rejects(s.settings.testModel(ADMIN, { provider: "nope" }), (err) => err.status === 404);
});

test("only someone who may change settings tries a provider, and a provider with no key yet has nothing to try", async (t) => {
  const { s } = await withCompatible(t);
  await assert.rejects(s.settings.testModel(READER, { provider: "local" }), (err) => err.status === 403 && /settings\.write/.test(err.message));
  const asEditor = await s.settings.testModel(EDITOR, { provider: "local" });
  assert.equal(asEditor.ok, true, "settings.write is enough: the stored key is used, not shown");
  const keyless = await s.settings.testModel(ADMIN, { provider: "claude" });
  assert.equal(keyless.code, "no_key");
  assert.equal("claude" in (await s.settings.state(ADMIN)).modelTests, true, "a test that found no key is recorded as its result");
});

test("a saved address is judged again when it is tried: a name that now resolves inside the machine's network sends nothing", async (t) => {
  const p = await provider(t);
  const s = await makeSettings({ modelTransport: p.transport });
  t.after(s.cleanup);
  await s.settings.change(ADMIN, {
    ops: [
      { op: "set", path: ["credentials", "CONN_LOCAL_KEY"], value: "conn-local-key.secret" },
      { op: "append", path: ["models", "providers"], value: { id: "local", kind: "openai-compatible", label: "Local", baseURL: "https://llm.example.com/v1", credential: "CONN_LOCAL_KEY", models: [{ id: "local-1", label: "Local one" }] } },
    ],
    credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: KEY }],
  });
  const rebinding = await makeSettingsOver(s, async () => [{ address: "10.1.2.3", family: 4 }], p.transport);
  const answer = await rebinding.testModel(ADMIN, { provider: "local" });
  assert.equal(answer.code, "blocked");
  assert.equal(p.seen.length, 0);
});

/** The same tenant, store and vault with a service whose DNS answers differently. */
async function makeSettingsOver(s, resolveHost, modelTransport) {
  const { createSettings } = await import("./settings.mjs");
  return createSettings({ tenantId: "homebase", tenantDir: s.dir, store: s.store, audit: s.audit, jobs: s.jobs, executor: s.executor, scratchDir: s.state, can: (await import("./test-support.mjs")).can, env: s.env, resolveHost, modelTransport });
}

// ---- the catalog's reader: the list alone, every page, nothing spent ---------------------------------------------------------

test("the lister reads every page of Anthropic's list with the key and sends no completion", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"] });
    const page = new URL(req.url, "http://x").searchParams.get("after_id");
    const body = page === null ? { data: [{ id: "m-1", display_name: "M one" }, { id: "m-2" }], has_more: true, last_id: "m-2" } : { data: [{ id: "m-3" }, { id: "m-1" }], has_more: false };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const port = server.address().port;
  const transport = (url, opts, cb) => http.request({ host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method, headers: opts.headers, signal: opts.signal, agent: false }, cb);
  const answer = await createModelLister({ resolveHost: PUBLIC, transport })({ kind: "anthropic", key: KEY });
  assert.deepEqual(answer, { ok: true, models: [{ id: "m-1", label: "M one" }, { id: "m-2" }, { id: "m-3" }] });
  assert.deepEqual(seen.map((c) => [c.method, new URL(c.url, "http://x").pathname, c.key]), [["GET", "/v1/models", KEY], ["GET", "/v1/models", KEY]]);
  assert.ok(!JSON.stringify(answer).includes(KEY));
});

test("the lister says in words what it could not read, never reads a kind with no list, and judges a compatible service's address first", async (t) => {
  const p = await provider(t, { mode: "auth" });
  const lister = createModelLister({ resolveHost: PUBLIC, transport: p.transport });
  assert.equal((await lister({ kind: "openai", key: KEY })).code, "auth");
  assert.equal((await lister({ kind: "openai", key: "" })).code, "no_key");
  assert.equal((await lister({ kind: "bedrock", key: KEY })).code, "not_listable");
  assert.equal((await lister({ kind: "openai-compatible", baseURL: "not a url", key: KEY })).code, "bad_url");
  const inside = createModelLister({ resolveHost: async () => [{ address: "10.0.0.5", family: 4 }], transport: p.transport });
  assert.equal((await inside({ kind: "openai-compatible", baseURL: "https://llm.example.com/v1", key: KEY })).code, "blocked");
  const garbled = await provider(t, { mode: "garbled" });
  assert.equal((await createModelLister({ resolveHost: PUBLIC, transport: garbled.transport })({ kind: "openai", key: KEY })).code, "unreadable");
});

test("a model that refuses max_tokens passes the test, asked again with max_completion_tokens", async (t) => {
  const p = await provider(t, { mode: "newer" });
  const answer = await run(p, { kind: "openai-compatible", baseURL: "https://llm.example.com/v1", model: "new-model" });
  assert.equal(answer.ok, true);
  assert.equal(p.seen[1].body.max_completion_tokens, 512);
});
