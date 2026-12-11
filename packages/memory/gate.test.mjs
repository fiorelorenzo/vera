import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGate } from "./gate.mjs";
import { issueRunToken, lookupRunToken, revokeRunTokens } from "./run-tokens.mjs";
import { MAX_KEYS_PER_BANK, createKey } from "./memory-keys.mjs";

const HINDSIGHT_KEY = "real-hindsight-key-never-seen-by-callers";
const HEAD_KEY = "h".repeat(40);

let fake;
let gate;
let runsDir;
let seen;
let configs; // each bank's config as the fake Hindsight keeps it; the gate's own reads and writes of it
let configCalls;
let configPatchStatus;
let clock;

/** A fake Hindsight on an ephemeral port: records each request, answers JSON, or an SSE stream for `?sse`. */
function startFake() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/default/banks") {
          configCalls.push({ method: "LIST", bank: null });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ banks: Object.keys(configs).map((bank_id) => ({ bank_id })) }));
          return;
        }
        const config = /^\/v1\/default\/banks\/([^/]+)\/config$/.exec(req.url);
        if (config) {
          const bank = decodeURIComponent(config[1]);
          configCalls.push({ method: req.method, bank, auth: req.headers.authorization, body: text === "" ? null : JSON.parse(text) });
          if (req.method === "PATCH") {
            if (configPatchStatus !== 200) { res.writeHead(configPatchStatus); res.end("no"); return; }
            configs[bank] = { ...configs[bank], ...JSON.parse(text).updates };
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bank_id: bank, config: configs[bank] ?? {} }));
          return;
        }
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: text === "" ? null : JSON.parse(text) });
        const toolResult = /[?&]result=(error|success|flagged)-(json|sse)/.exec(req.url);
        if (toolResult) {
          const [, kind, shape] = toolResult;
          const text = kind === "success" ? JSON.stringify({ status: "success", items_count: 1 }) : JSON.stringify({ status: "error", message: "could not resize shared memory segment" });
          const message = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(kind === "flagged" ? { isError: true } : {}) } };
          if (shape === "sse") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(message));
          }
          return;
        }
        if (req.url.includes("sse")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("event: message\ndata: one\n\n");
          setTimeout(() => res.end("event: message\ndata: two\n\n"), 150);
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-1" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

beforeEach(async () => {
  seen = [];
  configs = {};
  configCalls = [];
  configPatchStatus = 200;
  clock = 1_000_000;
  runsDir = mkdtempSync(join(tmpdir(), "memory-gate-"));
  fake = await startFake();
  gate = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, runsDir, now: () => clock });
});

afterEach(async () => {
  await gate.close();
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  rmSync(runsDir, { recursive: true, force: true });
});

function call(path, { method = "POST", token = HEAD_KEY, body, headers = {}, contentType = "application/json", rawBody } = {}) {
  return new Promise((resolve, reject) => {
    const payload = rawBody ?? (body === undefined ? null : JSON.stringify(body));
    const req = request({ host: "127.0.0.1", port: gate.port, path, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload && contentType ? { "content-type": contentType } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push({ at: Date.now(), data: c }));
      res.on("end", () => {
        const text = Buffer.concat(chunks.map((c) => c.data)).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, chunks });
      });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

const rpc = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("the head key reaches the bank in the URL and the forwarded request carries the real key, never the head key", async () => {
  const res = await call("/mcp/sam/", { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, headers: { "mcp-session-id": "abc", accept: "application/json, text/event-stream" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["mcp-session-id"], "s-1", "response headers come back");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/mcp/sam/");
  assert.equal(seen[0].headers.authorization, `Bearer ${HINDSIGHT_KEY}`);
  assert.equal(seen[0].headers["mcp-session-id"], "abc", "other headers are forwarded");
  assert.ok(!JSON.stringify(seen[0].headers).includes(HEAD_KEY));
  assert.ok(!res.text.includes(HINDSIGHT_KEY));
});

test("a retain call gets the X-Memory-Tags tags unioned into its tags (also sync_retain, and inside a JSON-RPC batch)", async () => {
  const headers = { "x-memory-tags": "client:acme, project:site" };
  await call("/mcp/sam/", { headers, body: rpc("retain", { content: "a", tags: ["preference", "client:acme"] }) });
  await call("/mcp/sam/", { headers, body: rpc("sync_retain", { content: "b" }) });
  await call("/mcp/sam/", { headers, body: [rpc("recall", { query: "q" }, 1), rpc("retain", { content: "c", tags: ["x"] }, 2), rpc("sync_retain", { content: "d" }, 3)] });
  assert.deepEqual(seen[0].body.params.arguments.tags, ["preference", "client:acme", "project:site"]);
  assert.deepEqual(seen[1].body.params.arguments.tags, ["client:acme", "project:site"]);
  assert.equal(seen[2].body[0].params.arguments.tags, undefined, "a read is not tagged");
  assert.deepEqual(seen[2].body[1].params.arguments.tags, ["x", "client:acme", "project:site"]);
  assert.deepEqual(seen[2].body[2].params.arguments.tags, ["client:acme", "project:site"]);
});

test("an invalid X-Memory-Tags value is 400 and nothing is forwarded", async () => {
  const res = await call("/mcp/sam/", { headers: { "x-memory-tags": "Not A Tag" }, body: rpc("retain", { content: "a" }) });
  assert.equal(res.status, 400);
  assert.equal(seen.length, 0);
});

test("a run token reaches only its own bank; its tags come from the token, an X-Memory-Tags header is ignored", async () => {
  const token = issueRunToken({ runsDir, runId: "run-1", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
  const other = await call("/mcp/someone-else/", { token, body: rpc("recall", { query: "q" }) });
  assert.equal(other.status, 403);
  const rest = await call("/v1/default/banks/someone-else/memories/recall", { token, body: { query: "q" } });
  assert.equal(rest.status, 403);
  assert.equal(seen.length, 0, "nothing was forwarded");
  const own = await call("/mcp/sam/", { token, headers: { "x-memory-tags": "client:forged" }, body: rpc("retain", { content: "a" }) });
  assert.equal(own.status, 200);
  assert.deepEqual(seen[0].body.params.arguments.tags, ["project:repo"]);
});

test("memory keys: the head makes, lists and revokes a person's keys; a key reaches that bank only, adds no tags, never the cleanup, the keys or the agents' socket", async () => {
  const keysDir = mkdtempSync(join(tmpdir(), "memory-keys-"));
  const socket = join(mkdtempSync(join(tmpdir(), "gate-sock-")), "memory.sock");
  const statuses = [];
  const cleanup = { start: () => { statuses.push("started"); return "started"; }, status: () => ({ running: false }) };
  const withKeys = await startGate({ port: 0, workerSocket: socket, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, keysDir, runsDir, now: () => clock, cleanup });
  const at = (path, opts = {}) => new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const req = request({ ...(opts.socketPath ? { socketPath: opts.socketPath } : { host: "127.0.0.1", port: withKeys.port }), path, method: opts.method ?? "POST", headers: { authorization: `Bearer ${opts.token ?? HEAD_KEY}`, ...(payload ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* empty */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
  try {
    const made = await at("/keys/sam", { body: { name: "  laptop  " } });
    assert.equal(made.status, 201);
    const { token, key } = made.json;
    assert.match(token, /^mk_[0-9a-f]{64}$/);
    assert.equal(key.name, "laptop");
    assert.equal(key.prefix, token.slice(0, 11));
    assert.ok(!readdirSync(keysDir).some((f) => readFileSync(join(keysDir, f), "utf8").includes(token)), "the key itself is written nowhere");
    assert.equal((await at("/keys/sam", { body: { name: "" } })).status, 400);
    assert.deepEqual((await at("/keys/sam", { method: "GET" })).json.keys.map((k) => k.id), [key.id]);
    assert.deepEqual((await at("/keys/someone-else", { method: "GET" })).json.keys, [], "another person's list does not show it");

    assert.equal((await at("/mcp/sam/", { token, headers: { "x-memory-tags": "client:forged" }, body: rpc("retain", { content: "from omp", tags: ["project:site"] }) })).status, 200);
    assert.deepEqual(seen.at(-1).body.params.arguments.tags, ["project:site"], "its own tags stay, a header adds none");
    assert.equal(seen.at(-1).headers.authorization, `Bearer ${HINDSIGHT_KEY}`);
    assert.equal((await at("/v1/default/banks/sam/memories/recall", { token, body: { query: "q" } })).status, 200);
    assert.ok((await at("/keys/sam", { method: "GET" })).json.keys[0].lastUsedAt, "a use is recorded");
    const forwarded = seen.length;
    assert.equal((await at("/mcp/someone-else/", { token, body: rpc("recall", { query: "q" }) })).status, 403);
    assert.equal((await at("/v1/default/banks/sam", { token, method: "DELETE" })).status, 403);
    const before = seen.length;
    assert.equal((await at("/v1/default/banks/sam/memories/m1", { token, method: "PATCH", body: { state: "invalidated", reason: "x" } })).status, 403, "a memory key does not invalidate a memory");
    assert.equal((await at("/v1/default/banks/someone-else/memories/m1", { token, method: "PATCH", body: { state: "invalidated" } })).status, 403, "nor in another person's bank");
    assert.equal(seen.length, before, "neither reached Hindsight");
    assert.equal((await at("/cleanup/sam", { token })).status, 403);
    assert.deepEqual(statuses, [], "no cleanup was started");
    assert.equal((await at("/keys/sam", { token, body: { name: "next" } })).status, 403, "a key cannot mint another");
    assert.equal((await at("/keys/sam", { token, method: "GET" })).status, 403);
    assert.equal((await at("/mcp/sam/", { token, socketPath: socket, body: rpc("recall", { query: "q" }) })).status, 401, "the agents' socket does not know it");

    assert.equal((await at(`/keys/someone-else/${key.id}`, { method: "DELETE" })).status, 404, "another person cannot revoke it");
    assert.equal((await at(`/keys/sam/${key.id}`, { method: "DELETE" })).status, 204);
    assert.equal((await at("/mcp/sam/", { token, body: rpc("recall", { query: "q" }) })).status, 401, "a revoked key is refused at once");
    assert.equal((await at(`/mcp/sam/`, { token: `mk_${"a".repeat(64)}`, body: rpc("recall", { query: "q" }) })).status, 401);
    assert.equal(seen.length, forwarded, "nothing refused was forwarded");
    assert.deepEqual((await at("/keys/sam", { method: "GET" })).json.keys, []);
    assert.equal((await at("/v1/default/banks/sam/memories/m1", { method: "PATCH", body: { state: "invalidated", reason: "removed from the memory page" } })).status, 200, "the head's key does");
    assert.deepEqual(seen.at(-1).body, { state: "invalidated", reason: "removed from the memory page" });
  } finally {
    await withKeys.close();
    rmSync(keysDir, { recursive: true, force: true });
  }
});

test("memory keys: at most 20 per archive, and a key file holds no key", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-keys-"));
  try {
    for (let i = 0; i < MAX_KEYS_PER_BANK; i += 1) createKey({ dir, bank: "sam", name: `k${i}` });
    assert.throws(() => createKey({ dir, bank: "sam", name: "one more" }), (err) => err.status === 409);
    assert.equal(createKey({ dir, bank: "other", name: "theirs" }).key.name, "theirs", "the limit is per archive");
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool call that names another bank is refused, whoever calls", async () => {
  const res = await call("/mcp/sam/", { body: rpc("recall", { query: "q", bank_id: "other" }) });
  assert.equal(res.status, 403);
  assert.equal(seen.length, 0);
});

test("delete_bank, clear_memories and update_bank are refused (MCP, alone or in a batch); DELETE of a bank is refused (REST)", async () => {
  for (const name of ["delete_bank", "clear_memories", "update_bank"]) {
    const res = await call("/mcp/sam/", { body: rpc(name, {}, 7) });
    assert.equal(res.status, 403, name);
    assert.equal(res.json.id, 7);
    assert.match(res.json.error.message, new RegExp(name));
  }
  const batch = await call("/mcp/sam/", { body: [rpc("recall", { query: "q" }, 1), rpc("delete_bank", {}, 2)] });
  assert.equal(batch.status, 403);
  assert.equal((await call("/v1/default/banks/sam", { method: "DELETE" })).status, 403);
  assert.equal((await call("/v1/default/banks/sam/memories", { method: "DELETE" })).status, 403);
  assert.equal((await call("/v1/default/banks/sam/observations", { method: "DELETE" })).status, 403);
  assert.equal((await call("/v1/default/banks/sam", { method: "PATCH", body: {} })).status, 403);
  // Hindsight 1.2's whole-bank routes (LOR-888): an archive in or out, a copy into an unguarded bank, a name pointed at this bank.
  for (const [method, path] of [["POST", "/transfer/import"], ["POST", "/transfer/export"], ["POST", "/clone"], ["POST", "/aliases"], ["PATCH", "/aliases/x"], ["DELETE", "/aliases/x"], ["GET", "/aliases"]]) {
    assert.equal((await call(`/v1/default/banks/sam${path}`, { method, ...(method === "GET" || method === "DELETE" ? {} : { body: {} }) })).status, 403, `${method} ${path}`);
  }
  assert.equal(seen.length, 0, "nothing reached Hindsight");
});

test("an encoded, doubled or empty path segment cannot slip past the REST deny rules or the tagging", async () => {
  const token = issueRunToken({ runsDir, runId: "run-enc", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
  for (const who of [HEAD_KEY, token]) {
    assert.equal((await call("/v1/default/banks/sam/%6Demories", { token: who, method: "DELETE" })).status, 403, "%6Demories");
    assert.equal((await call("/v1/default/banks/sam/%6d%65mories", { token: who, method: "DELETE" })).status, 403, "two escapes");
    assert.equal((await call("/v1/default/banks/sam//memories", { token: who, method: "DELETE" })).status, 403, "//memories");
    assert.equal((await call("/v1/default/banks/sam/./memories", { token: who, method: "DELETE" })).status, 403, "./memories");
    assert.equal((await call("/v1/default/banks/sam/%69mport", { token: who, body: {} })).status, 403, "%69mport");
    assert.equal((await call("/v1/default/banks/sam/%69mport/x", { token: who, body: {} })).status, 403, "%69mport/x");
    for (const bad of ["memories%2F", "memories%5C", "%252e%252e", "memories%252F", "%zz"]) {
      assert.equal((await call(`/v1/default/banks/sam/${bad}`, { token: who, method: "DELETE" })).status, 400, bad);
    }
    assert.equal((await call("/v1/default/banks/sam/%2e%2e/other/memories", { token: who, method: "DELETE" })).status, 403, "an encoded dot segment is folded by the URL parser before the gate sees it");
    assert.equal((await call("/v1/default/banks/%252e%252e/memories", { token: who, method: "DELETE" })).status, 400, "double-encoded dot bank");
    assert.equal((await call("/mcp/%2e%2e/", { token: who, body: rpc("recall", {}) })).status, 404, "dot bank over MCP");
  }
  assert.equal(seen.length, 0, "nothing reached Hindsight");
  // A harmless call by an escaped name is canonicalised and still tagged.
  const res = await call("/v1/default/banks/sam/%6Demories", { token, body: { items: [{ content: "a" }] } });
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "/v1/default/banks/sam/memories", "forwarded on the rebuilt path");
  assert.deepEqual(seen[0].body, { items: [{ content: "a", tags: ["project:repo"] }] });
  await call("/v1/default/banks/sam//memories/", { token, body: { items: [{ content: "b" }] } });
  assert.equal(seen[1].url, "/v1/default/banks/sam/memories");
  assert.deepEqual(seen[1].body.items[0].tags, ["project:repo"]);
  await call("/v1/default/banks/sam/documents/a%20b", { token, method: "PATCH", body: { tags: ["x"] } });
  assert.equal(seen[2].url, "/v1/default/banks/sam/documents/a%20b", "a legitimate escape is re-encoded");
  assert.deepEqual(seen[2].body.tags, ["x", "project:repo"]);
  await call("/mcp/s%61m/", { body: rpc("recall", {}) });
  assert.equal(seen[3].url, "/mcp/sam/");
});

test("a run token cannot invalidate or restore a memory, only edit its tags", async () => {
  const token = issueRunToken({ runsDir, runId: "run-state", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
  const before = seen.length;
  assert.equal((await call("/v1/default/banks/sam/memories/m1", { token, method: "PATCH", body: { state: "invalidated", reason: "x" } })).status, 403);
  assert.equal((await call("/v1/default/banks/other/memories/m1", { token, method: "PATCH", body: { state: "invalidated" } })).status, 403);
  assert.equal(seen.length, before);
  assert.equal((await call("/v1/default/banks/sam/memories/m1", { token, method: "PATCH", body: { tags: ["x"] } })).status, 200);
});

test("a write body is parsed as JSON and tagged whatever its content-type says; unparsable is 400", async () => {
  const token = issueRunToken({ runsDir, runId: "run-ct", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
  const payload = JSON.stringify({ items: [{ content: "a" }] });
  for (const contentType of [null, "text/plain"]) {
    const res = await call("/v1/default/banks/sam/memories", { token, contentType, rawBody: payload });
    assert.equal(res.status, 200, String(contentType));
  }
  assert.deepEqual(seen.map((s) => s.body.items[0].tags), [["project:repo"], ["project:repo"]]);
  await call("/v1/default/banks/sam/memories/m1", { token, method: "PATCH", contentType: null, rawBody: JSON.stringify({ tags: ["x"] }) });
  assert.deepEqual(seen[2].body.tags, ["x", "project:repo"]);
  const bad = await call("/v1/default/banks/sam/memories", { token, contentType: null, rawBody: "not json" });
  assert.equal(bad.status, 400);
  assert.equal(seen.length, 3);
});

test("update_memory gets the caller's tags unioned into an array of tags, like REST PATCH", async () => {
  const token = issueRunToken({ runsDir, runId: "run-um", bank: "sam", tags: ["client:acme"], ttlMs: 60_000, now: clock });
  await call("/mcp/sam/", { token, body: rpc("update_memory", { memory_id: "m", tags: ["lesson"] }) });
  assert.deepEqual(seen[0].body.params.arguments.tags, ["lesson", "client:acme"]);
  await call("/mcp/sam/", { token, body: rpc("update_memory", { memory_id: "m", content: "c" }) });
  assert.equal("tags" in seen[1].body.params.arguments, false, "an edit that leaves tags alone is not given any");
});

test("a bank can be read and created (GET, PUT) and its memories recalled over REST", async () => {
  assert.equal((await call("/v1/default/banks/sam", { method: "GET" })).status, 200);
  assert.equal((await call("/v1/default/banks/sam", { method: "PUT", body: { mission: "m" } })).status, 200);
  assert.equal((await call("/v1/default/banks/sam/memories/recall", { body: { query: "q" } })).status, 200);
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), ["GET /v1/default/banks/sam", "PUT /v1/default/banks/sam", "POST /v1/default/banks/sam/memories/recall"]);
  assert.deepEqual(seen[1].body, { mission: "m" });
});

test("a recall prefers observations unless the caller says otherwise (MCP and REST), so a model does not read a fact and the observation that repeats it", async () => {
  await call("/mcp/sam/", { body: [rpc("recall", { query: "q" }, 1), rpc("recall", { query: "q", prefer_observations: false }, 2), rpc("reflect", { query: "q" }, 3)] });
  await call("/v1/default/banks/sam/memories/recall", { body: { query: "q" } });
  await call("/v1/default/banks/sam/memories/recall", { body: { query: "q", prefer_observations: false } });
  assert.equal(seen[0].body[0].params.arguments.prefer_observations, true);
  assert.equal(seen[0].body[1].params.arguments.prefer_observations, false, "the caller's choice is kept");
  assert.equal(seen[0].body[2].params.arguments.prefer_observations, undefined, "only recall takes the flag");
  assert.deepEqual(seen[1].body, { query: "q", prefer_observations: true });
  assert.deepEqual(seen[2].body, { query: "q", prefer_observations: false });
});

test("REST retain (POST .../memories) gets the run's tags on every item", async () => {
  const token = issueRunToken({ runsDir, runId: "run-2", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
  await call("/v1/default/banks/sam/memories", { token, body: { async: true, items: [{ content: "a" }, { content: "b", tags: ["lesson"], context: "c" }] } });
  assert.deepEqual(seen[0].body, { async: true, items: [{ content: "a", tags: ["project:repo"] }, { content: "b", tags: ["lesson", "project:repo"], context: "c" }] });
  assert.equal(seen[0].headers.authorization, `Bearer ${HINDSIGHT_KEY}`);
});

test("the listener on the agents' socket serves run tokens and refuses the head key, so an agent's container never holds a way to read every archive", async () => {
  const socket = join(mkdtempSync(join(tmpdir(), "gate-sock-")), "memory.sock");
  const onBridge = await startGate({ port: 0, workerSocket: socket, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, runsDir, now: () => clock });
  try {
    assert.equal(statSync(socket).mode & 0o777, 0o660, "the services and the agents' containers are uid 1000, and nobody else connects");
    const token = issueRunToken({ runsDir, runId: "run-bridge", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
    const via = (bearer, path = "/mcp/sam/") => new Promise((resolve, reject) => {
      const req = request({ socketPath: socket, path, method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(JSON.stringify(rpc("retain", { content: "from a container" })));
    });
    assert.equal(await via(token), 200);
    assert.deepEqual(seen.at(-1).body.params.arguments.tags, ["project:repo"], "the token's tags are put on the write there too");
    assert.equal(await via(HEAD_KEY), 401);
    assert.equal(await via(token, "/mcp/other/"), 403);
    assert.equal(seen.length, 1, "only the run token's call was forwarded");
  } finally {
    await onBridge.close();
    assert.equal(existsSync(socket), false, "closing takes the socket away");
  }
});

test("a worker socket in a directory that is not there stops the gate with the path in the words, and leaves no listener on the loopback", async () => {
  const missing = join(mkdtempSync(join(tmpdir(), "gate-sock-")), "no-such-dir", "memory.sock");
  await assert.rejects(startGate({ port: 0, workerSocket: missing, hindsightUrl: "http://127.0.0.1:1", hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, runsDir }), (err) => err.message.includes(missing) && /directory does not exist/.test(err.message));
});

test("an expired or revoked run token is 401; no key at all, and a wrong key, are 401", async () => {
  const expiring = issueRunToken({ runsDir, runId: "run-3", bank: "sam", tags: [], ttlMs: 1000, now: clock });
  const revoked = issueRunToken({ runsDir, runId: "run-4", bank: "sam", tags: [], ttlMs: 60_000, now: clock });
  assert.equal((await call("/mcp/sam/", { token: expiring, body: rpc("recall", {}) })).status, 200);
  seen.length = 0;
  clock += 2000;
  assert.equal((await call("/mcp/sam/", { token: expiring, body: rpc("recall", {}) })).status, 401);
  assert.equal(revokeRunTokens({ runsDir, runId: "run-4" }), 1);
  assert.equal((await call("/mcp/sam/", { token: revoked, body: rpc("recall", {}) })).status, 401);
  assert.equal((await call("/mcp/sam/", { token: null, body: rpc("recall", {}) })).status, 401);
  assert.equal((await call("/mcp/sam/", { token: "x".repeat(40), body: rpc("recall", {}) })).status, 401);
  assert.equal(seen.length, 0);
});

test("only the bank endpoints are served: listing banks and reading a chunk by id are not", async () => {
  assert.equal((await call("/v1/default/banks", { method: "GET" })).status, 404);
  assert.equal((await call("/v1/default/chunks/abc", { method: "GET" })).status, 404);
  assert.equal((await call("/mcp/", { body: rpc("recall", {}) })).status, 404);
  assert.equal(seen.length, 0);
});

test("an SSE response streams through unchanged", async () => {
  const res = await call("/mcp/sam/?sse=1", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.equal(res.text, "event: message\ndata: one\n\nevent: message\ndata: two\n\n");
  assert.ok(res.chunks.length >= 2 && res.chunks.at(-1).at - res.chunks[0].at >= 100, "the first event arrived before the stream ended");
});

for (const shape of ["json", "sse"]) {
  const dataOf = (res) => (shape === "sse" ? JSON.parse(/^data: (.*)$/m.exec(res.text)[1]) : res.json);

  test(`a retain that Hindsight answers with status "error" in its text comes back isError: true, message kept (${shape})`, async () => {
    const res = await call(`/mcp/sam/?result=error-${shape}`, { body: rpc("retain", { content: "a" }) });
    assert.equal(res.status, 200);
    const message = dataOf(res);
    assert.equal(message.result.isError, true);
    assert.equal(JSON.parse(message.result.content[0].text).message, "could not resize shared memory segment");
  });

  test(`a successful retain result, and one already flagged, are left as they are (${shape})`, async () => {
    const ok = dataOf(await call(`/mcp/sam/?result=success-${shape}`, { body: rpc("retain", { content: "a" }) }));
    assert.equal(ok.result.isError, undefined);
    assert.deepEqual(JSON.parse(ok.result.content[0].text), { status: "success", items_count: 1 });
    const flagged = dataOf(await call(`/mcp/sam/?result=flagged-${shape}`, { body: rpc("retain", { content: "a" }) }));
    assert.equal(flagged.result.isError, true);
  });
}

test("Hindsight not answering is 502, not a hang", async () => {
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  fake = await startFake();
  const dead = await startGate({ port: 0, hindsightUrl: "http://127.0.0.1:1", hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, runsDir });
  const res = await new Promise((resolve) => request({ host: "127.0.0.1", port: dead.port, path: "/mcp/sam/", method: "GET", headers: { authorization: `Bearer ${HEAD_KEY}` } }, (r) => { r.resume(); resolve(r.statusCode); }).end());
  await dead.close();
  assert.equal(res, 502);
});

test("run tokens: stored by hash with mode 0600, unknown and malformed tokens look up as null", () => {
  const token = issueRunToken({ runsDir, runId: "r", bank: "b", tags: ["a:b"], ttlMs: 1000, now: clock });
  assert.deepEqual(lookupRunToken({ runsDir, token, now: clock }), { bank: "b", tags: ["a:b"] });
  assert.equal(lookupRunToken({ runsDir, token: "../../etc/passwd", now: clock }), null);
  assert.equal(lookupRunToken({ runsDir, token: "0".repeat(64), now: clock }), null);
  assert.equal(statSync(runsDir).mode & 0o777, 0o700);
});

test("the first request for a bank turns Memory Defense on for it (a later person's bank, which Hindsight makes on their first write), once, before anything is forwarded", async () => {
  const retain = rpc("retain", { content: "x" });
  const first = await call("/mcp/sam-owner-u2/", { body: retain });
  assert.equal(first.status, 200);
  assert.deepEqual(configCalls.map((c) => c.method), ["GET", "PATCH", "GET"], "read, write the policy, read it back");
  assert.equal(configCalls[1].auth, `Bearer ${HINDSIGHT_KEY}`, "with the gate's own key");
  assert.deepEqual(configs["sam-owner-u2"].memory_defense, { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] });
  assert.equal(seen.length, 1);
  await call("/mcp/sam-owner-u2/", { body: retain });
  assert.equal(configCalls.length, 3, "the second request does not touch the config again");
  await call("/v1/default/banks/other/memories", { body: { items: [{ content: "y" }] } });
  assert.equal(configCalls.filter((c) => c.bank === "other" && c.method === "PATCH").length, 1, "each bank, over REST too");
});

test("a read of a bank Hindsight does not have creates nothing and passes through; a read of one it has gets the policy", async () => {
  const read = await call("/mcp/nobody-owner-u9/", { body: rpc("recall", { query: "x" }) });
  assert.equal(read.status, 200);
  const rest = await call("/v1/default/banks/nobody-owner-u9/memories/recall", { body: { query: "x" } });
  assert.equal(rest.status, 200);
  const get = await call("/v1/default/banks/nobody-owner-u9/config", { method: "GET" });
  assert.equal(get.status, 200);
  assert.deepEqual(Object.keys(configs), [], "no bank was made by a read");
  assert.ok(!configCalls.some((c) => c.method === "PATCH"), "the gate wrote no config");
  assert.equal(seen.length, 2, "the reads were forwarded (the config read is the fake's own)");
  configs.known = {};
  await call("/mcp/known/", { body: rpc("recall", { query: "x" }) });
  assert.equal(configs.known.memory_defense.enabled, true);
});

test("a bank that already has Memory Defense on is left alone", async () => {
  configs.sam = { memory_defense: { enabled: true, rules: [{ on: "sensitive_data", action: "block" }] } };
  await call("/mcp/sam/", { body: rpc("recall", { query: "x" }) });
  assert.deepEqual(configCalls.map((c) => c.method), ["LIST", "GET"]);
  assert.equal(configs.sam.memory_defense.rules[0].action, "block");
});

test("when the policy cannot be written the request is 503, nothing is forwarded and the next request tries again", async () => {
  configPatchStatus = 500;
  const refused = await call("/mcp/sam-owner-u3/", { body: rpc("retain", { content: "x" }) });
  assert.equal(refused.status, 503);
  assert.equal(seen.length, 0);
  configPatchStatus = 200;
  const retried = await call("/mcp/sam-owner-u3/", { body: rpc("retain", { content: "x" }) });
  assert.equal(retried.status, 200);
  assert.equal(seen.length, 1);
});

// LOR-934: one memory server for the person, and the voice that writes through it says whose tags a write carries. The head names the agent in each call's `_meta`
// (a tool's own arguments cannot reach it); the gate maps the agent to a voice's tags (`voices`), and a caller that is not the head is never given a voice's.
const AGENT_META = "assistant/agentId";
const rpcAs = (agent, name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { [AGENT_META]: agent } } });

/** `body` through a gate that knows two voices: the chat voice (no client) and a voice that works for `acme`; any other agent is no voice of a tenant that has a client voice. */
async function throughVoiceGate(run) {
  const voices = (agent) => ({ agent_chat: [], agent_acme: ["client:acme"] })[agent] ?? null;
  const own = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, runsDir, now: () => clock, voices });
  const saved = gate;
  gate = own;
  try {
    await run();
  } finally {
    gate = saved;
    await own.close();
  }
}

test("a write through the client voice is stored with its client tag, a write through the chat voice without it, on the same one bank", async () => {
  await throughVoiceGate(async () => {
    await call("/mcp/sam/", { body: rpcAs("agent_acme", "retain", { content: "a", tags: ["preference"] }) });
    await call("/mcp/sam/", { body: rpcAs("agent_acme", "sync_retain", { content: "b" }) });
    await call("/mcp/sam/", { body: rpcAs("agent_chat", "retain", { content: "c", tags: ["preference"] }) });
    await call("/mcp/sam/", { body: rpcAs("agent_acme", "update_memory", { memory_id: "m1", tags: ["lesson"] }) });
    await call("/mcp/sam/", { body: [rpcAs("agent_chat", "retain", { content: "d" }, 1), rpcAs("agent_acme", "retain", { content: "e" }, 2)] });
    assert.deepEqual(seen[0].body.params.arguments.tags, ["preference", "client:acme"]);
    assert.deepEqual(seen[1].body.params.arguments.tags, ["client:acme"]);
    assert.deepEqual(seen[2].body.params.arguments.tags, ["preference"], "the chat voice's write carries no client tag");
    assert.deepEqual(seen[3].body.params.arguments.tags, ["lesson", "client:acme"]);
    assert.equal(seen[4].body[0].params.arguments.tags, undefined, "in one batch each message has its own voice's tags");
    assert.deepEqual(seen[4].body[1].params.arguments.tags, ["client:acme"]);
    for (const request of seen) assert.ok(!JSON.stringify(request.body).includes(AGENT_META), "Hindsight never sees the agent the head named");
    assert.ok(seen.every((request) => request.url === "/mcp/sam/"));
  });
});

test("a voice's tags are added to the mount's own (a group memory's author) and to the model's", async () => {
  await throughVoiceGate(async () => {
    await call("/mcp/team/", { headers: { "x-memory-tags": "by:u1" }, body: rpcAs("agent_acme", "retain", { content: "a", tags: ["by:forged"] }) });
    assert.deepEqual(seen[0].body.params.arguments.tags, ["by:forged", "by:u1", "client:acme"]);
  });
});

test("a model cannot name its own voice: a value in the tool's arguments is not the agent, and no agent is no voice", async () => {
  await throughVoiceGate(async () => {
    await call("/mcp/sam/", { body: rpc("retain", { content: "a", _meta: { [AGENT_META]: "agent_acme" }, agent_id: "agent_acme", [AGENT_META]: "agent_acme" }) });
    await call("/mcp/sam/", { body: rpc("retain", { content: "b" }) });
    assert.equal(seen[0].body.params.arguments.tags, undefined, "an agent named inside the arguments is not read");
    assert.equal(seen[1].body.params.arguments.tags, undefined, "a call with no agent carries no voice's tags");
  });
});

test("a write by an agent that is no voice of a tenant with a client voice is refused, naming nothing forwarded; its reads pass", async () => {
  await throughVoiceGate(async () => {
    const refused = await call("/mcp/sam/", { body: rpcAs("agent_unknown", "retain", { content: "a" }, 7) });
    assert.equal(refused.status, 403);
    assert.match(refused.json.error.message, /not a voice of the tenant/);
    assert.equal(refused.json.id, 7);
    assert.equal(seen.length, 0);
    const read = await call("/mcp/sam/", { body: rpcAs("agent_unknown", "recall", { query: "q" }) });
    assert.equal(read.status, 200);
    assert.equal(seen.length, 1);
    assert.ok(!JSON.stringify(seen[0].body).includes(AGENT_META));
  });
});

test("a run token's and a memory key's calls keep their own tags: the agent a call names is dropped, never a voice's", async () => {
  await throughVoiceGate(async () => {
    const token = issueRunToken({ runsDir, runId: "run-9", bank: "sam", tags: ["project:repo"], ttlMs: 60_000, now: clock });
    await call("/mcp/sam/", { token, body: rpcAs("agent_acme", "retain", { content: "a" }) });
    assert.deepEqual(seen[0].body.params.arguments.tags, ["project:repo"], "a run token's call is not given the client's tag it names");
    assert.ok(!JSON.stringify(seen[0].body).includes(AGENT_META));
  });
});

test("a gate with no voices leaves a call's agent out and adds no voice's tags", async () => {
  await call("/mcp/sam/", { body: rpcAs("agent_acme", "retain", { content: "a" }) });
  assert.equal(seen[0].body.params.arguments.tags, undefined);
  assert.ok(!JSON.stringify(seen[0].body).includes(AGENT_META));
});
