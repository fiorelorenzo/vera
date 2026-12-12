import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { ServiceUnavailableError } from "../../providers/service-subscription.mjs";
import { startModelRelay } from "./model-relay.mjs";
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

const listen = (server, host = "127.0.0.1", port = 0) => new Promise((resolve) => server.listen(port, host, () => resolve(server)));

async function start(plan = "claude") {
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
  relay = await startModelRelay({ path: relayPath, plan, key: KEY, apiKey: () => PROXY_KEY, prefixes: () => prefixes(), proxyUrl: `http://127.0.0.1:${proxy.address().port}` });
}

beforeEach(() => {
  seen = [];
  answers = [];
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
  answers = [{ status: 429, body: { error: "limit" } }, { status: 429, body: { error: "limit" } }, { status: 429, body: { error: "still" } }];
  const last = await post("/v1/messages");
  assert.equal(last.status, 429);
  assert.deepEqual(last.json, { error: "still" });
  seen = [];
  answers = [{ status: 400, body: { error: "bad" } }];
  assert.equal((await post("/v1/messages")).status, 400);
  assert.equal(seen.length, 1, "any other status stops at the first account");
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
