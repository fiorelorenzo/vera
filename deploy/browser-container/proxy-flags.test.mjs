// A fetch that follows a redirect to 127.0.0.1 must go through the egress proxy, not around it. A real Chrome with the container's proxy flags, a proxy that refuses everything and
// an internal service on loopback: the service is never reached, and the proxy is the one that answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsBinary } from "../test-sandbox/prerequisites.mjs";
import { proxyFlags } from "./proxy-flags.mjs";

test("the proxy flags are none without a proxy, and take loopback off Chrome's bypass list with one", () => {
  assert.deepEqual(proxyFlags(undefined), []);
  assert.deepEqual(proxyFlags(""), []);
  assert.deepEqual(proxyFlags("http://egress:3128"), ["--proxy-server=http://egress:3128", "--proxy-bypass-list=<-loopback>"]);
});

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

async function followRedirect(flags) {
  const internal = [];
  const proxied = [];
  const target = await listen((req, res) => {
    internal.push(req.url);
    res.writeHead(200, { "content-type": "text/plain" }).end("INTERNAL SECRET");
  });
  const proxy = await listen((req, res) => {
    proxied.push(req.url);
    res.writeHead(403).end("refused by the egress proxy");
  });
  // Besides the page under test, Chrome sends its own background traffic (component updates, Google services) through the proxy: a CONNECT per host, answered with a 403 and torn down with
  // Chrome, sometimes with a reset. Node hands a CONNECT socket over with no error listener, so that reset would be an uncaught exception failing whatever test is running.
  proxy.on("connect", (req, socket) => {
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const web = await listen((req, res) => {
    if (req.url === "/file.pdf") return void res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/internal` }).end();
    res.writeHead(200).end("page");
  });
  const dir = mkdtempSync(join(tmpdir(), "proxy-flags-"));
  // A free port, asked for and let go; Chrome binds it a moment later.
  const probe = await listen((req, res) => res.end());
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const chrome = spawn(process.env.CHROME_BIN || "google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${dir}`, ...flags(`http://127.0.0.1:${proxy.address().port}`), "about:blank"], { stdio: "ignore" });
  try {
    let page;
    for (let i = 0; i < 300 && !page; i++) {
      await new Promise((r) => setTimeout(r, 100));
      page = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])).find((t) => t.type === "page");
    }
    assert.ok(page, "Chrome did not start");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r));
    let id = 0;
    const pending = new Map();
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) pending.get(m.id)(m);
    });
    const send = (method, params = {}) => new Promise((r) => {
      pending.set(++id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
    const frameId = (await send("Page.getFrameTree")).result.frameTree.frame.id;
    const loaded = await send("Network.loadNetworkResource", { frameId, url: `http://localhost:${web.address().port}/file.pdf`, options: { disableCache: true, includeCredentials: true } });
    ws.close();
    return { resource: loaded.result.resource, internal, proxied };
  } finally {
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await gone;
    for (const s of [target, proxy, web]) s.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a redirect to 127.0.0.1 never reaches the internal service: the proxy answers it", { skip: needsBinary("google-chrome"), timeout: 60_000 }, async () => {
  const bounded = await followRedirect(proxyFlags);
  assert.deepEqual(bounded.internal, [], "the internal service was not touched");
  assert.equal(bounded.resource.success, false);
  assert.equal(bounded.resource.httpStatusCode, 403);
  assert.ok(bounded.proxied.some((url) => url.includes("/file.pdf")), "the page itself went through the proxy");
});

test("without the bypass-list flag the same redirect reaches it (what the flag closes)", { skip: needsBinary("google-chrome"), timeout: 60_000 }, async () => {
  const open = await followRedirect((proxy) => [`--proxy-server=${proxy}`]);
  assert.deepEqual(open.internal, ["/internal"]);
  assert.equal(open.resource.success, true);
});
