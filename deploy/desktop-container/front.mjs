// The one way into a desktop container, which has no network and writes nothing outside itself: its caller listens on a Unix socket in a directory
// bound read-only, this process connects to it and serves HTTP over the connections it opened (`dial`), one request to a connection.
//
//   caller <- front.sock (bearer) -> its document in and out, and a closed list of routes to the desktop controller on the container's own
//   loopback (HTTPS, its own token)
//
// The controller (NVIDIA NOCA's computer controller) has routes nothing outside needs: debug, diagnostics, artifacts, the older clipboard and
// input surface. So this is not a general proxy: a path that is not in ROUTES is 404, and of a request only the method, the path, the query
// and the JSON body go through. The caller's bearer is replaced by the controller's token, which never leaves the container.
//
// The document: `PUT /document?name=<name>` with its bytes, or `PUT /document?app=<kind>` for an empty one, is taken once and starts the desktop;
// `GET /document?name=<name>` gives a file of the document directory back, and `GET /documents` says which are there (name, size, time) and whether the document was closed.
//
// One path takes no bearer: GET /health answers `{"ok":true}`, or 503 with `{"ok":false}` and, while no document has arrived, `"waiting":true`.
import { createServer } from "node:http";
import { connect } from "node:net";
import { request as httpsRequest } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";
import { KINDS, MAX_DOCUMENT_BYTES, documentName } from "./document.mjs";

/** What a desktop needs of the controller: each path and its method. */
export const ROUTES = new Map([
  ["/health/ready", "GET"],
  ["/accessibility/windows", "GET"],
  // Every root, dialogs included: the list of windows is of kind `window` alone, and leaves out a CSV's import settings or Find and Replace.
  ["/accessibility/roots", "GET"],
  ["/screenshot/", "GET"],
  ["/accessibility/snapshot", "POST"],
  ["/accessibility/search", "POST"],
  ["/actions", "POST"],
  ["/accessibility/action", "POST"],
  ["/mouse/click", "POST"],
  ["/mouse/moveTo", "POST"],
  ["/mouse/drag", "POST"],
  ["/mouse/scroll", "POST"],
  ["/keyboard/type", "POST"],
  ["/keyboard/keyPress", "POST"],
  ["/keyboard/hotkey", "POST"],
  ["/keyboard/keyDownUp", "POST"],
]);

const MAX_BODY = 1024 * 1024;
// Above the controller's own longest deadline for an action or a snapshot, so that its answer and not this one is what a caller reads.
const CALL_MS = 120_000;

const sha = (s) => createHash("sha256").update(s).digest();

/** Constant-time bearer check; both sides hashed so the compare is fixed length. (The browser container's, which ships from another build context.) */
export function bearerMatches(header, token) {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  return m ? timingSafeEqual(sha(m[1]), sha(token)) : false;
}

/**
 * The controller as the front and the entry point call it: resolves with its response (a stream). `request` is `node:https`'s, a test's `node:http`'s.
 *
 * @param {{ port: number, token: string, ca?: Buffer | string, request?: typeof httpsRequest }} options
 */
export function controllerAt({ port, token, ca, request = httpsRequest }) {
  return ({ method = "GET", path, body, type, timeoutMs = CALL_MS }) =>
    new Promise((resolve, reject) => {
      const headers = { authorization: `Bearer ${token}` };
      if (body !== undefined) Object.assign(headers, { "content-type": type ?? "application/json", "content-length": Buffer.byteLength(body) });
      const req = request({ host: "127.0.0.1", port, servername: "localhost", ca, method, path, headers, signal: AbortSignal.timeout(timeoutMs) }, resolve);
      req.on("error", reject);
      req.end(body);
    });
}

async function readBody(req, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Keeps `waiting` connections open to the caller's socket and serves `server` over each. A connection is replaced as soon as a request arrives
 * on it; one that closed unused (the caller is not there yet, or has enough) is replaced after `retryMs`. Returns what stops it.
 */
export function dial(server, path, { waiting = 2, retryMs = 100 } = {}) {
  /** Each open connection -> whether a request came on it. */
  const sockets = new Map();
  let stopped = false;
  let retry = null;
  const fill = () => {
    let unused = [...sockets.values()].filter((used) => !used).length;
    for (; !stopped && unused < waiting; unused++) {
      const socket = connect(path);
      sockets.set(socket, false);
      socket.on("error", () => {});
      socket.once("connect", () => server.emit("connection", socket));
      socket.once("close", () => {
        const used = sockets.get(socket);
        sockets.delete(socket);
        if (used) fill();
        else if (!stopped) retry ??= setTimeout(() => ((retry = null), fill()), retryMs);
      });
    }
  };
  server.on("request", (req) => {
    if (sockets.get(req.socket) !== false) return;
    sockets.set(req.socket, true);
    fill();
  });
  fill();
  return () => {
    stopped = true;
    clearTimeout(retry);
    for (const socket of sockets.keys()) socket.destroy();
  };
}

/**
 * @param {{
 *   token: string, controller: ReturnType<typeof controllerAt>,
 *   desktop: { state: () => "waiting" | "starting" | "ready" | "ended", open: (document: { name: string, bytes: Buffer } | { app: string }) => void, read: (name: string) => Buffer | null, list: () => object[] },
 * }} deps `open` is called once, with the document that arrived or the kind of an empty one
 */
export function createFront({ token, controller, desktop }) {
  if (typeof token !== "string" || token.length < 32) throw new Error("front: the bearer token must be at least 32 characters");

  return createServer(async (req, res) => {
    const reply = (code, body, headers = {}) => {
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
      res.end(text);
    };
    try {
      // `//` and the like are no URL at all: not found, like any other path that is not listed.
      const url = URL.parse(req.url, "http://front.invalid") ?? { pathname: "" };
      if (req.method === "GET" && url.pathname === "/health") {
        const state = desktop.state();
        const ready =
          state === "ready" &&
          (await controller({ path: "/health/ready", timeoutMs: 5000 }).then(
            (answer) => (answer.resume(), answer.statusCode === 200),
            () => false,
          ));
        return reply(ready ? 200 : 503, { ok: ready, ...(state === "waiting" ? { waiting: true } : {}) });
      }
      if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
      if (url.pathname === "/documents") {
        if (req.method !== "GET") return reply(405, { error: "GET /documents" }, { allow: "GET" });
        return reply(200, { files: desktop.list(), ended: desktop.state() === "ended" });
      }
      if (url.pathname === "/document") {
        const name = url.searchParams.get("name");
        if (req.method === "GET") {
          const bytes = desktop.read(name);
          if (!bytes) return reply(404, { error: "not found" });
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
          return res.end(bytes);
        }
        if (req.method !== "PUT") return reply(405, { error: "GET or PUT /document" }, { allow: "GET, PUT" });
        const app = url.searchParams.get("app");
        if (name === null ? !KINDS.includes(app) : app !== null || !documentName(name)) return reply(400, { error: "name a document, or the kind of an empty one" });
        const bytes = await readBody(req, MAX_DOCUMENT_BYTES);
        if (bytes === null) return reply(413, { error: "document too large" });
        // Looked at after the body: of two that arrive together one is taken.
        if (desktop.state() !== "waiting") return reply(409, { error: "this desktop has its document" });
        desktop.open(name === null ? { app } : { name, bytes });
        return reply(200, { ok: true });
      }
      const method = ROUTES.get(url.pathname);
      if (!method) return reply(404, { error: "not found" });
      if (req.method !== method) return reply(405, { error: `${method} ${url.pathname}` }, { allow: method });
      let body;
      if (method === "POST") {
        body = await readBody(req, MAX_BODY);
        if (body === null) return reply(413, { error: "request body too large" });
      }
      let answer;
      try {
        answer = await controller({ method, path: `${url.pathname}${url.search}`, body, type: req.headers["content-type"] });
      } catch (err) {
        return reply(err.name === "AbortError" ? 504 : 502, { error: "the desktop controller did not answer" });
      }
      const headers = { "content-type": answer.headers["content-type"] ?? "application/json" };
      if (answer.headers["content-length"]) headers["content-length"] = answer.headers["content-length"];
      res.writeHead(answer.statusCode, headers);
      // An answer cut half way must not look complete to the caller.
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    } catch {
      if (res.headersSent) return res.destroy();
      reply(500, { error: "the front failed" });
    }
  });
}
