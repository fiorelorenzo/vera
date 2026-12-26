// The HTTP server of Vera Code's service (docs/develop/servers/code.md). It binds the loopback and nothing else: what reaches it from
// outside comes through the installation's own proxy, which passes on the webhook's one path alone.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { MAX_BODY_BYTES, WEBHOOK_PATHS } from "./linear-intake.mjs";

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** `status` answers `GET /status` (`service.mjs`): names of credentials and runners, never a value. */
const digest = (text) => createHash("sha256").update(text).digest();
/** Whether the request carries the head's key. With none configured, nothing does. */
const fromHead = (req, key) => Boolean(key) && timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${key}`));

/** The JSON body of a request up to `limit` characters, or null. */
async function readBody(req, limit = 4096) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > limit) return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The bytes of a request up to `limit`, or null. */
async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `runs` answers what the head's routes ask under a run token (`POST /run-token`, `POST /run-token/limit`, `POST /run-lease`): the token is the credential,
 * so what is told about it is told to its holder alone. `mcp` is the chat's read-only tool (`mcp.mjs`). `webhook` is the trackers' (`linear-intake.mjs`), whose signature is its credential.
 */
export function serveCode({ port, status, runs, runners, head, setup, webhook, key, mcp, erase, onListening = () => {} }) {
  const server = createServer(async (req, res) => {
    // A person being erased, by the signed erasure identity alone (`../../erasure/route.mjs`).
    if (erase && (await erase(req, res))) return;
    if (WEBHOOK_PATHS.includes(req.url) && webhook) {
      if (req.method !== "POST") return send(res, 405, { error: "only POST" });
      const raw = await readRaw(req, MAX_BODY_BYTES).catch(() => null);
      if (!raw) return send(res, 413, { error: "too large" });
      try {
        const [code, answer] = webhook.receive(req.headers, raw);
        if (code === 401 && answer.error === "not signed by the tracker") setup?.refused();
        send(res, code, answer);
      } catch (error) {
        // Not written down: the tracker sends it again.
        return send(res, 500, { error: error.message });
      }
      // Answered: now do it, without waiting for the next tick.
      return void webhook.process().catch(() => {});
    }
    if (req.url === "/mcp" && mcp) return mcp(req, res);
    if (req.method === "GET" && req.url === "/health") return send(res, 200, { status: "ok" });
    if (req.method === "GET" && req.url === "/status") return send(res, 200, status());
    if (req.method === "POST" && (req.url === "/run-token" || req.url === "/run-token/limit")) {
      const body = await readBody(req).catch(() => null);
      if (typeof body?.token !== "string") return send(res, 400, { error: "a token is required" });
      if (req.url === "/run-token") {
        const run = runs.of(body.token, typeof body.model === "string" ? body.model : undefined);
        if (run?.spent) return send(res, 429, { error: "the run has made all the model calls it may" });
        return run ? send(res, 200, run) : send(res, 401, { error: "not the token of a run" });
      }
      if (!Number.isFinite(body.resetAt) || typeof body.model !== "string") return send(res, 400, { error: "a model and resetAt, a time in milliseconds, are required" });
      const parked = runs.limit(body.token, body.model, body.resetAt);
      return parked === null ? send(res, 401, { error: "not the token of a run" }) : send(res, 200, { parked });
    }
    // What `vera-lease` asks inside a run, carried by the head: the run's token is the credential here too.
    if (req.method === "POST" && req.url === "/run-lease") {
      const body = await readBody(req).catch(() => null);
      if (typeof body?.token !== "string" || typeof body.path !== "string") return send(res, 400, { error: "a token and a path are required" });
      try {
        return send(res, ...(await runs.lease(body)));
      } catch (error) {
        return send(res, 502, { error: error.message });
      }
    }
    if (req.method === "POST" && req.url.startsWith("/head/setup/") && setup) {
      if (!fromHead(req, key?.())) return send(res, 401, { error: "not the head" });
      const body = await readBody(req).catch(() => null);
      if (!body) return send(res, 400, { error: "a JSON body is required" });
      try {
        return send(res, ...(await setup.handle(req.url.slice("/head/setup/".length), body)));
      } catch (error) {
        return send(res, 500, { error: error.message });
      }
    }
    if (req.method === "POST" && req.url.startsWith("/head/") && head) {
      if (!fromHead(req, key?.())) return send(res, 401, { error: "not the head" });
      const body = await readBody(req).catch(() => null);
      if (!body) return send(res, 400, { error: "a JSON body is required" });
      try {
        return send(res, ...(await head.handle(req.url.slice("/head/".length), body)));
      } catch (error) {
        return send(res, 500, { error: error.message });
      }
    }
    if (req.method === "POST" && req.url.startsWith("/runner/")) {
      if (!fromHead(req, key?.())) return send(res, 401, { error: "not the head" });
      const body = await readBody(req, 256 * 1024).catch(() => null);
      if (!body) return send(res, 400, { error: "a JSON body is required" });
      // A request for work waits: a caller that leaves is given no card.
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      try {
        const [code, answer] = await runners.handle(req.url.slice("/runner/".length), body, gone.signal);
        return send(res, code, answer);
      } catch (error) {
        return send(res, 500, { error: error.message });
      }
    }
    return send(res, 404, { error: "not found" });
  });
  server.listen(port, "127.0.0.1", () => onListening(server.address()));
  return server;
}
