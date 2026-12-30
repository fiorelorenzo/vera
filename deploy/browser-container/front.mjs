// The one listener a client voice's browser container publishes.
//
// chrome-devtools-mcp speaks stdio only (1.10.1 has no HTTP transport), and the Chrome it
// drives must stay private to the container. This file sits between the two and the host:
//
//   host 127.0.0.1:<port> -> POST /mcp (bearer) -> one chrome-devtools-mcp child on stdio
//                                                 -> Chrome on the container's own loopback
//
// What it is NOT: a general reverse proxy. Raw CDP (the websocket, /json/new, /json/close) is
// never reachable from outside the container, because a CDP socket is full control of the
// browser and has no authentication of its own. Everything that can change the browser goes
// through `/mcp`, which needs the per-instance bearer, and `/mcp` is what the guard shim
// fronts on the other side (`guard/mcp-http-client.mjs`). The one other door
// that needs the same bearer is `POST /cdp`, which carries `Storage.setCookies` and
// `Storage.getCookies` for the cookie import a person starts in Settings, the three window calls the full-screen fit makes
// (`Target.getTargets`, `Browser.getWindowForTarget`, `Browser.setWindowBounds`), and the two that close the tabs a Google sign-in left
// (`Target.closeTarget`, and `Target.createTarget` for the blank tab that keeps the browser's last window open), and nothing else.
//
// The screen a person takes over (`screen.mjs`): `POST /screen` (bearer) opens and closes it and runs the six `xrandr`
// calls the fit makes, and `GET /websockify` (a WebSocket upgrade, bearer required like every door that can change the browser,
// then refused unless a handoff opened it and unless it comes from outside the container's own loopback) carries the display's VNC
// stream (until then the upgrade took no bearer, so anything that reached the port during a handoff could drive the screen).
//
// The raw debugging door, `/cdp-raw`: Chrome's own DevTools HTTP endpoints (`/json/version`, `/json/list`, `/json`, `/json/new`, `/json/close/<id>`, `/json/activate/<id>`) and its
// WebSocket endpoints (`/devtools/browser/<id>`, `/devtools/page/<id>`), proxied to the container's own loopback port, for a person's coding agents that drive the profile with a
// DevTools client. It is full control of the browser, so every path of it, the WebSocket upgrade included, needs the same bearer `/mcp` takes, and nothing else of Chrome's port is
// served. The addresses in Chrome's answers (`webSocketDebuggerUrl`, `devtoolsFrontendUrl`) are rewritten to the front's own base as the caller reached it (its `Host` header and
// `/cdp-raw`), so a caller only ever sees an address it can use.
//
// What drives the browser (a call on `/mcp`, `/json/new` or a socket on the raw door) holds it headed while it lasts (`runtime.use`, runtime.mjs). The live panel's reader only looks, says
// so with `x-vera-watch`, and holds nothing: a browser with nothing open may go back to headless under it, and it connects again.
//
// One unauthenticated path exists:
//   GET /health        200 once Chrome answers CDP, nothing else in the body
// `GET /json/version` (Chrome's own answer, minus the websocket URLs) and `GET /json/list` (the open pages: url, title, id) need the bearer like everything else
// (until then a process that merely reached the port read another person's open pages). Their callers send it: the shim from its mount's `BROWSER_TOKEN`, the
// services that hold the master secret from the bearer they derive for the profile.
//
// One child serves every client. chrome-devtools-mcp requires an explicit `pageId` on its
// page-scoped tools and several server instances already share one Chrome without crosstalk
// (src/services/browser-broker/profile-broker.mjs's header measures it), so the same holds for
// one server instance behind several HTTP clients. What the multiplexer has to do is keep
// JSON-RPC ids from colliding (each client numbers its requests from 1), answer a second
// `initialize` without re-initializing the child, and never let a client's declared
// capabilities reach the child: a `roots` capability would make the child send `roots/list`
// requests back, and this transport has no channel to carry a server-initiated request.
import { createServer } from "node:http";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createCdp } from "./cdp.mjs";

// The child's lines end at "\n" only, as the MCP SDK frames them. `node:readline` also ends one at U+2028, U+2029 and a bare "\r",
// which JSON allows inside a string, so a page title or text that held one reached this as two halves that neither parsed, and the
// call failed after the request timeout. (The same ten lines are in guard/lines.mjs; this file ships without packages/.)
function onLines(stream, onLine) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
}

const MAX_BODY = 1024 * 1024;

// The one door to the browser's own protocol, for the cookie import: a cookie export of a few thousand cookies is larger than an MCP call,
// and the only two commands it carries. Anything else is refused: the bearer opens the MCP surface already, and this is not a way around it.
const MAX_CDP_BODY = 4 * 1024 * 1024;
const CDP_METHODS = new Set(["Storage.setCookies", "Storage.getCookies", "Target.getTargets", "Browser.getWindowForTarget", "Browser.setWindowBounds", "Target.closeTarget", "Target.createTarget"]);
const CDP_CALL_MS = 20_000;

const RAW = "/cdp-raw";
const RAW_JSON_MS = 30_000;
// What of Chrome's HTTP surface the raw door carries (the rest of it, such as `/json/protocol`, is not for a caller).
const RAW_JSON_PATH = /^\/json(?:\/(?:version|list|new)|\/(?:close|activate)\/[A-Za-z0-9._-]+)?\/?$/;
// Of those, what neither opens a page nor hands out an address to drive one with.
const RAW_IDLE_PATH = /^\/json\/(?:close|activate)\//;
const RAW_SOCKET_PATH = /^\/devtools\/(?:browser|page)\/[A-Za-z0-9._-]+$/;

const sha = (s) => createHash("sha256").update(s).digest();

/** Constant-time bearer check; both sides hashed so the compare is fixed length. */
export function bearerMatches(header, token) {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  return m ? timingSafeEqual(sha(m[1]), sha(token)) : false;
}

const DEFAULT_IDLE_MS = 10 * 60_000;

/** True when a call's arguments name a snapshot uid (`uid`, `from_uid`, `to_uid`, an `elements[].uid`...). */
function namesUid(value) {
  if (Array.isArray(value)) return value.some(namesUid);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => (/uid$/i.test(k) && v !== undefined) || namesUid(v));
}

/**
 * Owns the single stdio child and turns many HTTP clients into one JSON-RPC conversation.
 *
 * The child (about 137 MiB) is stopped after `idleMs` with no call in flight and no request, and the next call starts a new one (0 keeps it for ever).
 * A new child has taken no snapshot, so it cannot know the uids a client holds from the last one (they restart from the same counter): until a
 * `take_snapshot` has been answered by it, a `tools/call` that names a uid is refused with a text that says to take one.
 *
 * @param {{ command: string, args: string[], env?: NodeJS.ProcessEnv, requestTimeoutMs?: number, idleMs?: number, log?: (line: string) => void }} opts
 */
export function createMultiplexer({ command, args, env, requestTimeoutMs = 300_000, idleMs = DEFAULT_IDLE_MS, log = () => {} }) {
  let child = null;
  let idleTimer = null;
  let snapshotTaken = false; // this child has answered a take_snapshot
  const armIdle = () => {
    clearTimeout(idleTimer);
    if (!child || !(idleMs > 0)) return;
    idleTimer = setTimeout(() => {
      if (pending.size > 0) return armIdle();
      log(`mcp child idle for ${idleMs} ms, stopping it`);
      child?.kill("SIGTERM");
    }, idleMs);
    idleTimer.unref?.();
  };
  let nextId = 1;
  // front id -> { resolve, reject, clientId, session, timer }
  const pending = new Map();
  let initialized = null; // Promise<result> of the one real initialize
  const sessions = new Map(); // session id -> Map(clientId -> frontId)

  function failAll(reason) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      pending.delete(id);
    }
  }

  function start() {
    const mine = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
    child = mine;
    snapshotTaken = false;
    onLines(mine.stdout, (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return log(`mcp child printed a non-JSON line: ${line.slice(0, 120)}`);
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      // A request from the server to the client cannot be answered over a POST-only transport:
      // say so instead of leaving the child waiting on a reply that will never come.
      if (msg.id !== undefined && msg.method) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "this transport carries no server-initiated requests" } });
      }
      // Server notifications (progress, logging) have no stream to ride on and are dropped.
    });
    mine.on("exit", (code, signal) => {
      log(`mcp child exited code=${code} signal=${signal}`);
      if (child !== mine) return; // a newer child already took its place
      clearTimeout(idleTimer);
      child = null;
      initialized = null;
      failAll("the browser MCP server exited; the next call starts a new one");
    });
    mine.stdin.on("error", () => {});
  }

  function send(msg) {
    if (!child) start();
    child.stdin.write(`${JSON.stringify(msg)}\n`);
    armIdle();
  }

  function request(msg, session) {
    return new Promise((resolve, reject) => {
      const id = `f${nextId++}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`no answer from the browser MCP server within ${requestTimeoutMs} ms`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, clientId: msg.id, session, timer });
      if (session && sessions.has(session)) sessions.get(session).set(msg.id, id);
      send({ ...msg, id });
    });
  }

  async function handleInitialize(msg) {
    if (!initialized) {
      initialized = request({ ...msg, params: { ...msg.params, capabilities: {} } }).then((reply) => {
        if (reply.error) {
          initialized = null;
          throw Object.assign(new Error(reply.error.message), { rpc: reply.error });
        }
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        return reply.result;
      });
      initialized.catch(() => {});
    }
    const result = await initialized;
    const session = randomUUID();
    sessions.set(session, new Map());
    return { session, body: { jsonrpc: "2.0", id: msg.id, result } };
  }

  /**
   * @returns {Promise<{ status: number, session?: string, body?: object }>}
   */
  async function handle(msg, session) {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "expected one JSON-RPC request or notification" } } };
    }
    const isRequest = msg.id !== undefined;
    if (!isRequest) {
      if (msg.method === "notifications/initialized") return { status: 202 }; // the child was told once, when it initialized
      if (msg.method === "notifications/cancelled" && session && sessions.has(session)) {
        const frontId = sessions.get(session).get(msg.params?.requestId);
        if (frontId !== undefined && child) send({ ...msg, params: { ...msg.params, requestId: frontId } });
      }
      return { status: 202 };
    }
    try {
      if (msg.method === "initialize") {
        const { session: s, body } = await handleInitialize(msg);
        return { status: 200, session: s, body };
      }
      if (!initialized) {
        // A client that skipped the handshake (a restarted child lost it): do it now rather than fail.
        await handleInitialize({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "browser-front", version: "1" } } });
      }
      const uidTool = msg.method === "tools/call" && !snapshotTaken && namesUid(msg.params?.arguments);
      if (uidTool) {
        return { status: 200, body: { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "The browser server was restarted (it stops when idle), so the element uids from before are gone. Call take_snapshot, then repeat this with a uid from it." }] } } };
      }
      const reply = await request(msg, session);
      if (msg.method === "tools/call" && msg.params?.name === "take_snapshot" && !reply.error && reply.result?.isError !== true) snapshotTaken = true;
      armIdle();
      if (session && sessions.has(session)) sessions.get(session).delete(msg.id);
      return { status: 200, body: { ...reply, id: msg.id } };
    } catch (err) {
      return { status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { code: err.rpc?.code ?? -32000, message: err.message } } };
    }
  }

  function close() {
    clearTimeout(idleTimer);
    failAll("closing");
    child?.kill("SIGTERM");
  }

  return { handle, close, sessionCount: () => sessions.size, endSession: (s) => sessions.delete(s) };
}

async function readBody(req, max = MAX_BODY) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Chrome's own /json answers, minus the websocket urls a caller outside the container could not use anyway. */
function scrub(value) {
  const strip = (o) => {
    const { webSocketDebuggerUrl, devtoolsFrontendUrl, devtoolsFrontendUrlCompat, ...rest } = o;
    return rest;
  };
  return Array.isArray(value) ? value.map(strip) : strip(value);
}

/**
 * Chrome's addresses of itself, made the front's: `ws://127.0.0.1:9222/devtools/page/<id>` becomes `<ws|wss>://<host>/cdp-raw/devtools/page/<id>`, and the frontend's
 * `/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/<id>` the same under the prefix. `host` is the `Host` the caller used and `secure` whether it reached the front over TLS.
 */
export function rewriteRaw(value, { host, secure }) {
  const ws = secure ? "wss" : "ws";
  if (typeof value === "string") {
    return value
      .replace(/^wss?:\/\/[^/]+(\/devtools\/)/, `${ws}://${host}${RAW}$1`)
      .replace(/^\/devtools\//, `${RAW}/devtools/`)
      .replace(/([?&])wss?=[^/&]+\/devtools\//, `$1${ws}=${host}${RAW}/devtools/`);
  }
  if (Array.isArray(value)) return value.map((v) => rewriteRaw(v, { host, secure }));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteRaw(v, { host, secure })]));
  return value;
}

/** The front's own base as the caller reached it: the `Host` it sent, and TLS when a hop in front of the front says it terminated it. */
const callerBase = (req) => ({ host: req.headers.host ?? "localhost", secure: String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https" });

/**
 * @param {{ token: string, cdpUrl: string, mcp: ReturnType<typeof createMultiplexer>, screen?: ReturnType<typeof import("./screen.mjs").createScreen>,
 *   runtime?: Pick<ReturnType<typeof import("./runtime.mjs").createRuntime>, "use" | "steady" | "switching"> }} deps - without a `runtime` the browser has one form
 */
export function createFront({ token, cdpUrl, mcp, screen = null, runtime = null }) {
  if (typeof token !== "string" || token.length < 32) throw new Error("front: the bearer token must be at least 32 characters");

  const cdp = createCdp(cdpUrl, { callMs: CDP_CALL_MS });
  const cdpGet = cdp.get;
  const cdpCall = cdp.call;
  const letGo = () => {};
  const watching = (req) => req.headers["x-vera-watch"] === "1";
  /** Holds the browser for `req`, unless it only looks. */
  const hold = (req) => (runtime && !watching(req) ? runtime.use() : Promise.resolve(letGo));

  const server = createServer(async (req, res) => {
    const reply = (code, body, headers = {}) => {
      const text = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
      res.end(text);
    };
    const url = new URL(req.url, "http://front.invalid");
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        // A browser changing form (runtime.mjs) is not a browser that died: the container must not be taken for dead while it does it.
        if (runtime?.switching()) return reply(200, { ok: true });
        try {
          await cdpGet("/json/version");
          return reply(200, { ok: true });
        } catch {
          return reply(503, { ok: false });
        }
      }
      if (req.method === "GET" && (url.pathname === "/json/version" || url.pathname === "/json/list")) {
        // The open pages' addresses and titles are the person's: the profile's bearer. The answer still carries no websocket address.
        if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
        try {
          const answer = await cdpGet(url.pathname);
          return reply(200, scrub(answer));
        } catch {
          return reply(503, { error: "browser not answering" });
        }
      }
      if (url.pathname === RAW || url.pathname.startsWith(`${RAW}/`)) {
        if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
        const inner = url.pathname.slice(RAW.length) || "/";
        if (!RAW_JSON_PATH.test(inner)) return reply(404, { error: "not a DevTools endpoint this door carries" });
        if (req.method !== "GET" && req.method !== "PUT") return reply(405, { error: "GET or PUT" }, { allow: "GET, PUT" });
        let answer;
        let release = letGo;
        try {
          if (!RAW_IDLE_PATH.test(inner)) release = await hold(req);
          answer = await fetch(`${cdpUrl}${inner}${url.search}`, { method: req.method, signal: AbortSignal.timeout(RAW_JSON_MS) });
        } catch (err) {
          return reply(err.name === "TimeoutError" ? 504 : 503, { error: "browser not answering" });
        } finally {
          release();
        }
        const text = await answer.text();
        let body = text;
        try {
          body = JSON.stringify(rewriteRaw(JSON.parse(text), callerBase(req)));
        } catch {
          /* "Target is closing", "Target activated": Chrome's plain-text answers go through as they are */
        }
        res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json", "content-length": Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (url.pathname === "/cdp") {
        if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
        if (req.method !== "POST") return reply(405, { error: "POST /cdp" }, { allow: "POST" });
        let call;
        try {
          call = JSON.parse(await readBody(req, MAX_CDP_BODY));
        } catch (err) {
          if (err.status === 413) return reply(413, { error: err.message });
          return reply(400, { error: "body is not JSON" });
        }
        if (call === null || typeof call !== "object" || !CDP_METHODS.has(call.method)) return reply(403, { error: "this door carries the cookie import's two commands, the window fit's three and the two that close a sign-in's tabs only" });
        const params = call.params ?? {};
        if (params === null || typeof params !== "object" || Array.isArray(params)) return reply(400, { error: "params is an object" });
        try {
          const ask = () => cdpCall(call.method, params);
          return reply(200, await (runtime ? runtime.steady(ask) : ask()));
        } catch (err) {
          return reply(502, { error: err.message });
        }
      }
      if (url.pathname === "/screen") {
        if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
        if (req.method !== "POST") return reply(405, { error: "POST /screen" }, { allow: "POST" });
        if (!screen) return reply(404, { error: "this browser has no screen" });
        let payload;
        try {
          payload = JSON.parse(await readBody(req));
        } catch (err) {
          if (err.status === 413) return reply(413, { error: err.message });
          return reply(400, { error: "body is not JSON" });
        }
        if (payload === null || typeof payload !== "object") return reply(400, { error: "body is an object" });
        const out = await screen.control(payload);
        // The page a handoff is for: a new tab in front, so the person lands on it. An http(s) page only; a scheme such as file: or chrome: is never opened.
        // (With a runtime the screen put it in front already, and said so in `navigated`.)
        if (out.status === 200 && payload.action === "open" && out.body.navigated === undefined && typeof payload.url === "string" && /^https?:\/\/\S+$/.test(payload.url)) {
          out.body.navigated = await cdpCall("Target.createTarget", { url: payload.url }).then((r) => !r.error, () => false);
        }
        return reply(out.status, out.body);
      }
      if (url.pathname !== "/mcp") return reply(404, { error: "not found" });
      if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
      const session = req.headers["mcp-session-id"];
      if (req.method === "DELETE") {
        if (typeof session === "string") mcp.endSession(session);
        return reply(200, {});
      }
      if (req.method !== "POST") return reply(405, { error: "POST /mcp" }, { allow: "POST, DELETE" });
      let msg;
      try {
        msg = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.status === 413) return reply(413, { error: err.message });
        return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "body is not JSON" } });
      }
      // Every request holds the browser, the handshake included: the change to headed replaces the MCP child, so it must come before anything is asked of it.
      let release = letGo;
      if (msg?.id !== undefined) {
        try {
          release = await hold(req);
        } catch (err) {
          return reply(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `the browser could not be started: ${err.message}` } });
        }
      }
      let out;
      try {
        out = await mcp.handle(msg, typeof session === "string" ? session : undefined);
      } finally {
        release();
      }
      return reply(out.status, out.body, out.session ? { "mcp-session-id": out.session } : {});
    } catch (err) {
      return reply(500, { error: err.message });
    }
  });
  // The screen is the whole browser: a person's keyboard and mouse on it open any page. So the upgrade needs the profile's bearer like every other door that can
  // change the browser; the egress sidecar's pipe is not a check (anything that reaches the published port reaches the front). The only legitimate client holds
  // the master secret and derives this bearer (`src/browsers/index.mjs`, `screenHeaders`). The same holds for the raw debugging door's sockets.
  const refuse = (socket, line) => {
    socket.on("error", () => socket.destroy());
    socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  const chrome = new URL(cdpUrl);
  server.on("upgrade", (req, socket, head) => {
    if (!bearerMatches(req.headers.authorization, token)) return refuse(socket, "401 Unauthorized");
    const url = new URL(req.url, "http://front.invalid");
    if (url.pathname.startsWith(`${RAW}/`)) {
      const inner = url.pathname.slice(RAW.length);
      if (!RAW_SOCKET_PATH.test(inner)) return refuse(socket, "404 Not Found");
      socket.on("error", () => socket.destroy());
      hold(req).then((release) => {
        if (socket.destroyed) return release();
        socket.once("close", release);
        rawSocket(req, socket, head, `${inner}${url.search}`);
      }, () => refuse(socket, "503 Service Unavailable"));
      return;
    }
    if (screen) return screen.upgrade(req, socket, head);
    return refuse(socket, "404 Not Found");
  });

  /** The WebSocket of Chrome's own port, piped both ways byte for byte once Chrome has answered the upgrade. Frames have no size cap here: a screenshot is large. */
  function rawSocket(req, socket, head, path) {
    // What is forwarded is the caller's handshake, less the bearer (Chrome has no use for it) and the Origin (Chrome refuses a socket from an origin it was not told to allow), with the Host Chrome expects.
    const headers = { ...req.headers, host: chrome.host };
    delete headers.authorization;
    delete headers.origin;
    const upstream = connect({ host: chrome.hostname, port: Number(chrome.port) });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => (socket.writable ? refuse(socket, "502 Bad Gateway") : socket.destroy()));
    upstream.once("connect", () => {
      upstream.write(`GET ${path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  }
  return server;
}
