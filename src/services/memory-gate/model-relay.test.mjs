import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { ServiceUnavailableError } from "../../providers/service-subscription.mjs";
import { startModelRelay, usageOf } from "./model-relay.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Built at run time so the secret scan does not read a test value as a key (AGENTS.md, "A secret-shaped literal").
const KEY = `hindsight-key-${"h".repeat(10)}`;
const PROXY_KEY = "proxy-client-key";
let proxy;
let seen;
let answers;
let relay;
let relayPath;
let prefixes;
let rows;

const listen = (server, host = "127.0.0.1", port = 0) => new Promise((resolve) => server.listen(port, host, () => resolve(server)));

async function start(plan = "claude", deps = {}) {
  proxy = await listen(createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ url: req.url, headers: req.headers, body });
      const answer = answers.shift() ?? { status: 200, body: { ok: true } };
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  }));
  // The relay listens on a Unix socket, as it does on the install (the `hindsight-relay` service forwards a port of Hindsight's bridge to it).
  relayPath = join(mkdtempSync(join(tmpdir(), "model-relay-")), "model-relay.sock");
  relay = await startModelRelay({ path: relayPath, plan, key: KEY, apiKey: () => PROXY_KEY, accounts: async () => (await prefixes()).map((prefix) => ({ id: `${prefix}.json`, prefix })), record: async (row) => void rows.push(row), proxyUrl: `http://127.0.0.1:${proxy.address().port}`, ...deps });
}

beforeEach(() => {
  seen = [];
  answers = [];
  rows = [];
  prefixes = async () => ["pfx-a"];
});
afterEach(async () => {
  await relay.close();
  await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections(); });
});

function post(path, { headers = { "x-api-key": KEY }, body = { model: "claude-haiku-5-5", max_tokens: 5, messages: [] }, method = "POST" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: relayPath, path, method, headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(method === "GET" ? undefined : JSON.stringify(body));
  });
}

test("a Claude plan call reaches the proxy as the account given to the memory role: its prefix on the model, the proxy's key, never Hindsight's", async () => {
  await start("claude");
  const res = await post("/v1/messages");
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/v1/messages");
  assert.equal(seen[0].body.model, "pfx-a/claude-haiku-5-5");
  assert.equal(seen[0].headers["x-api-key"], PROXY_KEY);
  assert.ok(!JSON.stringify(seen[0].headers).includes(KEY));
  assert.equal(seen[0].headers["anthropic-version"], "2023-06-01");
});

test("a ChatGPT plan call carries the proxy's key as a bearer", async () => {
  await start("codex");
  const res = await post("/v1/chat/completions", { headers: { authorization: `Bearer ${KEY}` }, body: { model: "gpt-5", messages: [] } });
  assert.equal(res.status, 200);
  assert.equal(seen[0].body.model, "pfx-a/gpt-5");
  assert.equal(seen[0].headers.authorization, `Bearer ${PROXY_KEY}`);
});

test("an account that answers with a limit or a signed-out error is passed over for the next one given to the role, and a last one's answer is the answer", async () => {
  prefixes = async () => ["pfx-a", "pfx-b", "pfx-c"];
  await start();
  answers = [{ status: 429, body: { error: "limit" } }, { status: 401, body: { error: "signed out" } }, { status: 200, body: { ok: "c" } }];
  assert.deepEqual((await post("/v1/messages")).json, { ok: "c" });
  assert.deepEqual(seen.map((s) => s.body.model), ["pfx-a/claude-haiku-5-5", "pfx-b/claude-haiku-5-5", "pfx-c/claude-haiku-5-5"]);
  seen = [];
  answers = [{ status: 400, body: { error: "bad" } }];
  assert.equal((await post("/v1/messages")).status, 400);
  assert.equal(seen.length, 1, "a request at fault stops at the first account and is Hindsight's to see");
});

test("when no account answers, the call is one Hindsight tries again, the work is held, and the payer says so until the hold ends", async () => {
  let at = Date.now();
  const cases = [
    { status: 401, body: { error: "signed out" }, waits: 15 * 60_000 },
    { status: 403, body: { error: "blocked" }, waits: 15 * 60_000 },
    { status: 404, body: { error: "unknown provider for model" }, waits: 15 * 60_000 },
    { status: 429, body: { error: { code: "model_cooldown", reset_seconds: 1200 } }, waits: 1200_000 },
    { status: 500, body: { error: "auth_not_found" }, waits: 60_000 },
    { status: 503, body: { error: "auth_unavailable" }, waits: 60_000 },
    { status: 400, body: { error: "invalid_grant" }, waits: 15 * 60_000 },
  ];
  await start("claude", { now: () => at, payer: { settle: async () => ({ installation: true }) } });
  const ask = async () => (await post("/v1/payer", { body: { bank: "vera-team", background: true } })).json;
  assert.deepEqual(await ask(), { payer: "installation" });
  for (const { status, body, waits } of cases) {
    answers = [{ status, body }];
    seen = [];
    assert.equal((await post("/v1/messages")).status, 503, `${status}`);
    const held = await ask();
    assert.equal(held.payer, "wait", `${status}`);
    assert.equal(Date.parse(held.retryAt) - at, waits, `${status}`);
    assert.equal((await post("/v1/messages")).status, 503);
    assert.equal(seen.length, 1, "nothing more is sent while it is held");
    // Past the hold the relay tries the account itself, on one token: still out, Hindsight is not told to go on.
    at += waits + 1;
    answers = [{ status, body }];
    assert.equal((await ask()).payer, "wait", `${status} still`);
    assert.equal(seen.at(-1).body.max_tokens, 1);
    at += waits + 1;
    assert.deepEqual(await ask(), { payer: "installation" }, "and it goes on by itself");
  }
});

test("the payer waits while the installation's plan has no account that works, and a proxy that does not answer is asked soon", async () => {
  await start("claude", { payer: { settle: async () => ({ installation: true }) } });
  const ask = async () => (await post("/v1/payer", { body: { bank: "vera-team", background: true } })).json;
  prefixes = async () => { throw new ServiceUnavailableError("no Claude account is given", "no_account"); };
  assert.equal((await ask()).payer, "wait");
  prefixes = async () => { throw new ServiceUnavailableError("cannot read the accounts", "proxy_down"); };
  const down = await ask();
  assert.ok(Date.parse(down.retryAt) - Date.now() <= 60_000 && down.payer === "wait");
  await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections(); });
  prefixes = async () => ["pfx-a"];
  assert.equal((await post("/v1/messages")).status, 503, "a proxy that is not there is not the end of the work");
  assert.equal((await ask()).payer, "wait");
});

test("no account given to the memory role is a 503 with the reason, and nothing reaches the proxy", async () => {
  prefixes = async () => { throw new ServiceUnavailableError('no Claude account is given to the "memory" service: give it one in Settings', "no_account"); };
  await start();
  const res = await post("/v1/messages");
  assert.equal(res.status, 503);
  assert.match(res.json.error.message, /no Claude account is given to the "memory" service/);
  assert.equal(seen.length, 0);
});

test("a wrong key, another path and a method other than POST are refused before the proxy is asked", async () => {
  await start();
  assert.equal((await post("/v1/messages", { headers: { "x-api-key": "nope" } })).status, 401);
  assert.equal((await post("/v1/messages", { headers: {} })).status, 401);
  assert.equal((await post("/v8/management/credentials")).status, 404);
  assert.equal((await post("/v1/chat/completions")).status, 404, "a Claude plan is not served the other plan's path");
  assert.equal((await post("/v1/messages", { method: "GET" })).status, 404);
  assert.equal((await post("/v1/messages", { body: { max_tokens: 1 } })).status, 400, "a request that names no model");
  assert.equal(seen.length, 0);
});

test("an answered call is counted once, with the account that answered and what the answer says it used; a refused one is not counted", async () => {
  prefixes = async () => ["pfx-a", "pfx-b"];
  await start();
  answers = [{ status: 429, body: {} }, { status: 200, body: { usage: { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 5 } } }, { status: 400, body: { error: "bad" } }];
  await post("/v1/messages");
  await post("/v1/messages");
  assert.deepEqual(rows, [{ model: "claude-haiku-5-5", accountId: "pfx-b.json", usage: { inputTokens: 40, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 0 } }]);
});

test("usage is read from a whole answer and from a stream's events, and what OpenAI counts as cached is not counted twice", () => {
  assert.deepEqual(usageOf(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 60 } } })), { inputTokens: 40, outputTokens: 9, cacheReadTokens: 60, cacheWriteTokens: 0 });
  const stream = ['event: message_start', 'data: {"message":{"usage":{"input_tokens":12,"output_tokens":1}}}', 'event: message_delta', 'data: {"usage":{"output_tokens":30}}', "data: [DONE]", ""].join("\n");
  assert.deepEqual(usageOf(stream), { inputTokens: 12, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(usageOf('{"ok":true}'), null);
});
