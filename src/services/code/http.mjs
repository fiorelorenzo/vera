// The HTTP server of Vera Code's service (docs/servers/code.md). It binds the loopback and nothing else: what reaches it from
// outside comes through the installation's own proxy.
import { createServer } from "node:http";

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** `status` answers `GET /status` (`service.mjs`): names of credentials and runners, never a value. */
/** The small JSON body of a request, or null. */
async function readBody(req) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 4096) return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * `runs` answers what the head's model route asks of a run token (`POST /run-token`, `POST /run-token/limit`): the token is the credential,
 * so what is told about it is told to its holder alone.
 */
export function serveCode({ port, status, runs, onListening = () => {} }) {
  const server = createServer(async (req, res) => {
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
    return send(res, 404, { error: "not found" });
  });
  server.listen(port, "127.0.0.1", () => onListening(server.address()));
  return server;
}
