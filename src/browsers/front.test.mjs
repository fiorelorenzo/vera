import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";
import { bearerMatches, createFront, createMultiplexer } from "../../deploy/browser-container/front.mjs";
import { createScreen } from "../../deploy/browser-container/screen.mjs";
import { deriveToken } from "./token.mjs";

const TOKEN = "t".repeat(48);

// A stdio MCP server stand-in: counts how many times it was initialized, answers tools/call after
// the delay the call asks for, and echoes the capabilities it was initialized with.
const CHILD = `
const rl = require("node:readline").createInterface({ input: process.stdin });
let inits = 0, caps = null;
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") { inits++; caps = m.params.capabilities; return out({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "fake" }, inits, caps } }); }
  if (m.method === "notifications/initialized") return;
  if (m.method === "tools/call") return setTimeout(() => out({ jsonrpc: "2.0", id: m.id, result: { echo: m.params.arguments.tag, inits } }), m.params.arguments.delay ?? 0);
  if (m.method === "boom") process.exit(3);
  out({ jsonrpc: "2.0", id: m.id, result: {} });
});`;

// A child that frames its pipes at "\n" only, as the MCP SDK does, and answers every call with text that holds the three
// characters `node:readline` would end a line at.
const AWKWARD = "a\u2028b\u2029c\rd";
const FRAMING_CHILD = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id === undefined) continue;
    const text = m.method === "tools/call" ? m.params.arguments.text : "ok";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { text, serverInfo: { name: "fake" } } }) + "\\n");
  }
});`;

let dir, cdp, cdpUrl, front, base, mcp;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "front-test-"));
  writeFileSync(join(dir, "child.cjs"), CHILD);
  cdp = createServer((req, res) => {
    if (req.url === "/json/version") return res.end(JSON.stringify({ Browser: "Chrome/1", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" }));
    if (req.url === "/json/list") return res.end(JSON.stringify([{ id: "P1", type: "page", url: "http://a/", title: "A", webSocketDebuggerUrl: "ws://x", devtoolsFrontendUrl: "/devtools/x" }]));
    res.writeHead(404).end();
  });
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  cdpUrl = `http://127.0.0.1:${cdp.address().port}`;
  mcp = createMultiplexer({ command: process.execPath, args: [join(dir, "child.cjs")], env: process.env, requestTimeoutMs: 3000 });
  front = createFront({ token: TOKEN, cdpUrl, mcp });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${front.address().port}`;
});

after(() => {
  mcp.close();
  front.close();
  cdp.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (body, headers = {}) =>
  fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("bearerMatches accepts exactly the token and nothing near it", () => {
  assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
  for (const h of [undefined, "", TOKEN, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, `bearer ${TOKEN}`, "Bearer "]) assert.equal(bearerMatches(h, TOKEN), false, String(h));
});

test("the front refuses a token shorter than 32 characters at construction", () => {
  assert.throws(() => createFront({ token: "short", cdpUrl, mcp }), /at least 32/);
});

test("/mcp answers 401 with no body detail for a missing or wrong bearer", async () => {
  const none = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
  const wrong = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer nope" });
  assert.equal(none.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "unauthorized" });
});

test("raw CDP control is not reachable, the open pages and the version need the bearer, and what they answer carries no websocket urls; only /health is open", async () => {
  for (const [method, path] of [["PUT", "/json/new"], ["GET", "/json/close/P1"], ["GET", "/json/protocol"], ["GET", "/devtools/browser/x"], ["GET", "/"]]) {
    assert.equal((await fetch(`${base}${path}`, { method })).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
  for (const path of ["/json/version", "/json/list"]) {
    for (const authorization of [undefined, "Bearer nope", `Bearer ${TOKEN}x`]) {
      const res = await fetch(`${base}${path}`, { headers: authorization ? { authorization } : {} });
      assert.equal(res.status, 401, `${path} with ${authorization}`);
      assert.deepEqual(await res.json(), { error: "unauthorized" }, "an unauthenticated read learns nothing of the pages");
    }
  }
  const auth = { authorization: `Bearer ${TOKEN}` };
  const version = await (await fetch(`${base}/json/version`, { headers: auth })).json();
  assert.equal(version.Browser, "Chrome/1");
  assert.ok(!("webSocketDebuggerUrl" in version));
  const pages = await (await fetch(`${base}/json/list`, { headers: auth })).json();
  assert.deepEqual(pages, [{ id: "P1", type: "page", url: "http://a/", title: "A" }]);
});

test("health says 503 when the browser behind it does not answer", async () => {
  const dead = createFront({ token: TOKEN, cdpUrl: "http://127.0.0.1:1", mcp });
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const res = await fetch(`http://127.0.0.1:${dead.address().port}/health`);
  dead.close();
  assert.equal(res.status, 503);
});

test("a second client's initialize is answered from the first one, and client capabilities never reach the child", async () => {
  const a = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "a" } } });
  const b = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { sampling: {} }, clientInfo: { name: "b" } } });
  const [ja, jb] = [await a.json(), await b.json()];
  assert.equal(ja.result.inits, 1);
  assert.equal(jb.result.inits, 1, "the child was initialized once for both clients");
  assert.deepEqual(ja.result.caps, {}, "a roots capability would make the child ask the client for roots over a transport that cannot carry the request");
  assert.notEqual(a.headers.get("mcp-session-id"), b.headers.get("mcp-session-id"));
});

test("two clients that both number their request 1 get their own answers back, out of order", async () => {
  const [slow, fast] = await Promise.all([
    post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: { tag: "slow", delay: 150 } } }).then((r) => r.json()),
    post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: { tag: "fast", delay: 0 } } }).then((r) => r.json()),
  ]);
  assert.equal(slow.id, 1);
  assert.equal(slow.result.echo, "slow");
  assert.equal(fast.id, 1);
  assert.equal(fast.result.echo, "fast");
});

test("a notification is accepted with 202 and a batch or a non-request is refused with 400", async () => {
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await post([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).status, 400);
  assert.equal((await post({ id: 1 })).status, 400);
  assert.equal((await post("not json")).status, 400);
});

test("a body over 1 MiB is refused with 413", async () => {
  const res = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { pad: "x".repeat(1024 * 1024 + 10) } } }));
  assert.equal(res.status, 413);
});

test("a child that dies fails the call in flight with an error the caller can read, and the next call restarts it", async () => {
  const died = await (await post({ jsonrpc: "2.0", id: 7, method: "boom" })).json();
  assert.equal(died.id, 7);
  assert.match(died.error.message, /exited/);
  const after = await (await post({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "x", arguments: { tag: "again" } } })).json();
  assert.equal(after.result.echo, "again");
  assert.equal(after.result.inits, 1, "the restarted child was initialized again, once");
});

test("a child's answer that holds U+2028, U+2029 or a bare CR is one message, and a call that carries them reaches the child whole", async () => {
  writeFileSync(join(dir, "framing.cjs"), FRAMING_CHILD);
  const m = createMultiplexer({ command: process.execPath, args: [join(dir, "framing.cjs")], env: process.env, requestTimeoutMs: 3000 });
  try {
    const out = await m.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: { text: AWKWARD } } });
    assert.equal(out.body.error, undefined, JSON.stringify(out.body));
    assert.equal(out.body.result.text, AWKWARD);
  } finally {
    m.close();
  }
});

test("a request that gets no answer within the timeout is answered with an error instead of hanging", async () => {
  const slowMcp = createMultiplexer({ command: process.execPath, args: [join(dir, "child.cjs")], env: process.env, requestTimeoutMs: 100 });
  const out = await slowMcp.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "x", arguments: { tag: "late", delay: 1000 } } });
  slowMcp.close();
  assert.equal(out.body.id, 5);
  assert.match(out.body.error.message, /no answer .* within 100 ms/);
});

test("/cdp carries the cookie import to the browser for the bearer alone, and no other command", async () => {
  const chrome = await startFakeChrome();
  const door = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp });
  await new Promise((r) => door.listen(0, "127.0.0.1", r));
  const cdp = (body, headers = { authorization: `Bearer ${TOKEN}` }) => fetch(`http://127.0.0.1:${door.address().port}/cdp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    const cookie = { name: "sid", value: "v", domain: "example.com", path: "/", secure: true, httpOnly: true };
    assert.equal((await cdp({ method: "Storage.setCookies", params: { cookies: [cookie] } }, {})).status, 401, "no bearer, no door");
    assert.equal((await cdp({ method: "Storage.setCookies", params: { cookies: [cookie] } }, { authorization: "Bearer nope" })).status, 401);
    assert.deepEqual(chrome.setCalls, [], "an unauthenticated call never reached the browser");

    const set = await cdp({ method: "Storage.setCookies", params: { cookies: [cookie] } });
    assert.equal(set.status, 200);
    const got = await (await cdp({ method: "Storage.getCookies" })).json();
    assert.deepEqual(got.result.cookies.map((c) => c.name), ["sid"]);

    for (const method of ["Browser.close", "Runtime.evaluate", "Page.navigate", "Storage.clearCookies"]) {
      assert.equal((await cdp({ method, params: {} })).status, 403, method);
    }
    assert.equal((await fetch(`http://127.0.0.1:${door.address().port}/cdp`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  } finally {
    door.close();
    await chrome.close();
  }
});

test("/cdp carries the two commands that close a sign-in's tabs, for the bearer alone", async () => {
  const pages = [{ url: "https://example.com/", title: "mine" }, { url: "http://localhost:8123/oauth2callback?state=k3f9x0aB7q-Zr_1w&code=x", title: "redirect" }];
  const chrome = await startFakeChrome({ pages });
  const door = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp });
  await new Promise((r) => door.listen(0, "127.0.0.1", r));
  const cdp = (body, headers = { authorization: `Bearer ${TOKEN}` }) => fetch(`http://127.0.0.1:${door.address().port}/cdp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    const { result } = await (await cdp({ method: "Target.getTargets" })).json();
    const redirect = result.targetInfos.find((t) => t.title === "redirect").targetId;
    assert.equal((await cdp({ method: "Target.closeTarget", params: { targetId: redirect } }, {})).status, 401);
    assert.deepEqual(chrome.closeCalls, [], "an unauthenticated call never reached the browser");
    assert.deepEqual(await (await cdp({ method: "Target.closeTarget", params: { targetId: redirect } })).json(), { result: { success: true } });
    assert.equal((await cdp({ method: "Target.createTarget", params: { url: "about:blank" } })).status, 200);
    assert.deepEqual(pages.map((p) => p.title), ["mine", "about:blank"]);
  } finally {
    door.close();
    await chrome.close();
  }
});

test("/cdp answers what the browser said when it refuses a cookie, and 502 when the browser cannot be asked", async () => {
  const chrome = await startFakeChrome({ refuse: ["bad"] });
  const door = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp });
  const dead = createFront({ token: TOKEN, cdpUrl: "http://127.0.0.1:1", mcp });
  await Promise.all([door, dead].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const call = (server, body) => fetch(`http://127.0.0.1:${server.address().port}/cdp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  try {
    const refused = await (await call(door, { method: "Storage.setCookies", params: { cookies: [{ name: "bad", value: "x", domain: "a.example", path: "/" }] } })).json();
    assert.match(refused.error.message, /Invalid cookie/);
    assert.equal((await call(dead, { method: "Storage.getCookies" })).status, 502);
  } finally {
    door.close();
    dead.close();
    await chrome.close();
  }
});

test("a bearer derived for one profile opens none of another profile's doors, and the master it came from is not one", async () => {
  const master = `master-${"m".repeat(32)}`;
  const tokenOf = (profile) => deriveToken(master, { tenantId: "acme", profile });
  const chrome = await startFakeChrome();
  const screen = createScreen({ vncPort: 1, refuseLoopback: false });
  const front = createFront({ token: tokenOf("alpha"), cdpUrl: chrome.url, mcp, screen });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const port = front.address().port;
  const call = (path, bearer, body = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  try {
    await screen.control({ action: "open" });
    const cookie = { name: "sid", value: "v", domain: "example.com", path: "/" };
    for (const bearer of [tokenOf("beta"), deriveToken(master, { tenantId: "other", profile: "alpha" }), master, null]) {
      assert.equal((await call("/mcp", bearer, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401, "/mcp");
      assert.equal((await call("/cdp", bearer, { method: "Storage.setCookies", params: { cookies: [cookie] } })).status, 401, "/cdp");
      assert.equal((await call("/screen", bearer, { action: "status" })).status, 401, "/screen");
      const upgrade = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/websockify`, { protocols: "binary", ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}) });
        ws.onopen = () => resolve("open");
        ws.onerror = () => resolve("refused");
      });
      assert.equal(upgrade, "refused", "/websockify while a handoff has the screen open");
    }
    assert.deepEqual(chrome.setCalls, [], "nothing reached the browser");
    assert.equal((await call("/screen", tokenOf("alpha"), { action: "status" })).status, 200, "its own bearer still does");
  } finally {
    screen.close();
    front.closeAllConnections();
    front.close();
    await chrome.close();
  }
});

// ---- the raw debugging door ----------------------------------------------------------------------------------------------------------------

/** A stand-in for Chrome's own port: the DevTools JSON endpoints with Chrome's addresses of itself, and a WebSocket that greets and echoes the size of what it is sent. */
async function startRawChrome() {
  const seen = [];
  const closed = new Set();
  const sockets = new Set();
  let port;
  const page = (id) => ({ id, type: "page", title: "T", url: "http://a/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`, devtoolsFrontendUrl: `/devtools/inspector.html?ws=127.0.0.1:${port}/devtools/page/${id}` });
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, host: req.headers.host });
    const json = (code, body) => res.writeHead(code, { "content-type": "application/json; charset=UTF-8" }).end(JSON.stringify(body, null, 2));
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/json/version") return json(200, { Browser: "Chrome/158", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/B1` });
    if (u.pathname === "/json/list" || u.pathname === "/json") return json(200, ["P1", "P2"].filter((id) => !closed.has(id)).map(page));
    if (u.pathname === "/json/new") {
      if (req.method !== "PUT") return res.writeHead(405).end("Using unsafe HTTP verb GET to invoke /json/new. Use PUT instead.");
      return json(200, { ...page("P3"), url: decodeURIComponent(u.search.slice(1)) });
    }
    if (u.pathname.startsWith("/json/close/")) {
      closed.add(u.pathname.split("/").pop());
      return res.writeHead(200, { "content-type": "text/plain" }).end("Target is closing");
    }
    if (u.pathname === "/json/protocol") return json(200, { domains: [] });
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ upgrade: req.url, host: req.headers.host, origin: req.headers.origin, authorization: req.headers.authorization });
    const key = req.headers["sec-websocket-key"];
    const sha1 = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    sockets.add(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${sha1}\r\n\r\n`);
    const text = (s) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(s)]), Buffer.from(s)]);
    socket.write(text(`hello ${req.url}`));
    let total = 0;
    socket.on("data", (buf) => {
      total += buf.length;
      socket.write(text(`got ${total}`));
    });
    socket.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  return { server, seen, port, sockets, url: `http://127.0.0.1:${port}` };
}

async function withRawFront(run, runtime = null) {
  const chrome = await startRawChrome();
  const stub = createMultiplexer({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: process.env });
  const raw = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp: stub, runtime });
  await new Promise((r) => raw.listen(0, "127.0.0.1", r));
  const at = `127.0.0.1:${raw.address().port}`;
  try {
    await run({ chrome, at, base: `http://${at}` });
  } finally {
    stub.close();
    raw.close();
    for (const socket of chrome.sockets) socket.destroy(); // the stand-in never answers a close frame
    chrome.server.close();
    chrome.server.closeAllConnections();
    raw.closeAllConnections();
  }
}

const AUTH = { authorization: `Bearer ${TOKEN}` };

test("/cdp-raw refuses every path, the WebSocket upgrade included, without the bearer or with another one, and Chrome's port is never asked", async () => {
  await withRawFront(async ({ chrome, base, at }) => {
    const paths = ["/json/version", "/json/list", "/json", "/json/new?http://a/", "/json/close/P1", "/json/activate/P1", "/json/protocol", "/devtools/browser/B1", "/devtools/page/P1", "/"];
    for (const headers of [{}, { authorization: `Bearer ${"x".repeat(48)}` }, { authorization: TOKEN }]) {
      for (const path of paths) {
        for (const method of ["GET", "PUT"]) {
          const res = await fetch(`${base}/cdp-raw${path}`, { method, headers });
          assert.equal(res.status, 401, `${method} ${path}`);
        }
      }
    }
    for (const path of ["/devtools/browser/B1", "/devtools/page/P1", "/json/version"]) {
      for (const authorization of [undefined, `Bearer ${"x".repeat(48)}`]) {
        const ws = new WebSocket(`ws://${at}/cdp-raw${path}`, { headers: authorization ? { authorization } : {} });
        const outcome = await new Promise((resolve) => {
          ws.onopen = () => resolve("open");
          ws.onerror = () => resolve("refused");
        });
        assert.equal(outcome, "refused", `upgrade ${path}`);
      }
    }
    assert.deepEqual(chrome.seen, [], "nothing reached Chrome");
  });
});

test("/cdp-raw proxies the JSON endpoints to Chrome's own port and rewrites its addresses to the front's base as the caller reached it", async () => {
  await withRawFront(async ({ chrome, base, at }) => {
    const version = await (await fetch(`${base}/cdp-raw/json/version`, { headers: AUTH })).json();
    assert.deepEqual(version, { Browser: "Chrome/158", webSocketDebuggerUrl: `ws://${at}/cdp-raw/devtools/browser/B1` });
    for (const path of ["/json/list", "/json"]) {
      const list = await (await fetch(`${base}/cdp-raw${path}`, { headers: AUTH })).json();
      assert.deepEqual(list.map((p) => p.id), ["P1", "P2"], path);
      assert.equal(list[0].webSocketDebuggerUrl, `ws://${at}/cdp-raw/devtools/page/P1`);
      assert.equal(list[0].devtoolsFrontendUrl, `/cdp-raw/devtools/inspector.html?ws=${at}/cdp-raw/devtools/page/P1`);
      assert.equal(list[0].url, "http://a/", "a page's own address is not touched");
    }
    // The address the caller reached the front by is the one it is given back, whatever the front listens on, and TLS in front of it is wss.
    const named = await new Promise((resolve, reject) => {
      httpRequest(`${base}/cdp-raw/json/version`, { headers: { ...AUTH, host: "vera.example:8443", "x-forwarded-proto": "https" } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(JSON.parse(body)));
      }).on("error", reject).end();
    });
    assert.equal(named.webSocketDebuggerUrl, "wss://vera.example:8443/cdp-raw/devtools/browser/B1");
    assert.ok(chrome.seen.every((s) => s.host === `127.0.0.1:${chrome.port}`), "Chrome is asked by its own address");
    // Chrome's other endpoints are not carried, nor other verbs.
    assert.equal((await fetch(`${base}/cdp-raw/json/protocol`, { headers: AUTH })).status, 404);
    assert.equal((await fetch(`${base}/cdp-raw/json/version`, { method: "POST", headers: AUTH })).status, 405);
    assert.equal(chrome.seen.some((s) => s.url === "/json/protocol"), false);
  });
});

test("/json/new and /json/close work through /cdp-raw", async () => {
  await withRawFront(async ({ chrome, base, at }) => {
    const made = await (await fetch(`${base}/cdp-raw/json/new?http://b.example/x`, { method: "PUT", headers: AUTH })).json();
    assert.equal(made.id, "P3");
    assert.equal(made.url, "http://b.example/x", "the query reaches Chrome whole");
    assert.equal(made.webSocketDebuggerUrl, `ws://${at}/cdp-raw/devtools/page/P3`);
    assert.deepEqual(chrome.seen.at(-1), { method: "PUT", url: "/json/new?http://b.example/x", host: `127.0.0.1:${chrome.port}` });
    const closed = await fetch(`${base}/cdp-raw/json/close/P1`, { headers: AUTH });
    assert.equal(closed.status, 200);
    assert.equal(await closed.text(), "Target is closing", "Chrome's plain answer goes through");
    const list = await (await fetch(`${base}/cdp-raw/json/list`, { headers: AUTH })).json();
    assert.deepEqual(list.map((p) => p.id), ["P2"]);
  });
});

test("/cdp-raw pipes the WebSocket both ways, without the bearer or the Origin reaching Chrome, and a frame of any size passes", async () => {
  await withRawFront(async ({ chrome, at }) => {
    const ws = new WebSocket(`ws://${at}/cdp-raw/devtools/page/P1?x=1`, { headers: AUTH });
    const got = [];
    ws.onmessage = (e) => got.push(String(e.data));
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("socket refused"));
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(got[0], "hello /devtools/page/P1?x=1", "what Chrome sends first arrives");
    ws.send("x".repeat(70_000));
    for (let i = 0; i < 60 && !(got.length > 1 && Number(got.at(-1).slice(4)) >= 70_000); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(got[1], /^got \d+$/, "what the caller sends reaches Chrome and its answer comes back");
    assert.ok(Number(got.at(-1).slice(4)) >= 70_000, "the large frame was piped whole");
    const up = chrome.seen.find((s) => s.upgrade);
    assert.equal(up.host, `127.0.0.1:${chrome.port}`);
    assert.equal(up.authorization, undefined, "the bearer stays at the front");
    ws.close();
    // A socket path that is not a DevTools one is refused, bearer or not.
    const other = new WebSocket(`ws://${at}/cdp-raw/devtools/../json`, { headers: AUTH });
    assert.equal(await new Promise((resolve) => { other.onopen = () => resolve("open"); other.onerror = () => resolve("refused"); }), "refused");
  });
});

test("an idle child is stopped, the next call starts a new one, and a uid from before the restart is refused until a snapshot is taken", async () => {
  const m = createMultiplexer({ command: process.execPath, args: [join(dir, "child.cjs")], env: process.env, requestTimeoutMs: 3000, idleMs: 150 });
  const call = (id, name, args) => m.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  try {
    await m.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const first = await call(2, "take_snapshot", { tag: "a" });
    assert.equal(first.body.result.echo, "a");
    const ok = await call(3, "click", { uid: "1_1", tag: "b" });
    assert.equal(ok.body.result.echo, "b", "a uid after a snapshot on the same child is let through");
    await new Promise((r) => setTimeout(r, 400));
    const refused = await call(4, "click", { uid: "1_1", tag: "c" });
    assert.equal(refused.body.result.isError, true, "the old uid is not used blindly");
    assert.match(refused.body.result.content[0].text, /take_snapshot/);
    const plain = await call(5, "list_pages", { tag: "d" });
    assert.equal(plain.body.result.echo, "d");
    assert.equal(plain.body.result.inits, 1, "the restarted child was initialized again, once");
    await call(6, "take_snapshot", { tag: "e" });
    const again = await call(7, "click", { uid: "1_1", tag: "f" });
    assert.equal(again.body.result.echo, "f");
  } finally {
    m.close();
  }
});

test("a child with a call in flight is not stopped by the idle timer", async () => {
  const m = createMultiplexer({ command: process.execPath, args: [join(dir, "child.cjs")], env: process.env, requestTimeoutMs: 3000, idleMs: 100 });
  try {
    await m.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const slow = await m.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x", arguments: { tag: "slow", delay: 400 } } });
    assert.equal(slow.body.result.echo, "slow");
  } finally {
    m.close();
  }
});

test("what drives the browser holds it while it lasts, and what only looks does not", async () => {
  const chrome = await startFakeChrome({ pages: [{ url: "https://a.example/", title: "a" }] });
  const events = [];
  let held = 0;
  const runtime = {
    fail: false,
    switching: () => false,
    steady: (work) => (events.push("steady"), work()),
    use: async () => {
      if (runtime.fail) throw new Error("no display");
      events.push("hold");
      held++;
      return () => (events.push("release"), held--);
    },
  };
  const stub = { handle: async (msg) => (events.push(`mcp held=${held}`), { status: msg.id === undefined ? 202 : 200, body: { jsonrpc: "2.0", id: msg.id, result: {} } }) };
  const front = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp: stub, runtime });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const authorization = `Bearer ${TOKEN}`;
  const ask = async (path, options = {}) => {
    events.length = 0;
    const res = await fetch(`http://127.0.0.1:${front.address().port}${path}`, { ...options, headers: { authorization, ...options.headers } });
    const text = await res.text();
    return { status: res.status, text, events: [...events] };
  };
  const mcpCall = (msg) => ask("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  try {
    assert.deepEqual((await mcpCall({ id: 1, method: "tools/call", params: { name: "x" } })).events, ["hold", "mcp held=1", "release"]);
    assert.deepEqual((await mcpCall({ method: "notifications/initialized" })).events, ["mcp held=0"]);
    assert.deepEqual((await ask("/cdp-raw/json/version")).events, ["hold", "release"], "its answer names the browser a client will connect to");
    assert.deepEqual((await ask("/cdp-raw/json/version", { headers: { "x-vera-watch": "1" } })).events, []);
    assert.deepEqual((await ask("/json/list")).events, []);
    assert.deepEqual((await ask("/cdp-raw/json/close/ABC")).events, []);
    assert.deepEqual((await ask("/cdp", { method: "POST", body: JSON.stringify({ method: "Storage.getCookies" }) })).events, ["steady"]);

    runtime.fail = true;
    const refused = await mcpCall({ id: 7, method: "tools/call", params: { name: "x" } });
    assert.deepEqual(refused.events, [], "the browser server is not asked");
    assert.match(JSON.parse(refused.text).error.message, /no display/);
    assert.equal(held, 0);
  } finally {
    front.closeAllConnections();
    front.close();
    await chrome.close();
  }
});

test("a raw socket holds the browser until it closes, one that left while the browser was starting holds nothing, and a reader's never does", async () => {
  let held = 0;
  let asked = 0;
  let started = Promise.resolve();
  const runtime = {
    switching: () => false,
    steady: (work) => work(),
    use: async () => {
      asked++;
      held++;
      await started;
      return () => held--;
    },
  };
  const until = async (what, check) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`never happened: ${what}`);
  };
  await withRawFront(async ({ chrome, at }) => {
    const connectRaw = (headers = {}) => new WebSocket(`ws://${at}/cdp-raw/devtools/browser/B1`, { headers: { ...AUTH, ...headers } });
    const opened = (ws) => new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
    const reader = connectRaw({ "x-vera-watch": "1" });
    await opened(reader);
    assert.equal(asked, 0);

    const ws = connectRaw();
    await opened(ws);
    assert.equal(held, 1);
    for (const socket of chrome.sockets) socket.destroy();
    await until("the closed socket lets go", () => held === 0);

    let start;
    started = new Promise((r) => (start = r));
    const upgrades = chrome.seen.length;
    const { hostname, port } = new URL(`http://${at}`);
    const gone = connect({ host: hostname, port: Number(port) });
    gone.on("error", () => {});
    gone.write(`GET /cdp-raw/devtools/browser/B1 HTTP/1.1\r\nHost: ${at}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await until("the socket waits for the browser", () => asked === 2);
    gone.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 100));
    start();
    await until("it lets go", () => held === 0);
    assert.equal(chrome.seen.length, upgrades, "Chrome was never asked");
  }, runtime);
});
