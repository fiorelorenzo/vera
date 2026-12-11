import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { onLines } from "./lines.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT = join(dirname(fileURLToPath(import.meta.url)), "mcp-http-client.mjs");

/** Starts the client against `base`, returns send(msg) -> Promise<reply line> plus a closer. */
function startClient(base, env = {}) {
  const child = spawn(process.execPath, [CLIENT, "--browserUrl", base], { env: { ...process.env, BROWSER_TOKEN: "bearer-for-test", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  onLines(child.stdout, (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  const send = (msg) => new Promise((resolve) => {
    waiting.set(msg.id, resolve);
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  });
  return { send, child, close: () => child.kill() };
}

const listen = (handler) => new Promise((resolve) => {
  const s = createServer(handler);
  s.listen(0, "127.0.0.1", () => resolve({ s, base: `http://127.0.0.1:${s.address().port}` }));
});

test("posts each line to /mcp with the bearer from the environment, keeps the session id, and writes the answer back", async () => {
  const seen = [];
  const { s, base } = await listen(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, auth: req.headers.authorization, session: req.headers["mcp-session-id"], body: JSON.parse(body) });
    const m = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "S1" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { method: m.method } }));
  });
  const c = startClient(base);
  const first = await c.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const second = await c.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  c.close();
  s.close();
  assert.deepEqual(first.result, { method: "initialize" });
  assert.deepEqual(second.result, { method: "tools/list" });
  assert.equal(seen[0].url, "/mcp");
  assert.equal(seen[0].auth, "Bearer bearer-for-test");
  assert.equal(seen[0].session, undefined);
  assert.equal(seen[1].session, "S1", "the session id the instance issued is sent on the next call");
});

test("a line is a line only at a newline: U+2028, U+2029 and a bare CR inside a string go through whole, both ways", async () => {
  const awkward = "a\u2028b\u2029c\rd";
  const seen = [];
  const { s, base } = await listen(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    seen.push(m.params?.text);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { text: m.params.text } }));
  });
  const c = startClient(base);
  const reply = await Promise.race([c.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { text: awkward } }), new Promise((_, no) => setTimeout(() => no(new Error("no answer: the line was split")), 5000))]);
  c.close();
  s.close();
  assert.deepEqual(seen, [awkward]);
  assert.equal(reply.result.text, awkward);
});

test("a refused bearer becomes a JSON-RPC error that names the fix, not a hang", async () => {
  const { s, base } = await listen((req, res) => res.writeHead(401).end(JSON.stringify({ error: "unauthorized" })));
  const c = startClient(base);
  const reply = await c.send({ jsonrpc: "2.0", id: 9, method: "tools/list" });
  c.close();
  s.close();
  assert.match(reply.error.message, /refused the bearer.*assistant browser token/);
});

test("a refused connection asks the broker to start the instance, once, then retries", async () => {
  const asked = [];
  const broker = await listen(async (req, res) => {
    let body = "";
    for await (const x of req) body += x;
    asked.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    // The instance "comes up" on the port the client was pointed at.
    instance.s.listen(instance.port, "127.0.0.1");
  });
  // Reserve a free port, then free it so the first attempt is refused.
  const probe = await listen(() => {});
  const port = probe.s.address().port;
  await new Promise((r) => probe.s.close(r));
  const instance = { port, s: createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { up: true } }));
  }) };
  const c = startClient(`http://127.0.0.1:${port}`, { BROWSER_BROKER_URL: `${broker.base}/ensure` });
  const reply = await c.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
  c.close();
  broker.s.close();
  instance.s.close();
  assert.deepEqual(reply.result, { up: true });
  assert.deepEqual(asked, [{ cdpPort: port }]);
});

test("a broker that cannot start the instance surfaces its reason on the failed call", async () => {
  const broker = await listen((req, res) => res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: "no memory" })));
  const probe = await listen(() => {});
  const port = probe.s.address().port;
  await new Promise((r) => probe.s.close(r));
  const c = startClient(`http://127.0.0.1:${port}`, { BROWSER_BROKER_URL: `${broker.base}/ensure` });
  const reply = await c.send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  c.close();
  broker.s.close();
  assert.match(reply.error.message, /broker could not start the browser instance: no memory/);
});

test("with no bearer or no url it refuses to start", async () => {
  const child = spawn(process.execPath, [CLIENT, "--browserUrl", "http://127.0.0.1:1"], { env: { PATH: process.env.PATH }, stdio: "ignore" });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 2);
});
