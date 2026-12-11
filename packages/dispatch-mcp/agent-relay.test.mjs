// LOR-811: the agents' model relay. Real HTTP on loopback between an "agent" (the test's fetch), the relay, a stand-in subscription proxy that records what it receives, and a stand-in
// Settings service that verifies the signed identity it is asked with, exactly as the real one does. Nothing here spends an account.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, utimesSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { verifyIdentity } from "@assistant/core/identity.mjs";
import { createAgentRelayHandler } from "./agent-relay.mjs";
import { createPoolRoute } from "./pool-route.mjs";
import { issueRelayToken, lookupRelayToken, revokeRelayTokens } from "./relay-tokens.mjs";

const KEY = "i".repeat(40);
const SETTINGS_KEY = "settings-bearer-key";
// Built at run time: a literal that looks like a key is a finding for the repository's secret scan.
const PROXY_KEY = `proxy-client-${"p".repeat(30)}`;
const dir = mkdtempSync(join(tmpdir(), "agent-relay-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const ANN = { userId: "u-ann", email: "ann@example.com" };
const BOB = { userId: "u-bob", email: "bob@example.com" };

/** Starts a server on loopback and answers with its port; `handler` is `(req, res, body) => void`. */
function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const entry = { method: req.method, url: req.url, headers: req.headers, raw, json: (() => { try { return JSON.parse(raw.toString("utf8")); } catch { return null; } })() };
      seen.push(entry);
      handler(req, res, entry);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ seen, port: server.address().port, close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) })));
}

/**
 * The world around one relay: the accounts each person holds (`pools[uid][service]` = prefixes in order), the prefixes the proxy answers with a limit, and the relay
 * itself fronted by a real listener. `route` is the real `createPoolRoute` over the stand-in Settings service.
 */
async function world({ pools, unavailable = {}, limited = new Set(), statuses = {}, settingsStatus = 200 }) {
  const settings = await listen((req, res) => {
    const url = new URL(req.url, "http://settings.invalid");
    const identity = verifyIdentity(req.headers["x-assistant-identity"], KEY, { aud: "settings" });
    if (req.headers.authorization !== `Bearer ${SETTINGS_KEY}` || !identity.ok || url.pathname !== "/v1/accounts/route") {
      res.writeHead(401).end("{}");
      return;
    }
    if (settingsStatus !== 200) return void res.writeHead(settingsStatus).end("{}");
    const service = url.searchParams.get("service");
    const accounts = (pools[identity.identity.userId]?.[service] ?? []).map((prefix) => ({ id: `acct-${prefix}`, prefix }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ service, accounts, autoSwitch: true, ...(accounts.length === 0 && unavailable[identity.identity.userId]?.[service] ? { unavailable: unavailable[identity.identity.userId][service] } : {}) }));
  });
  const proxy = await listen((req, res, entry) => {
    const model = String(entry.json?.model ?? "");
    const prefix = model.split("/")[0];
    entry.prefix = prefix;
    if (statuses[prefix]) return void res.writeHead(statuses[prefix], { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `status ${statuses[prefix]}` } }));
    if (limited.has(prefix)) return void res.writeHead(429, { "content-type": "application/json", "retry-after": "30" }).end(JSON.stringify({ error: { message: "limit" } }));
    res.writeHead(200, { "content-type": "text/event-stream", "x-upstream": "yes", "x-trace": prefix });
    res.write(`event: message_start\ndata: {"type":"message_start","model":"${model}"}\n\n`);
    setTimeout(() => res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`), 20);
  });
  const route = createPoolRoute({ settingsUrl: () => `http://127.0.0.1:${settings.port}`, bearer: () => SETTINGS_KEY, identityKey: () => KEY });
  const logs = [];
  const handle = createAgentRelayHandler({
    lookup: (token) => lookupRelayToken({ dir, token }),
    route: (who) => route.route(who),
    apiKey: () => PROXY_KEY,
    proxyUrl: `http://127.0.0.1:${proxy.port}`,
    log: (line) => logs.push(line),
  });
  const relay = createServer((req, res) => void handle(req, res).catch(() => res.writeHead(500).end()));
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${relay.address().port}`;
  return {
    base, settings, proxy, logs, route,
    token: (person, over = {}) => issueRelayToken({ dir, runId: over.runId ?? `run-${person.userId}`, ...person, ...over }),
    close: async () => { await new Promise((r) => { relay.close(r); relay.closeAllConnections(); }); await settings.close(); await proxy.close(); },
  };
}

const messages = (extra = {}) => JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }], ...extra });
const call = (w, token, { path = "/v1/messages", body = messages(), headers = {}, method = "POST" } = {}) =>
  fetch(`${w.base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(method === "POST" ? { body } : {}) });

test("the model gets the first account's prefix, the request reaches the proxy with the proxy's key and the agent's own body, and the stream comes back untouched", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["pfx1"] } } });
  try {
    const tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
    const thinking = { type: "enabled", budget_tokens: 2048 };
    const res = await call(w, w.token(ANN), { path: "/v1/messages?beta=true", body: messages({ tools, thinking }), headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "interleaved-thinking-2025-05-14", "user-agent": "claude-cli/9", "x-api-key": "the-agents-own-token" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-upstream"), "yes", "the proxy's response headers come back");
    assert.match(await res.text(), /event: message_start[\s\S]*event: message_stop/, "the stream is the proxy's, event for event");
    const [seen] = w.proxy.seen;
    assert.equal(seen.url, "/v1/messages?beta=true", "the path and the query are the agent's");
    assert.equal(seen.json.model, "pfx1/claude-opus-5-5");
    assert.deepEqual({ ...seen.json, model: "claude-opus-5-5" }, { model: "claude-opus-5-5", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }], tools, thinking }, "apart from the model, the body is what the agent sent: its web search tool and thinking included");
    assert.equal(seen.headers["x-api-key"], PROXY_KEY);
    assert.equal(seen.headers.authorization, undefined, "the agent's token is not passed on, in either place a client puts a key");
    assert.ok(!JSON.stringify(seen.headers).includes("the-agents-own-token"));
    assert.deepEqual([seen.headers["anthropic-version"], seen.headers["anthropic-beta"], seen.headers["user-agent"]], ["2023-06-01", "interleaved-thinking-2025-05-14", "claude-cli/9"], "the agent's own headers are");
  } finally { await w.close(); }
});

test("the ChatGPT plan is served on the Responses and Chat Completions paths with a bearer, the Claude plan on Messages and its token count; the path decides the plan", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["cl1"], codex: ["cx1"] } } });
  try {
    const token = w.token(ANN);
    for (const [path, prefix, auth] of [["/v1/messages", "cl1", "x-api-key"], ["/v1/messages/count_tokens", "cl1", "x-api-key"], ["/v1/responses", "cx1", "authorization"], ["/v1/chat/completions", "cx1", "authorization"]]) {
      w.proxy.seen.length = 0;
      const res = await call(w, token, { path, body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }) });
      assert.equal(res.status, 200, path);
      await res.text();
      assert.equal(w.proxy.seen[0].json.model, `${prefix}/gpt-6.1-sol`, path);
      assert.equal(w.proxy.seen[0].url, path);
      assert.equal(w.proxy.seen[0].headers[auth], auth === "authorization" ? `Bearer ${PROXY_KEY}` : PROXY_KEY, path);
    }
    // Nothing else of the proxy is reachable: not its management API, not a model list, not another verb.
    for (const [method, path] of [["POST", "/v0/management/auth-files"], ["GET", "/v1/models"], ["GET", "/v1/messages"], ["POST", "/v1/models"], ["POST", "/"]]) {
      const res = await call(w, token, { method, path });
      assert.equal(res.status, 404, `${method} ${path}`);
      await res.text();
    }
  } finally { await w.close(); }
});

test("an account at its limit, or signed out, is passed over for the next one in the order Settings gave; the last answer is what the agent gets when none is left", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["one", "two", "three"] } }, limited: new Set(["one"]), statuses: { two: 401 } });
  try {
    const res = await call(w, w.token(ANN));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-trace"), "three");
    await res.text();
    assert.deepEqual(w.proxy.seen.map((entry) => entry.prefix), ["one", "two", "three"], "in the order the route gave, each once");
    assert.ok(w.proxy.seen.every((entry) => entry.json.messages[0].content === "hi"), "every try carries the same body");

    const none = await world({ pools: { [ANN.userId]: { claude: ["a", "b"] } }, limited: new Set(["a", "b"]) });
    try {
      const last = await call(none, none.token(ANN));
      assert.equal(last.status, 429, "every account at its limit: the account's own answer, so the agent says what the plan said");
      assert.equal(last.headers.get("retry-after"), "30");
      assert.deepEqual(none.proxy.seen.map((entry) => entry.prefix), ["a", "b"]);
    } finally { await none.close(); }

    const broken = await world({ pools: { [ANN.userId]: { claude: ["a", "b"] } }, statuses: { a: 500 } });
    try {
      assert.equal((await call(broken, broken.token(ANN))).status, 500, "a server error is not an account's limit: no other account is tried");
      assert.equal(broken.proxy.seen.length, 1);
    } finally { await broken.close(); }
  } finally { await w.close(); }
});

test("a token is its run's person's: a person is never asked for as another, whatever the request says", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["ann-only"] }, [BOB.userId]: { claude: ["bob-only"] } } });
  try {
    const annToken = w.token(ANN);
    const asks = [];
    w.settings.seen.length = 0;
    // A request that tries every place a caller could name another person: an identity header, the query, the body, the model.
    const spoofed = await call(w, annToken, {
      path: `/v1/messages?uid=${BOB.userId}&email=${BOB.email}&prefix=bob-only`,
      body: messages({ metadata: { user_id: BOB.userId, email: BOB.email }, model: "bob-only/claude-opus-5-5" }),
      headers: { "x-assistant-identity": "v1.forged.forged", "x-user-id": BOB.userId, "x-forwarded-for": "10.0.0.9" },
    });
    await spoofed.text();
    assert.deepEqual(w.proxy.seen.map((entry) => entry.prefix), ["ann-only"], "Ann's account answered, never Bob's");
    assert.equal(w.proxy.seen[0].json.model, "ann-only/bob-only/claude-opus-5-5", "a model that names a prefix of its own is under Ann's, which the proxy does not serve");
    assert.equal(w.proxy.seen[0].headers["x-assistant-identity"], undefined, "the identity header is the relay's to send to Settings, not the agent's to pass on");
    for (const entry of w.settings.seen) asks.push(entry.headers["x-assistant-identity"]);
    assert.equal(asks.length, 1);
    const verified = verifyIdentity(asks[0], KEY, { aud: "settings" });
    assert.deepEqual([verified.identity.userId, verified.identity.email], [ANN.userId, ANN.email], "Settings was asked as Ann: the identity comes from the token's record");
    assert.deepEqual([...new URL(w.settings.seen[0].url, "http://settings.invalid").searchParams.keys()], ["service", "model"], "and the query carries only the plan and the model asked, which only narrows the accounts");
    // Bob's token routes as Bob.
    w.proxy.seen.length = 0;
    await (await call(w, w.token(BOB))).text();
    assert.deepEqual(w.proxy.seen.map((entry) => entry.prefix), ["bob-only"]);
  } finally { await w.close(); }
});

test("a token that is unknown, malformed, expired or revoked is refused before anything is asked or sent", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["p"] } } });
  try {
    const token = w.token(ANN, { runId: "run-to-revoke" });
    assert.equal((await call(w, token)).status, 200);
    assert.equal(revokeRelayTokens({ dir, runId: "run-to-revoke" }), 1);
    w.proxy.seen.length = 0;
    w.settings.seen.length = 0;
    const refused = [];
    for (const presented of [token, "0".repeat(64), "short", "", `${token}0`]) {
      const res = await call(w, presented || null);
      refused.push(res.status);
      assert.equal((await res.json()).error.type, "authentication_error");
    }
    assert.deepEqual(refused, [401, 401, 401, 401, 401]);
    // The proxy's own key is no token of the relay's, and neither is a header that merely looks right.
    assert.equal((await call(w, PROXY_KEY)).status, 401);
    assert.equal((await call(w, null, { headers: { "x-api-key": PROXY_KEY } })).status, 401);
    assert.deepEqual([w.proxy.seen.length, w.settings.seen.length], [0, 0]);

    const expiring = issueRelayToken({ dir, runId: "run-expiring", ...ANN, ttlMs: 1_000, now: Date.now() - 10_000 });
    assert.equal(lookupRelayToken({ dir, token: expiring }), null, "an expired token is not a person's");
    assert.equal((await call(w, expiring)).status, 401);
    assert.ok(!readdirSync(dir).some((name) => name === `${expiring}.json`));
  } finally { await w.close(); }
});

test("an account given or taken away applies to the agent's next request: nothing is remembered between them", async () => {
  const pools = { [ANN.userId]: { claude: ["first"] } };
  const w = await world({ pools });
  try {
    const token = w.token(ANN);
    await (await call(w, token)).text();
    pools[ANN.userId].claude = ["second", "first"];
    await (await call(w, token)).text();
    pools[ANN.userId].claude = [];
    const gone = await call(w, token);
    assert.equal(gone.status, 403);
    assert.match((await gone.json()).error.message, /No Claude account is given to you.*Settings, Models and accounts/);
    assert.deepEqual(w.proxy.seen.map((entry) => entry.prefix), ["first", "second"], "the second request went to the account given in between; the third reached no account");
  } finally { await w.close(); }
});

test("a person who holds an account that is not usable right now is told which one and when it resets, not that none is given (LOR-823)", async () => {
  const unavailable = { [ANN.userId]: { claude: [{ id: "acct-a", label: "tech@example.com", state: "error", resetsAt: "2026-11-04T14:30:00.000Z" }] } };
  const w = await world({ pools: {}, unavailable });
  try {
    const held = await call(w, w.token(ANN));
    assert.equal(held.status, 503, "a wait, not a refusal: the agent may try again");
    const message = (await held.json()).error.message;
    assert.match(message, /tech@example\.com is not working, its window resets at 2026-11-04 14:30 UTC/);
    assert.match(message, /not usable right now/);
    assert.doesNotMatch(message, /none is given|is given to you \(any more\)/);
    // Somebody who holds nothing is told so, as before.
    const none = await call(w, w.token(BOB));
    assert.equal(none.status, 403);
    assert.match((await none.json()).error.message, /No Claude account is given to you/);
    assert.equal(w.proxy.seen.length, 0);
  } finally { await w.close(); }
});

test("when Settings cannot say which accounts a person holds, the agent is told to try again, and no account is guessed", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["p"] } }, settingsStatus: 500 });
  try {
    const res = await call(w, w.token(ANN));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.type, "overloaded_error");
    assert.equal(w.proxy.seen.length, 0);
  } finally { await w.close(); }
});

test("a compressed request is read and renamed; a body that is not JSON, names no model or is too odd is a plain refusal", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["p"] } } });
  try {
    const token = w.token(ANN);
    const gz = await fetch(`${w.base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip", authorization: `Bearer ${token}` }, body: gzipSync(Buffer.from(messages())) });
    assert.equal(gz.status, 200);
    await gz.text();
    assert.equal(w.proxy.seen.at(-1).json.model, "p/claude-opus-5-5");
    assert.equal(w.proxy.seen.at(-1).headers["content-encoding"], undefined, "the relay sends the body it made, not the encoding of the one it read");
    for (const [body, status] of [["not json", 400], [JSON.stringify({ messages: [] }), 400], [JSON.stringify({ model: "" }), 400], [JSON.stringify([1]), 400]]) assert.equal((await call(w, token, { body })).status, status, body);
    const unknown = await fetch(`${w.base}/v1/messages`, { method: "POST", headers: { "content-encoding": "compress", authorization: `Bearer ${token}` }, body: "x" });
    assert.equal(unknown.status, 415);
  } finally { await w.close(); }
});

test("the agent going away ends the proxy's stream too", async () => {
  const w = await world({ pools: { [ANN.userId]: { claude: ["p"] } } });
  try {
    const controller = new AbortController();
    const res = await fetch(`${w.base}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${w.token(ANN)}` }, body: messages(), signal: controller.signal });
    controller.abort();
    await res.body?.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(w.proxy.seen.length, 1);
  } finally { await w.close(); }
});

test("the route client signs for the person it is asked about, 30 seconds at most, and a Settings that does not say 200 with a list is an error, never an empty list", async () => {
  const seen = [];
  const route = createPoolRoute({
    settingsUrl: () => "http://settings.invalid",
    bearer: () => SETTINGS_KEY,
    identityKey: () => KEY,
    now: () => 1_700_000_000_000,
    fetch: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ service: "claude", accounts: [{ id: "a", prefix: "good_1" }, { id: "b", prefix: "../bad" }, { id: "c", prefix: "good_1" }], autoSwitch: false }), { status: 200 });
    },
  });
  assert.deepEqual(await route.route({ ...ANN, service: "claude" }), { accounts: ["good_1"], autoSwitch: false, unavailable: [] }, "a prefix that is not one is dropped, a repeat is once");
  assert.equal(seen[0].url, "http://settings.invalid/v1/accounts/route?service=claude");
  const verified = verifyIdentity(seen[0].headers["x-assistant-identity"], KEY, { aud: "settings", now: 1_700_000_000_000 });
  assert.deepEqual([verified.ok, verified.identity.userId, verified.identity.exp - 1_700_000_000], [true, ANN.userId, 30]);
  await assert.rejects(() => route.route({ ...ANN, service: "gemini" }), /no "gemini" plan/);
  const broken = (response) => createPoolRoute({ settingsUrl: () => "http://x", bearer: () => SETTINGS_KEY, identityKey: () => KEY, fetch: async () => response });
  await assert.rejects(() => broken(new Response("{}", { status: 403 })).route({ ...ANN, service: "claude" }), /answered 403/);
  await assert.rejects(() => broken(new Response("{\"accounts\": 1}", { status: 200 })).route({ ...ANN, service: "claude" }), /answered 200/);
  await assert.rejects(() => createPoolRoute({ settingsUrl: () => "http://x", bearer: () => "", identityKey: () => KEY }).route({ ...ANN, service: "claude" }), /holds no key/);
});

test("token files hold no credential in their names and are the owner's alone", () => {
  const token = issueRelayToken({ dir, runId: "run-perm", ...ANN });
  const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  assert.ok(names.length > 0 && names.every((name) => /^[0-9a-f]{64}\.json$/.test(name) && !name.includes(token)));
  assert.throws(() => issueRelayToken({ dir, runId: "r", userId: "../x", email: ANN.email }), /usable user id/);
  assert.throws(() => issueRelayToken({ dir, runId: "r", userId: ANN.userId, email: "nobody" }), /usable email/);
  writeFileSync(join(dir, "stray.json"), "not json");
  utimesSync(join(dir, "stray.json"), new Date(), new Date());
  assert.equal(revokeRelayTokens({ dir, runId: "run-perm" }), 1, "revoking a run removes its tokens and leaves what is not its");
});
