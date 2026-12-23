// A fetch that follows a redirect to 127.0.0.1 must go through the egress proxy, not around it. A real Chrome with the container's proxy flags, a proxy that refuses everything and
// an internal service on loopback: the service is never reached, and the proxy is the one that answers.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { needsBinary } from "../test-sandbox/prerequisites.mjs";
import { proxyFlags } from "./proxy-flags.mjs";

const CHROME = process.env.CHROME_BIN || "google-chrome";

// The first Chrome a machine starts reads its install from disk, a few hundred MB of it as page faults: on a fresh CI runner that takes 5 to 10 s with nothing else running, and beside the
// rest of the suite it has passed the 25 s a test gives Chrome to come up (the second start takes under half a second). So that start is made here and waited for to its end: Chrome prints
// an empty page and exits. The deadlines below then time Chrome, not the machine's disk. The hook's own limit only ends a Chrome that hangs.
before(async () => {
  if (needsBinary("google-chrome")) return;
  const dir = mkdtempSync(join(tmpdir(), "proxy-flags-first-"));
  try {
    // A proxy that is not there, so that nothing of this start leaves the machine.
    await promisify(execFile)(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--proxy-server=127.0.0.1:9", `--user-data-dir=${dir}`, "--dump-dom", "about:blank"]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, { timeout: 180_000 });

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

// Every wait below ends: Chrome gets 25 s to come up, the DevTools exchange 15 s, and the stop 5 s before it is killed, inside the tests' 60 s.
const START_MS = 25_000;
const SESSION_MS = 15_000;
const STOP_MS = 5_000;

/** Polls `probe` every 50 ms until it answers something truthy, or throws when `deadline` (an epoch time) has passed. */
async function until(what, deadline, probe) {
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`${what}: not there in time`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function bounded(what, ms, work) {
  let timer;
  const late = new Promise((_, no) => {
    timer = setTimeout(() => no(new Error(`${what}: no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function stop(chrome) {
  if (chrome.pid === undefined || chrome.exitCode !== null || chrome.signalCode !== null) return;
  const gone = new Promise((r) => chrome.once("exit", r));
  chrome.kill();
  const force = setTimeout(() => chrome.kill("SIGKILL"), STOP_MS);
  await gone;
  clearTimeout(force);
}

/** One DevTools socket: `send` answers with the reply to that call, and fails when the socket closes first. */
function devtools(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.resolve(m);
  });
  const closed = () => {
    for (const { reject } of pending.values()) reject(new Error("the DevTools socket closed"));
    pending.clear();
  };
  ws.addEventListener("close", closed);
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("the DevTools socket did not open")), { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error("the DevTools socket is not open"));
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, opened, send };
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
  // Chrome picks its debugging port itself (0) and writes it to DevToolsActivePort in its profile. A port asked for here and let go again is free for any other test file's server until Chrome
  // binds it, and a server that holds it takes the /json/list request in Chrome's place (the broker of guard/mcp-http-client.test.mjs did, threw on the empty body and never answered).
  const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${dir}`, ...flags(`http://127.0.0.1:${proxy.address().port}`), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  chrome.stderr.on("data", (d) => {
    log = (log + d).slice(-2000);
  });
  let ended;
  chrome.once("exit", (code, signal) => {
    ended = code ?? signal;
  });
  chrome.once("error", (e) => {
    ended = e.message;
  });
  let session;
  try {
    const startBy = Date.now() + START_MS;
    const alive = () => {
      if (ended !== undefined) throw new Error(`Chrome exited (${ended}) before it was ready:\n${log}`);
    };
    const port = await until("Chrome's debugging port", startBy, () => {
      alive();
      try {
        // Two lines, the port and the browser's socket path: a file read half way through its write is not taken for a port.
        return Number(/^(\d+)\n\/devtools\//.exec(readFileSync(join(dir, "DevToolsActivePort"), "utf8"))?.[1]) || false;
      } catch {
        return false;
      }
    });
    const page = await until("Chrome's first page", startBy, async () => {
      alive();
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(Math.max(100, Math.min(2_000, startBy - Date.now()))) }).then((r) => r.json()).catch(() => []);
      return targets.find((t) => t.type === "page");
    });
    session = devtools(page.webSocketDebuggerUrl);
    const loaded = await bounded("the DevTools exchange", SESSION_MS, (async () => {
      await session.opened;
      const frameId = (await session.send("Page.getFrameTree")).result.frameTree.frame.id;
      return session.send("Network.loadNetworkResource", { frameId, url: `http://localhost:${web.address().port}/file.pdf`, options: { disableCache: true, includeCredentials: true } });
    })());
    return { resource: loaded.result.resource, internal, proxied };
  } finally {
    session?.ws.close();
    await stop(chrome);
    chrome.stderr.destroy();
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
