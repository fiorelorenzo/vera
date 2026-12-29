// A minimal STATELESS streamable-HTTP MCP server (JSON replies instead of SSE, bearer auth, loopback only), factored so the skills tools can be
// tested without a socket. It issues no `mcp-session-id`, holds nothing between requests and answers a standing GET stream with 405, so a process that was stopped and started again
// (the request-only services are, `src/install/lazy-services.mjs`) answers the next call of a client that never reconnected: the head's MCP client does not start a new session on a 404. Nothing here knows what a skill is. `GET /status`, when a `status`
// function is given, answers its result to the same bearer token: it is what `doctor` reads. An `http` handler, when given,
// serves the paths under `/v1/` (the team skills' API, `team-http.mjs`) behind that same bearer, or behind a key of its own for a path
// `keys` names, which then opens nothing else. A `signed` handler answers the few requests
// another service makes with no bearer but an identity the head signed, which the handler checks itself.
//
// A tool that runs long may say how far it is: a call that carries a progress token is then answered as an event stream (the progress
// notifications, then the result), and one that never reports is answered as plain JSON as always. With `caller`, a call is aborted when
// the client says it gave it up (`notifications/cancelled`) or closes the connection; a tool watches `ctx.signal`.
//
// A service that keeps what a chat says passes `temporaryReads`, the tools a temporary chat may still call: any other call the head marked as a temporary chat's is
// refused before it runs (`../../shared/temporary-chat.mjs`), a tool added later included. A call without that list is told of the mark as `ctx.temporary`.
//
// `mounts` serves more MCP servers beside the first, each on a path of its own behind the same bearer: `{ "<path>": { serverName, tools, call } }`.
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { OUTSIDE_TOOL_REFUSAL, PROBE, isOutsideIdentity } from "../../secrets/identity.mjs";
import { TEMPORARY_REFUSAL, takeTemporary } from "../../shared/temporary-chat.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const event = (message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {{serverName: string, tools: object[], probes?: string[], call: (name: string, args: object, ctx: {conversationId: string|null, temporary: boolean, headers: Record<string, unknown>, progress?: (message: string) => void, signal?: AbortSignal}) => Promise<{isError?: boolean, text: string, image?: {data: string, mimeType: string}, surface?: {title?: string, messages: object[]}, structured?: object}>}} handlers
 *   `probes`: the tools `doctor`'s check calls, on which the operator's key is taken too (`PROBE`)
 */
export function createRpcHandler({ serverName, tools, call, probes = [], temporaryReads }) {
  const handle = async (msg, headers = {}, { progress, signal } = {}) => {
    const { id, method, params } = msg ?? {};
    if (method === "initialize") {
      return { body: rpcResult(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1.0.0" } }) };
    }
    if (method === "notifications/initialized") return { notification: true };
    if (method === "tools/list") return { body: rpcResult(id, { tools }) };
    if (method === "tools/call") {
      // No MCP door is open to somebody outside (their doors are HTTP routes), whether or not a tool reads who asks.
      if (isOutsideIdentity(headers)) return { body: rpcResult(id, { content: [{ type: "text", text: OUTSIDE_TOOL_REFUSAL }], isError: true }) };
      const temporary = takeTemporary(params);
      if (temporary && temporaryReads && !temporaryReads.includes(params?.name)) {
        return { body: rpcResult(id, { content: [{ type: "text", text: TEMPORARY_REFUSAL }], isError: true }) };
      }
      // LibreChat tells an MCP server which conversation a call belongs to; anything that is not
      // shaped like its id is treated as absent rather than recorded as a target.
      const claimed = String(params?._meta?.["librechat/conversationId"] ?? "").trim();
      const conversationId = UUID.test(claimed) ? claimed : null;
      const { isError, text, image, surface, structured } = await call(params?.name, params?.arguments ?? {}, { conversationId, temporary, headers: probes.includes(params?.name) ? { ...headers, [PROBE]: true } : headers, progress, signal });
      // `image` ({ data: base64, mimeType }) is an MCP image content item after the text, for a tool that shows the model a picture.
      return { body: rpcResult(id, { content: [{ type: "text", text }, ...(image ? [{ type: "image", data: image.data, mimeType: image.mimeType }] : [])], isError: Boolean(isError), ...(surface ? { _meta: { "org.a2ui/ui": surface } } : {}), ...(structured ? { structuredContent: structured } : {}) }) };
    }
    if (method === "ping") return { body: rpcResult(id, {}) };
    return { body: rpcError(id, -32601, `unknown method: ${method}`) };
  };
  return handle;
}

/** `erase` is the service's erasure route (`../../erasure/route.mjs`), which is judged by the signed identity alone, so it comes before the bearer. */
export function serveMcp({ host = "127.0.0.1", port, path = "/mcp", token, keys = {}, serverName, tools, call, probes, temporaryReads, status, http, erase, signed, caller, onListening, mounts = {} }) {
  const rpcs = new Map([
    [path, createRpcHandler({ serverName, tools, call, probes, temporaryReads })],
    ...Object.entries(mounts).map(([at, mounted]) => [at, createRpcHandler(mounted)]),
  ]);
  /** `<whose>\0<session, where the client names one>\0<request id>` -> what stops it. A request id is one client's, and each person has a client of their own. */
  const running = new Map();
  const runKey = (headers, id) => {
    const whose = caller?.(headers);
    return whose && (typeof id === "string" || typeof id === "number") ? `${whose}\0${headers["mcp-session-id"] ?? ""}\0${id}` : null;
  };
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
    if (erase && (await erase(req, res))) return;
    if (signed && (await signed(req, res))) return;
    const isStatus = Boolean(status) && req.method === "GET" && req.url === "/status";
    const isApi = Boolean(http) && String(req.url).startsWith("/v1/");
    const rpc = rpcs.get(req.url);
    if (!rpc && !isStatus && !isApi) return json(res, 404, { error: "not found" });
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
    if (msg?.method === "notifications/cancelled") {
      const key = runKey(req.headers, msg.params?.requestId);
      if (key) running.get(key)?.abort();
      res.writeHead(202).end();
      return;
    }

    let key = null;
    let stop;
    let progress;
    if (msg?.method === "tools/call") {
      stop = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) stop.abort();
      });
      key = runKey(req.headers, msg.id);
      // Two calls under one id (a second connection of the same person): the first keeps its place, and can still be stopped.
      if (running.has(key)) key = null;
      if (key) running.set(key, stop);
      const progressToken = msg.params?._meta?.progressToken;
      if (progressToken !== undefined) {
        let sent = 0;
        progress = (message) => {
          if (res.writableEnded || res.destroyed) return;
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          res.write(event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: (sent += 1), message } }));
        };
      }
    }
    const answer = (code, body) => (res.headersSent ? res.end(event(body)) : json(res, code, body));
    let outcome;
    try {
      outcome = await rpc(msg, req.headers, { progress, signal: stop?.signal });
    } catch (err) {
      return answer(500, rpcError(msg?.id ?? null, -32000, String(err?.message ?? err)));
    } finally {
      if (key) running.delete(key);
    }
    if (outcome.notification) {
      res.writeHead(202).end();
      return;
    }
    answer(200, outcome.body);
  });
  server.listen(port, host, () => onListening?.(server.address()));
  return server;
}
