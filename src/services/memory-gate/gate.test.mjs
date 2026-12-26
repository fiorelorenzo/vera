import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { startGate } from "./gate.mjs";

const HINDSIGHT_KEY = "real-hindsight-key-never-seen-by-callers";
const HEAD_KEY = "h".repeat(40);

let fake;
let gate;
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
        /* The gate's own look for an app's memories before a synthesised answer: the bank `apps` holds one. */
        if (req.url.includes("/tags?")) {
          res.writeHead(200, { "content-type": "application/json" });
          /* As Hindsight reads `q`: a case-insensitive match of the whole tag, `*` standing for anything. */
          const q = new URL(req.url, "http://x").searchParams.get("q") ?? "*";
          const matches = new RegExp(`^${q.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
          const held = req.url.includes("/banks/apps/") ? ["project:site", "app:claude-code"] : ["project:site", "client:app", "person:ada"];
          res.end(JSON.stringify({ items: held.filter((tag) => matches.test(tag)).map((tag) => ({ tag, count: 1 })) }));
          return;
        }
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: text === "" ? null : JSON.parse(text) });
        // Hindsight's answers when the archive's work waits for its payer: the two MCP tools and the REST write of a correction.
        if (req.url.includes("waiting=")) {
          const error = `Fact extraction deferred by provider quota: 1/1 chunks failed. First failures: chunk 0: ProviderRateLimitResetError: ${WAITS}. Provider detail: ${WAITS}`;
          res.writeHead(200, { "content-type": "application/json" });
          const answer = req.url.includes("waiting=reflect") ? { error: WAITS, text: "" } : { status: "error", message: error };
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer } }));
          return;
        }
        if (req.method === "POST" && /\/memories$/.test(req.url) && seen.at(-1).body?.async === false) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: `ProviderRateLimitResetError: ${WAITS}` }));
          return;
        }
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

const WAITS = "vera-memory-waits{no account or key is given to the person it is for}";

beforeEach(async () => {
  seen = [];
  configs = {};
  configCalls = [];
  configPatchStatus = 200;
  clock = 1_000_000;
  fake = await startFake();
  gate = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, now: () => clock });
});

afterEach(async () => {
  await gate.close();
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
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
  // Hindsight 1.2's whole-bank routes: an archive in or out, a copy into an unguarded bank, a name pointed at this bank.
  for (const [method, path] of [["POST", "/transfer/import"], ["POST", "/transfer/export"], ["POST", "/clone"], ["POST", "/aliases"], ["PATCH", "/aliases/x"], ["DELETE", "/aliases/x"], ["GET", "/aliases"]]) {
    assert.equal((await call(`/v1/default/banks/sam${path}`, { method, ...(method === "GET" || method === "DELETE" ? {} : { body: {} }) })).status, 403, `${method} ${path}`);
  }
  assert.equal(seen.length, 0, "nothing reached Hindsight");
});

test("an encoded, doubled or empty path segment cannot slip past the REST deny rules or the tagging", async () => {
  const headers = { "x-memory-tags": "project:repo" };
  for (const who of [HEAD_KEY]) {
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
  const res = await call("/v1/default/banks/sam/%6Demories", { headers, body: { items: [{ content: "a" }] } });
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "/v1/default/banks/sam/memories", "forwarded on the rebuilt path");
  assert.deepEqual(seen[0].body, { items: [{ content: "a", tags: ["project:repo"] }] });
  await call("/v1/default/banks/sam//memories/", { headers, body: { items: [{ content: "b" }] } });
  assert.equal(seen[1].url, "/v1/default/banks/sam/memories");
  assert.deepEqual(seen[1].body.items[0].tags, ["project:repo"]);
  await call("/v1/default/banks/sam/documents/a%20b", { headers, method: "PATCH", body: { tags: ["x"] } });
  assert.equal(seen[2].url, "/v1/default/banks/sam/documents/a%20b", "a legitimate escape is re-encoded");
  assert.deepEqual(seen[2].body.tags, ["x", "project:repo"]);
  await call("/mcp/s%61m/", { body: rpc("recall", {}) });
  assert.equal(seen[3].url, "/mcp/sam/");
});

test("a write body is parsed as JSON and tagged whatever its content-type says; unparsable is 400", async () => {
  const headers = { "x-memory-tags": "project:repo" };
  const payload = JSON.stringify({ items: [{ content: "a" }] });
  for (const contentType of [null, "text/plain"]) {
    const res = await call("/v1/default/banks/sam/memories", { headers, contentType, rawBody: payload });
    assert.equal(res.status, 200, String(contentType));
  }
  assert.deepEqual(seen.map((s) => s.body.items[0].tags), [["project:repo"], ["project:repo"]]);
  await call("/v1/default/banks/sam/memories/m1", { method: "PATCH", headers, contentType: null, rawBody: JSON.stringify({ tags: ["x"] }) });
  assert.deepEqual(seen[2].body.tags, ["x", "project:repo"]);
  const bad = await call("/v1/default/banks/sam/memories", { headers, contentType: null, rawBody: "not json" });
  assert.equal(bad.status, 400);
  assert.equal(seen.length, 3);
});

test("update_memory gets the caller's tags unioned into an array of tags, like REST PATCH", async () => {
  const headers = { "x-memory-tags": "client:acme" };
  await call("/mcp/sam/", { headers, body: rpc("update_memory", { memory_id: "m", tags: ["lesson"] }) });
  assert.deepEqual(seen[0].body.params.arguments.tags, ["lesson", "client:acme"]);
  await call("/mcp/sam/", { headers, body: rpc("update_memory", { memory_id: "m", content: "c" }) });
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

test("a recall over MCP that names no budget searches at the middle one, and a named one is kept", async () => {
  await call("/mcp/sam/", { body: [rpc("recall", { query: "q" }, 1), rpc("recall", { query: "q", budget: "high" }, 2)] });
  await call("/v1/default/banks/sam/memories/recall", { body: { query: "q" } });
  assert.equal(seen[0].body[0].params.arguments.budget, "mid");
  assert.equal(seen[0].body[1].params.arguments.budget, "high", "a voice can still ask for a deep search");
  assert.equal("budget" in seen[1].body, false, "a REST caller sets its own");
});

test("REST retain (POST .../memories) gets the caller's tags on every item", async () => {
  await call("/v1/default/banks/sam/memories", { headers: { "x-memory-tags": "project:repo" }, body: { async: true, items: [{ content: "a" }, { content: "b", tags: ["lesson"], context: "c" }] } });
  assert.deepEqual(seen[0].body, { async: true, items: [{ content: "a", tags: ["project:repo"] }, { content: "b", tags: ["lesson", "project:repo"], context: "c" }] });
  assert.equal(seen[0].headers.authorization, `Bearer ${HINDSIGHT_KEY}`);
});

test("an `mk_` key of the retired store, no key at all and a wrong key are 401", async () => {
  assert.equal((await call("/mcp/sam/", { token: `mk_${"a".repeat(64)}`, body: rpc("recall", {}) })).status, 401, "the retired mk_ key is nobody's");
  assert.equal((await call("/mcp/sam/", { token: null, body: rpc("recall", {}) })).status, 401);
  assert.equal((await call("/mcp/sam/", { token: "x".repeat(40), body: rpc("recall", {}) })).status, 401);
  assert.equal((await call("/mcp/sam/", { token: "0".repeat(64), body: rpc("recall", {}) })).status, 401, "a run token of the old shape is nobody's");
  assert.equal((await call("/keys/sam", { method: "GET" })).status, 404, "the key store's route is gone");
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
  const dead = await startGate({ port: 0, hindsightUrl: "http://127.0.0.1:1", hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY });
  const res = await new Promise((resolve) => request({ host: "127.0.0.1", port: dead.port, path: "/mcp/sam/", method: "GET", headers: { authorization: `Bearer ${HEAD_KEY}` } }, (r) => { r.resume(); resolve(r.statusCode); }).end());
  await dead.close();
  assert.equal(res, 502);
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

// One memory server for the person, and the voice that writes through it says whose tags a write carries. The head names the agent in each call's `_meta`
// (a tool's own arguments cannot reach it); the gate maps the agent to a voice's tags (`voices`), and a caller that is not the head is never given a voice's.
const AGENT_META = "vera/agentId";
const rpcAs = (agent, name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { [AGENT_META]: agent } } });

/** `body` through a gate that knows two voices: the chat voice (no client) and a voice that works for `acme`; any other agent is no voice of a tenant that has a client voice. */
async function throughVoiceGate(run) {
  const voices = (agent) => ({ agent_chat: [], agent_acme: ["client:acme"] })[agent] ?? null;
  const own = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, now: () => clock, voices });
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

test("a gate with no voices leaves a call's agent out and adds no voice's tags", async () => {
  await call("/mcp/sam/", { body: rpcAs("agent_acme", "retain", { content: "a" }) });
  assert.equal(seen[0].body.params.arguments.tags, undefined);
  assert.ok(!JSON.stringify(seen[0].body).includes(AGENT_META));
});

test("an edit of a memory made in a project chat does not add the project's tag to it", async () => {
  await throughVoiceGate(async () => {
    await call("/mcp/sam/", { body: { ...rpcAs("agent_acme", "update_memory", {}), params: { name: "update_memory", arguments: { memory_id: "m1", tags: ["lesson"] }, _meta: { [AGENT_META]: "agent_acme", "vera/projectTag": "project:buying" } } } });
    assert.deepEqual(seen[0].body.params.arguments.tags, ["lesson", "client:acme"]);
  });
});

test("what a project chat retains carries the project's tag, set by the head's call alone", async () => {
  await throughVoiceGate(async () => {
    const inProject = (args, tag) => ({ ...rpcAs("agent_acme", "retain", args), params: { name: "retain", arguments: args, _meta: { [AGENT_META]: "agent_acme", "vera/projectTag": tag } } });
    await call("/mcp/sam/", { body: inProject({ content: "a" }, "project:buying") });
    await call("/mcp/sam/", { body: inProject({ content: "b" }, "client:forged") });
    assert.deepEqual(seen[0].body.params.arguments.tags, ["client:acme", "project:buying"]);
    assert.deepEqual(seen[1].body.params.arguments.tags, ["client:acme"], "only a project tag is a project tag");
    for (const request of seen) assert.ok(!JSON.stringify(request.body).includes("vera/projectTag"), "Hindsight never sees it");
  });
});

for (const tool of ["sync_retain", "reflect"]) {
  test(`${tool} on an archive with nothing to pay with says why in plain words, as an error`, async () => {
    const res = await call(`/mcp/sam/?waiting=${tool}`, { body: rpc(tool, { content: "a", query: "a" }) });
    assert.equal(res.json.result.isError, true);
    assert.deepEqual(res.json.result.content, [{ type: "text", text: "Nothing was done, because no account or key is given to the person it is for. Ask again once that changes." }]);
    assert.equal(res.json.result.structuredContent, undefined);
  });
}

test("an answer written from memories says it may draw on an app's claims when the archive holds any", async () => {
  const said = async (bank) => JSON.stringify(await call(`/mcp/${bank}/?result=success-json`, { body: rpc("reflect", { query: "q" }, 1) }));
  assert.match(await said("apps"), /app outside Vera/);
  assert.doesNotMatch(await said("sam"), /app outside Vera/);
});

test("a voice or a machine cannot tag what it writes as an app's", async () => {
  const mcp = await call("/mcp/sam/", { body: rpc("retain", { content: "x", tags: ["app:claude-code"] }, 1) });
  assert.match(JSON.stringify(mcp), /Vera's own/);
  const rest = await call("/v1/default/banks/sam/memories", { headers: { "x-memory-tags": "machine:laptop" }, body: { async: true, items: [{ content: "a", tags: ["access:abc"] }] } });
  assert.match(JSON.stringify(rest), /Vera's own/);
  assert.equal(seen.length, 0);
});
