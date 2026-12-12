#!/usr/bin/env node
// LOR-529: the stdio end of a container browser, so the guard shim can sit in front of it.
//
// `mcp-shim.mjs` proxies a stdio child, and chrome-devtools-mcp inside a client voice's browser
// container is reached over HTTP (deploy/browser-container/front.mjs). This is the child the
// shim spawns in place of chrome-devtools-mcp: it reads JSON-RPC lines on stdin, POSTs each to
// the instance's `/mcp` with the bearer, and writes the answers to stdout. It holds no policy
// and decides nothing, the same as the shim itself; every guard, gate and retry stays exactly
// where it was.
//
// Usage, from a voice's `servers[]` mount (the bearer comes from the mount's `env`, never argv):
//   node /app/browser-guard/mcp-shim.mjs -- node /app/browser-guard/mcp-http-client.mjs --browserUrl http://127.0.0.1:9412
//
// `--browserUrl` is the shim's own convention, kept on purpose: the shim reads the instance's
// port off it to ask the broker for the instance, so the port is never written twice.
//
// No dependencies: it runs inside the LibreChat container, where this repo's node_modules do
// not exist.
import { onLines } from "./lines.mjs";

const argv = process.argv.slice(2);
const urlFlag = argv.indexOf("--browserUrl");
const BASE = (urlFlag >= 0 ? argv[urlFlag + 1] : process.env.BROWSER_URL)?.replace(/\/+$/, "");
const TOKEN = process.env.BROWSER_TOKEN;
if (!BASE || !TOKEN) {
  console.error("usage: BROWSER_TOKEN=<bearer> mcp-http-client.mjs --browserUrl http://127.0.0.1:<port>");
  process.exit(2);
}
// The instance's own request timeout is 300 s; this stays above it so the answer, not the
// timeout, is what the caller sees.
const HTTP_TIMEOUT_MS = Number(process.env.BROWSER_HTTP_TIMEOUT_MS ?? 330_000);

// The instance is stopped by default and the broker starts it (docs/servers/browser-container.md).
// The shim asks the broker before every tools/call; the handshake and the tool listing are
// not tools/calls and reach this client first, so a refused connection here asks the broker
// the same question the shim asks, once, and then retries once.
const BROKER_URL = process.env.BROWSER_BROKER_URL || "http://127.0.0.1:8322/ensure";
const CDP_PORT = Number(new URL(BASE).port);

let session;
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const failure = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } });

async function ensureInstance() {
  const res = await fetch(BROKER_URL, {
    method: "POST",
    // The broker wants the service key of the head (`BROWSER_GATE_KEY`, LOR-777): it starts browsers, and anything on the host's loopback could ask.
    headers: { "content-type": "application/json", ...(process.env.BROWSER_GATE_KEY ? { "x-browser-gate-key": process.env.BROWSER_GATE_KEY } : {}) },
    body: JSON.stringify({ cdpPort: CDP_PORT }),
    signal: AbortSignal.timeout(Number(process.env.BROWSER_BROKER_TIMEOUT_MS ?? 90_000)),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok || !answer?.ok) throw new Error(`the broker could not start the browser instance: ${answer?.reason || res.status}`);
}

async function post(msg) {
  try {
    return await postOnce(msg);
  } catch (err) {
    if (err.cause?.code !== "ECONNREFUSED") throw err;
    await ensureInstance();
    return postOnce(msg);
  }
}

async function postOnce(msg) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) session = sid;
  if (res.status === 202) return;
  const text = await res.text();
  if (res.status === 401) throw new Error("the browser instance refused the bearer (credential rotated? run `assistant browser token`)");
  if (!res.ok) throw new Error(`browser instance answered ${res.status}: ${text.slice(0, 200)}`);
  // Written verbatim: the front already restored the caller's own id.
  process.stdout.write(`${text}\n`);
}

// Lines end at "\n" only (lines.mjs): `node:readline` also ends one at U+2028, U+2029 and a bare "\r", which JSON allows inside a
// string, and a call that held one was split in two, neither half parsed, and never answered.
onLines(process.stdin, (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // Not awaited inline: every message is id-matched, so a slow call never holds up the next.
  post(msg).catch((err) => {
    // `fetch failed` hides the errno in `cause`; the shim's retry keys on ECONNREFUSED in the
    // text, so it is spelled out and a browser that is still starting gets retried, not reported.
    const cause = err.cause?.code ? ` (${err.cause.code})` : "";
    if (msg.id !== undefined) failure(msg.id, `${err.message}${cause}`);
    else console.error(`[mcp-http-client] ${msg.method}: ${err.message}${cause}`);
  });
});
process.stdin.on("end", () => {
  if (session) fetch(`${BASE}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": session }, signal: AbortSignal.timeout(2000) }).catch(() => {});
});
