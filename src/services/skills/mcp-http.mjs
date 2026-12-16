// A minimal streamable-HTTP MCP server, the same wire shape `dispatch-mcp/server.mjs` and
// `websearch-mcp/server.mjs` speak (an `initialize` that hands back an `mcp-session-id`, JSON
// replies instead of SSE, bearer auth, loopback only), factored so the skills tools can be
// tested without a socket. Nothing here knows what a skill is. `GET /status`, when a `status`
// function is given, answers its result to the same bearer token: it is what `doctor` reads. An `http` handler, when given,
// serves the paths under `/v1/` (the team skills' API, `team-http.mjs`) behind that same bearer.
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

const PROTOCOL_VERSION = "2025-06-18";
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {{serverName: string, tools: object[], call: (name: string, args: object, ctx: {conversationId: string|null, headers: Record<string, unknown>}) => Promise<{isError?: boolean, text: string, image?: {data: string, mimeType: string}}>}} handlers
 */
export function createRpcHandler({ serverName, tools, call }) {
  const sessions = new Set();
  const handle = async (msg, headers = {}) => {
    const { id, method, params } = msg ?? {};
    if (method === "initialize") {
      const sessionId = randomUUID();
      sessions.add(sessionId);
      return { body: rpcResult(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1.0.0" } }), sessionId };
    }
    if (method === "notifications/initialized") return { notification: true };
    if (method === "tools/list") return { body: rpcResult(id, { tools }) };
    if (method === "tools/call") {
      // LibreChat tells an MCP server which conversation a call belongs to; anything that is not
      // shaped like its id is treated as absent rather than recorded as a target.
      const claimed = String(params?._meta?.["librechat/conversationId"] ?? "").trim();
      const conversationId = UUID.test(claimed) ? claimed : null;
      const { isError, text, image } = await call(params?.name, params?.arguments ?? {}, { conversationId, headers });
      // `image` ({ data: base64, mimeType }) is an MCP image content item after the text, for a tool that shows the model a picture.
      return { body: rpcResult(id, { content: [{ type: "text", text }, ...(image ? [{ type: "image", data: image.data, mimeType: image.mimeType }] : [])], isError: Boolean(isError) }) };
    }
    if (method === "ping") return { body: rpcResult(id, {}) };
    return { body: rpcError(id, -32601, `unknown method: ${method}`) };
  };
  handle.hasSession = (sessionId) => sessions.has(sessionId);
  handle.dropSession = (sessionId) => sessions.delete(sessionId);
  return handle;
}

export function serveMcp({ host = "127.0.0.1", port, path = "/mcp", token, serverName, tools, call, status, http, onListening }) {
  const rpc = createRpcHandler({ serverName, tools, call });
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > 1_000_000) {
          reject(new Error("request too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  const json = (res, code, body, headers = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const isStatus = Boolean(status) && req.method === "GET" && req.url === "/status";
    const isApi = Boolean(http) && String(req.url).startsWith("/v1/");
    if (req.url !== path && !isStatus && !isApi) return json(res, 404, { error: "not found" });
    const auth = req.headers.authorization || "";
    const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!presented || !safeEqual(presented, token)) return json(res, 401, rpcError(null, -32000, "unauthorized"));
    if (isStatus) return json(res, 200, await status());
    if (isApi) {
      if (!(await http(req, res))) json(res, 404, { error: "not found" });
      return;
    }
    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (sid) rpc.dropSession(sid);
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") return json(res, 405, rpcError(null, -32000, "method not allowed"));

    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, rpcError(null, -32700, "parse error"));
    }
    const sessionId = req.headers["mcp-session-id"];
    if (msg?.method !== "initialize") {
      if (!sessionId) return json(res, 400, rpcError(msg?.id ?? null, -32600, "Missing session ID"));
      // A session the server no longer holds (expired, or the server restarted): 404 is what makes an MCP client start a new one.
      if (!rpc.hasSession(sessionId)) return json(res, 404, rpcError(msg?.id ?? null, -32001, "Session not found"));
    }
    let outcome;
    try {
      outcome = await rpc(msg, req.headers);
    } catch (err) {
      return json(res, 500, rpcError(msg?.id ?? null, -32000, String(err?.message ?? err)));
    }
    if (outcome.notification) {
      res.writeHead(202).end();
      return;
    }
    json(res, 200, outcome.body, outcome.sessionId ? { "mcp-session-id": outcome.sessionId } : {});
  });
  server.listen(port, host, () => onListening?.(server.address()));
  return server;
}
