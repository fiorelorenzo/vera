// The HTTP server of Vera Code's service (docs/servers/code.md). It binds the loopback and nothing else: what reaches it from
// outside comes through the installation's own proxy.
import { createServer } from "node:http";

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** `status` answers `GET /status` (`service.mjs`): names of credentials and runners, never a value. */
export function serveCode({ port, status, onListening = () => {} }) {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") return send(res, 200, { status: "ok" });
    if (req.method === "GET" && req.url === "/status") return send(res, 200, status());
    return send(res, 404, { error: "not found" });
  });
  server.listen(port, "127.0.0.1", () => onListening(server.address()));
  return server;
}
