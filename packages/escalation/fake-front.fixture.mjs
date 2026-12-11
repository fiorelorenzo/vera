// A browser container's front, as far as the escalation service meets it (`deploy/browser-container/front.mjs`, `harness-container/index.mjs`): `/health` for "is the browser up", and, with the
// profile's own bearer, `POST /screen` to open, close and ask about the screen of a handoff and `GET /websockify` for its stream (a fake that answers the upgrade and echoes). Not a test: the
// helper the tests of the handoff share, so that the real container adapter is what they drive, over a real socket, and nothing of a box stands in for it.
import { createServer } from "node:http";
import { BROWSER_MASTER } from "../dispatch-mcp/multi-user.fixture.mjs";
import { deriveToken } from "../harness-container/token.mjs";

/**
 * @param {{ profile?: string, tenantId?: string }} [who] the profile the front is of: its bearer is the one derived for it.
 * @returns {Promise<{ port: number, bearer: string, calls: object[], isOpen: () => boolean, clients: () => number, close: () => Promise<void> }>}
 */
export async function startFakeFront({ profile = "personal", tenantId = "homebase" } = {}) {
  const bearer = `Bearer ${deriveToken(BROWSER_MASTER, { tenantId, profile })}`;
  const calls = [];
  const sockets = new Set();
  let open = false;
  const cut = () => {
    for (const socket of sockets) socket.destroy();
  };
  const server = createServer((req, res) => {
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "GET" && req.url === "/health") return json(200, { ok: true });
    if (req.method === "POST" && req.url === "/screen") {
      if (req.headers.authorization !== bearer) return json(401, { error: "unauthorized" });
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body || "{}");
        calls.push(payload);
        if (payload.action === "open") open = true;
        if (payload.action === "close") {
          open = false;
          cut();
        }
        json(200, { ok: true, open, clients: sockets.size });
      });
      return;
    }
    json(404, { error: "not found" });
  });
  server.on("upgrade", (req, socket) => {
    if (req.headers.authorization !== bearer || !open) return socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\nSec-WebSocket-Protocol: binary\r\n\r\n");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    bearer: bearer.slice("Bearer ".length),
    calls,
    isOpen: () => open,
    clients: () => sockets.size,
    close: () => new Promise((resolve) => (cut(), server.closeAllConnections?.(), server.close(resolve))),
  };
}
