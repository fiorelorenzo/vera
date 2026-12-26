// A minimal STATELESS streamable-HTTP MCP server (JSON replies instead of SSE, bearer auth, loopback only), factored so the skills tools can be
// tested without a socket. It issues no `mcp-session-id`, holds nothing between requests and answers a standing GET stream with 405, so a process that was stopped and started again
// (the request-only services are, `src/install/lazy-services.mjs`) answers the next call of a client that never reconnected: the head's MCP client does not start a new session on a 404. Nothing here knows what a skill is. `GET /status`, when a `status`
// function is given, answers its result to the same bearer token: it is what `doctor` reads. An `http` handler, when given,
// serves the paths under `/v1/` (the team skills' API, `team-http.mjs`) behind that same bearer, or behind a key of its own for a path
// `keys` names, which then opens nothing else.
//
// A call is given a `signal` that ends it: its connection closed before the answer, or, where `callerOf` says who is asking, that caller
// sent `notifications/cancelled` for it, which is how a chat that is stopped says so to a server that keeps no session.
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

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
 * @param {{serverName: string, tools: object[], callerOf?: (headers: Record<string, unknown>) => string | null, call: (name: string, args: object, ctx: {conversationId: string|null, headers: Record<string, unknown>, signal?: AbortSignal}) => Promise<{isError?: boolean, text: string, image?: {data: string, mimeType: string}, surface?: {title?: string, messages: object[]}, structured?: object}>}} handlers
 */
export function createRpcHandler({ serverName, tools, call, callerOf = null }) {
  /** The calls going now that their caller may cancel: by who asks, their session where the client names one, and the request's id. */
  const going = new Map();
  const keyOf = (headers, id) => {
    const caller = callerOf?.(headers);
    return caller && (typeof id === "string" || typeof id === "number") ? JSON.stringify([caller, headers["mcp-session-id"] ?? null, id]) : null;
  };
  const handle = async (msg, headers = {}, signal) => {
    const { id, method, params } = msg ?? {};
    if (method === "initialize") {
      return { body: rpcResult(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1.0.0" } }) };
    }
    if (method === "notifications/initialized") return { notification: true };
    if (method === "notifications/cancelled") {
      going.get(keyOf(headers, params?.requestId))?.abort();
      return { notification: true };
    }
    if (method === "tools/list") return { body: rpcResult(id, { tools }) };
    if (method === "tools/call") {
      // LibreChat tells an MCP server which conversation a call belongs to; anything that is not
      // shaped like its id is treated as absent rather than recorded as a target.
      const claimed = String(params?._meta?.["librechat/conversationId"] ?? "").trim();
      const conversationId = UUID.test(claimed) ? claimed : null;
      // Two calls under one key (two connections of one person counting from the same number): the first keeps its place and can still be
      // stopped; the other ends with its own connection.
      const asked = keyOf(headers, id);
      const key = asked && !going.has(asked) ? asked : null;
      const cancel = key ? new AbortController() : null;
      if (cancel) going.set(key, cancel);
      const signals = [signal, cancel?.signal].filter(Boolean);
      let result;
      try {
        result = await call(params?.name, params?.arguments ?? {}, { conversationId, headers, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) });
      } finally {
        if (key) going.delete(key);
      }
      const { isError, text, image, surface, structured } = result;
      // `image` ({ data: base64, mimeType }) is an MCP image content item after the text, for a tool that shows the model a picture.
      return { body: rpcResult(id, { content: [{ type: "text", text }, ...(image ? [{ type: "image", data: image.data, mimeType: image.mimeType }] : [])], isError: Boolean(isError), ...(surface ? { _meta: { "org.a2ui/ui": surface } } : {}), ...(structured ? { structuredContent: structured } : {}) }) };
    }
    if (method === "ping") return { body: rpcResult(id, {}) };
    return { body: rpcError(id, -32601, `unknown method: ${method}`) };
  };
  return handle;
}

export function serveMcp({ host = "127.0.0.1", port, path = "/mcp", token, keys = {}, serverName, tools, call, callerOf, status, http, onListening }) {
  const rpc = createRpcHandler({ serverName, tools, call, callerOf });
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
    const expected = isApi && Object.hasOwn(keys, req.url) ? keys[req.url]() : token;
    if (!presented || !expected || !safeEqual(presented, expected)) return json(res, 401, rpcError(null, -32000, "unauthorized"));
    if (isStatus) return json(res, 200, await status());
    if (isApi) {
      if (!(await http(req, res))) json(res, 404, { error: "not found" });
      return;
    }
    if (req.method !== "POST") return json(res, 405, rpcError(null, -32000, "method not allowed"));

    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, rpcError(null, -32700, "parse error"));
    }
    let outcome;
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    try {
      outcome = await rpc(msg, req.headers, gone.signal);
    } catch (err) {
      return json(res, 500, rpcError(msg?.id ?? null, -32000, String(err?.message ?? err)));
    }
    if (outcome.notification) {
      res.writeHead(202).end();
      return;
    }
    json(res, 200, outcome.body);
  });
  server.listen(port, host, () => onListening?.(server.address()));
  return server;
}
