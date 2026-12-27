// The one way into a desktop container, which has no network: a Unix socket in the directory its caller bound.
//
//   caller -> front.sock (bearer) -> a closed list of routes -> the desktop controller on the container's own loopback (HTTPS, its own token)
//
// The controller (NVIDIA NOCA's computer controller) has routes nothing outside needs: debug, diagnostics, artifacts, the older clipboard and
// input surface. So this is not a general proxy: a path that is not in ROUTES is 404, and of a request only the method, the path, the query
// and the JSON body go through. The caller's bearer is replaced by the controller's token, which never leaves the container.
//
// One path takes no bearer: GET /health answers `{"ok":true}` or `{"ok":false}` (503) and nothing else.
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";

/** What a desktop needs of the controller: each path and its method. */
export const ROUTES = new Map([
  ["/health/ready", "GET"],
  ["/accessibility/windows", "GET"],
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

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {{ token: string, controller: ReturnType<typeof controllerAt> }} deps
 */
export function createFront({ token, controller }) {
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
        const ready = await controller({ path: "/health/ready", timeoutMs: 5000 }).then(
          (answer) => (answer.resume(), answer.statusCode === 200),
          () => false,
        );
        return reply(ready ? 200 : 503, { ok: ready });
      }
      if (!bearerMatches(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
      const method = ROUTES.get(url.pathname);
      if (!method) return reply(404, { error: "not found" });
      if (req.method !== method) return reply(405, { error: `${method} ${url.pathname}` }, { allow: method });
      let body;
      if (method === "POST") {
        body = await readBody(req);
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
