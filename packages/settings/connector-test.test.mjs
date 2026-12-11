// The connector test against a real HTTP server on loopback standing in for the connector. The address policy is not bypassed:
// the public address the policy sees is an injected resolver's, and only the transport (`https.request`'s stand-in) is pointed at
// the stand-in server, so the protocol is exercised for real and the policy is exercised as it runs.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnectorTest, MAX_BODY_BYTES, MAX_LIST_BYTES } from "./connector-test.mjs";
import { ADMIN, EDITOR, NOBODY, READER, makeSettings } from "./test-support.mjs";

// Invented per run, so no value that looks like a key is committed (gitleaks, LOR-632).
const KEY = randomBytes(16).toString("hex");
const PUBLIC = async () => [{ address: "93.184.216.34", family: 4 }];

async function connector(t, { mode = "ok", tools = 3 } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const message = JSON.parse(raw);
      seen.push({ method: message.method, id: message.id, headers: req.headers, body: message });
      if (mode === "hang") return;
      if (mode === "auth") return res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
      if (mode === "forbidden") return res.writeHead(403).end();
      if (mode === "redirect") return res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }).end();
      if (mode === "missing") return res.writeHead(404, { "content-type": "text/plain" }).end("not here");
      if (mode === "html") return res.writeHead(200, { "content-type": "text/html" }).end("<html>hello</html>");
      if (mode === "error") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "bad version" } }));
      const reply = (body, extra = {}) => {
        const text = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: body });
        if (mode === "sse") return res.writeHead(200, { "content-type": "text/event-stream", ...extra }).end(`event: message\ndata: ${text}\n\n`);
        return res.writeHead(200, { "content-type": "application/json", ...extra }).end(text);
      };
      if (message.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } }, { "mcp-session-id": "sess-123" });
      if (message.method === "notifications/initialized") return res.writeHead(202).end();
      if (message.method === "tools/list") {
        if (mode === "huge") return reply({ tools: [{ name: "t", description: "x".repeat(MAX_LIST_BYTES + 100) }] });
        if (mode === "big") return reply({ tools: [{ name: "t", description: "x".repeat(MAX_BODY_BYTES + 100) }] });
        return reply({ tools: Array.from({ length: tools }, (_, i) => ({ name: `tool_${i}` })) });
      }
      return res.writeHead(400).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const port = server.address().port;
  const options = [];
  // Stands in for `https.request`: same arguments, but the socket goes to the stand-in server on loopback.
  const transport = (url, opts, cb) => {
    options.push(opts);
    return http.request({ host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method, headers: opts.headers, signal: opts.signal, agent: false }, cb);
  };
  return { seen, transport, options, port };
}

test("an MCP server that answers: ok, the status and the tool count; the key goes as a bearer and nowhere else", async (t) => {
  const c = await connector(t);
  const answer = await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/mcp", key: KEY });
  assert.deepEqual(answer, { ok: true, status: 200, tools: 3 });
  assert.ok(!JSON.stringify(answer).includes(KEY));
  assert.deepEqual(c.seen.map((s) => s.method), ["initialize", "notifications/initialized", "tools/list"], "one initialize, the notice, one tools/list");
  for (const s of c.seen) {
    assert.equal(s.headers.authorization, `Bearer ${KEY}`);
    assert.equal(s.headers.accept, "application/json, text/event-stream");
    assert.match(s.headers["content-type"], /^application\/json/);
  }
  assert.equal(c.seen[2].headers["mcp-session-id"], "sess-123", "the session the server named is used");
  assert.equal(c.seen[2].headers["mcp-protocol-version"], "2025-03-26");
  assert.equal(c.seen[0].body.params.protocolVersion.length > 0, true);
});

test("without a key no Authorization header is sent; a server that answers with an event stream works too", async (t) => {
  const c = await connector(t, { mode: "sse", tools: 0 });
  assert.deepEqual(await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/" }), { ok: true, status: 200, tools: 0 });
  assert.ok(c.seen.every((s) => s.headers.authorization === undefined));
});

test("401 and 403: the address answers but wants a sign-in key", async (t) => {
  for (const mode of ["auth", "forbidden"]) {
    const c = await connector(t, { mode });
    const answer = await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/mcp", key: KEY });
    assert.deepEqual(answer, { ok: false, status: mode === "auth" ? 401 : 403, code: "auth", reason: "The address answers, but it asked for a sign-in key" });
    assert.equal(c.seen.length, 1, "nothing more is asked once it said no");
  }
});

test("what is not an MCP server: other statuses, a page, a JSON-RPC error; the body is never repeated", async (t) => {
  const missing = await createConnectorTest({ resolveHost: PUBLIC, transport: (await connector(t, { mode: "missing" })).transport })({ url: "https://mcp.example.com/" });
  assert.deepEqual(missing, { ok: false, status: 404, code: "not_mcp", reason: "The address answers, but it is not an MCP endpoint (it replied 404)" });
  const html = await createConnectorTest({ resolveHost: PUBLIC, transport: (await connector(t, { mode: "html" })).transport })({ url: "https://mcp.example.com/" });
  assert.deepEqual(html, { ok: false, status: 200, code: "not_speaking", reason: "The address answers, but it does not speak MCP" });
  const refused = await createConnectorTest({ resolveHost: PUBLIC, transport: (await connector(t, { mode: "error" })).transport })({ url: "https://mcp.example.com/" });
  assert.equal(refused.ok, false);
  assert.ok(!JSON.stringify(refused).includes("bad version"));
});

test("a redirect is not followed", async (t) => {
  const c = await connector(t, { mode: "redirect" });
  const answer = await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/", key: KEY });
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 302);
  assert.match(answer.reason, /another address/);
  assert.equal(c.seen.length, 1);
});

test("a tools list larger than 64 KB is still counted", async (t) => {
  const c = await connector(t, { mode: "big" });
  assert.deepEqual(await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/" }), { ok: true, status: 200, tools: 1 });
});

test("a tools list too large to read at all still counts as an MCP server, with no count", async (t) => {
  const c = await connector(t, { mode: "huge" });
  assert.deepEqual(await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/" }), { ok: true, status: 200 });
});

test("a blocked address is refused with the policy's own text, before any connection", async (t) => {
  const c = await connector(t);
  const run = createConnectorTest({ resolveHost: PUBLIC, transport: c.transport });
  const cases = [
    ["http://mcp.example.com/", /must start with https/],
    ["https://127.0.0.1/mcp", /not a public address/],
    ["https://localhost/mcp", /localhost is not allowed/i],
    ["https://10.0.0.5/", /not a public address/],
    ["https://[::1]/", /not a public address/],
    ["https://printer.local/", /name of this machine or its network/],
    ["https://user:pass@mcp.example.com/", /credentials/],
    ["not a url", /not a web address/],
  ];
  for (const [url, pattern] of cases) {
    const answer = await run({ url, key: KEY });
    assert.equal(answer.ok, false, url);
    assert.match(answer.reason, pattern, url);
    assert.equal(answer.blocked, true);
    assert.ok(!JSON.stringify(answer).includes(KEY));
  }
  const privateName = await createConnectorTest({ resolveHost: async () => [{ address: "192.168.1.10", family: 4 }], transport: c.transport })({ url: "https://rebind.example.com/" });
  assert.equal(privateName.ok, false);
  assert.match(privateName.reason, /not a public address/);
  assert.equal(c.seen.length, 0, "nothing reached the server");
});

test("the connection is pinned: the socket's own lookup judges the name again and refuses a name that turned private after the check", async (t) => {
  const c = await connector(t);
  let answers = [{ address: "93.184.216.34", family: 4 }];
  await createConnectorTest({ resolveHost: async () => answers, transport: c.transport })({ url: "https://mcp.example.com/" });
  const lookup = c.options[0].lookup;
  assert.equal(typeof lookup, "function");
  answers = [{ address: "127.0.0.1", family: 4 }];
  const err = await new Promise((resolve) => lookup("mcp.example.com", { all: true }, (e) => resolve(e)));
  assert.equal(err?.name, "BlockedTargetError");
  // And that refusal, arriving at connect time, is reported as a blocked address, not as "nothing answered".
  let calls = 0;
  const rebound = createConnectorTest({
    resolveHost: async () => (++calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]),
    transport: (url, opts) => {
      const req = http.request({ host: "127.0.0.1", port: 1, path: "/", method: "POST", agent: false });
      opts.lookup("mcp.example.com", { all: true }, (e) => setImmediate(() => req.destroy(e)));
      return req;
    },
  });
  const blocked = await rebound({ url: "https://mcp.example.com/" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.reason, /not a public address/);
});

test("nothing listening and a server that never answers are both 'nothing answered'", async (t) => {
  const refused = await createConnectorTest({ resolveHost: PUBLIC, transport: (url, opts, cb) => http.request({ host: "127.0.0.1", port: 1, path: "/", method: "POST", agent: false, signal: opts.signal }, cb) })({ url: "https://mcp.example.com/" });
  assert.deepEqual(refused, { ok: false, code: "unreachable", reason: "Nothing answered at that address" });
  const c = await connector(t, { mode: "hang" });
  const slow = await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport, timeoutMs: 150 })({ url: "https://mcp.example.com/" });
  assert.deepEqual(slow, { ok: false, code: "unreachable", reason: "Nothing answered at that address" });
});

test("a certificate error is named; a key with a line break is refused before anything is sent", async (t) => {
  const bad = await createConnectorTest({
    resolveHost: PUBLIC,
    transport: () => {
      const req = new EventEmitter();
      req.end = () => setImmediate(() => req.emit("error", Object.assign(new Error("self signed"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })));
      return req;
    },
  })({ url: "https://mcp.example.com/" });
  assert.match(bad.reason, /certificate/);
  const c = await connector(t);
  const answer = await createConnectorTest({ resolveHost: PUBLIC, transport: c.transport })({ url: "https://mcp.example.com/", key: "abc\r\nX-Evil: 1" });
  assert.equal(answer.ok, false);
  assert.match(answer.reason, /character a key cannot hold/);
  assert.equal(c.seen.length, 0);
});

test("a connector that names its key's header gets it there, with its scheme or bare; a header the test sets itself is refused", async (t) => {
  const c = await connector(t);
  const test = createConnectorTest({ resolveHost: PUBLIC, transport: c.transport });
  assert.equal((await test({ url: "https://mcp.example.com/", key: KEY, header: "X-Api-Key", scheme: "" })).ok, true);
  assert.ok(c.seen.every((s) => s.headers["x-api-key"] === KEY && s.headers.authorization === undefined));
  c.seen.length = 0;
  assert.equal((await test({ url: "https://mcp.example.com/", key: KEY, header: "Authorization", scheme: "Token" })).ok, true);
  assert.ok(c.seen.every((s) => s.headers.authorization === `Token ${KEY}`));
  c.seen.length = 0;
  for (const header of ["Content-Type", "Host", "Mcp-Session-Id", "bad header", ""]) {
    const refused = await test({ url: "https://mcp.example.com/", key: KEY, header });
    assert.equal(refused.code, "bad_header", header);
  }
  assert.equal(c.seen.length, 0, "nothing was sent with a header it may not set");
});

// ---- a connector already saved, tested by its name ------------------------------------------------------------------

/** A tenant whose `linear-homebase` key is typed in, with the connector's own address answered by the stand-in. */
async function savedConnector(t, { mode = "ok", tools = 2, key = KEY } = {}) {
  const c = await connector(t, { mode, tools });
  const s = await makeSettings({ connectorTransport: c.transport });
  t.after(s.cleanup);
  if (key) await s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_HOMEBASE_API_KEY", action: "set", value: key }] });
  return { ...s, seen: c.seen };
}

test("a saved connector is tested at its own address with its saved key, which is never returned or audited", async (t) => {
  const s = await savedConnector(t);
  const answer = await s.settings.testConnector(EDITOR, { server: "linear-homebase" });
  assert.deepEqual(answer, { ok: true, status: 200, tools: 2 });
  assert.deepEqual(s.seen.map((x) => x.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.ok(s.seen.every((x) => x.headers.authorization === `Bearer ${KEY}`), "the saved key goes as the connector says it takes it");
  assert.ok(!JSON.stringify(answer).includes(KEY));
  const entry = s.audit.list({ limit: 1 })[0];
  assert.equal(entry.action, "connector.test");
  assert.equal(entry.target, "mcp.linear.app");
  assert.ok(!JSON.stringify(entry).includes(KEY));
  assert.ok(!readFileSync(s.audit.file, "utf8").includes(KEY));
});

test("a saved connector's test ignores an address or a key in the request: it cannot be aimed anywhere else", async (t) => {
  const s = await savedConnector(t);
  await s.settings.testConnector(EDITOR, { server: "linear-homebase", url: "https://elsewhere.example.net/", key: "typed-instead" });
  assert.ok(s.seen.length > 0);
  assert.ok(s.seen.every((x) => x.headers.authorization === `Bearer ${KEY}`));
});

test("a saved connector with no key saved says so, without sending anything", async (t) => {
  const s = await savedConnector(t, { key: null });
  const answer = await s.settings.testConnector(EDITOR, { server: "linear-homebase" });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "no_key");
  assert.equal(s.seen.length, 0);
});

test("a saved connector that refuses its key is reported as asking for a key, in words the head labels", async (t) => {
  const s = await savedConnector(t, { mode: "auth" });
  const answer = await s.settings.testConnector(EDITOR, { server: "linear-homebase" });
  assert.deepEqual([answer.ok, answer.code, answer.status], [false, "auth", 401]);
});

test("only a connector the head runs can be tested by name, and only by someone who may write settings", async (t) => {
  const s = await savedConnector(t);
  const status = async (caller, body) => s.settings.testConnector(caller, body).then(() => 200, (err) => err.status);
  assert.equal(await status(EDITOR, { server: "slack-acme" }), 422, "each person signs in to an OAuth connector themselves");
  assert.equal(await status(EDITOR, { server: "memory" }), 403, "the installation's own connector");
  assert.equal(await status(EDITOR, { server: "no-such-connector" }), 404);
  assert.equal(await status(EDITOR, { server: 7 }), 422);
  assert.equal(await status(READER, { server: "linear-homebase" }), 403);
  assert.equal(await status(NOBODY, { server: "linear-homebase" }), 403);
  assert.equal(s.seen.length, 0);
});

test("a saved connector whose key is a file the installation keeps in another folder is tested with that file's value", async (t) => {
  const c = await connector(t, { tools: 5 });
  const s = await makeSettings({ connectorTransport: c.transport });
  t.after(s.cleanup);
  mkdirSync(join(s.clients, "acme"), { recursive: true });
  writeFileSync(join(s.clients, "acme", "linear.pat"), `${KEY}\n`);
  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("LINEAR_HOMEBASE_API_KEY: linear-homebase.pat", "LINEAR_HOMEBASE_API_KEY:\n    path: acme/linear.pat");
  await s.settings.importText({ email: "operator@localhost" }, text);
  const answer = await s.settings.testConnector(EDITOR, { server: "linear-homebase" });
  assert.deepEqual(answer, { ok: true, status: 200, tools: 5 });
  assert.ok(c.seen.every((x) => x.headers.authorization === `Bearer ${KEY}`));
});
