// The escalation service's MCP surface for browser handoffs, and the head's two JSON routes for them.
//
//   POST /mcp                  the `escalation` server a voice mounts: `request_handoff`, `end_handoff`, `list_browser_profiles`.
//   POST /handoff/<profile>    one browser mount's `--handoff-tools` (`guard/handoff-tools.mjs`) and a connected machine's relay: `request_handoff` and
//                              `end_handoff` for the one profile the URL names. The relay adds `x-vera-machine` (read here and nowhere else), which it sets only
//                              after the machine's own key was checked.
//   POST /head/handoff/request the panel's "take control", for the person who tapped it (`server.mjs` routes it through the head's key and signed identity).
//   POST /head/handoff/machine the relay's machine handoff, as the machine's person.
//
// The door is the head's key (`Authorization: Bearer <BROWSER_GATE_KEY>`, the one every head route of this service takes) and the signed identity of the
// person (`x-vera-identity`, audience `escalation`) holding `browser.use`; what each tool then does is `handoff-tools.mjs`, the same code the dispatch service
// still answers these tools with on its own addresses. Streamable HTTP, single JSON replies, a session per `initialize` (a session this service no longer holds is a
// 404, which is what makes a client initialize again).
import { randomUUID } from "node:crypto";
import { BROWSER_GATE_KEY_HEADER, browserGateKeyMatches, readBrowserGateKey } from "../../secrets/browser-gate-key.mjs";
import { PROBE } from "../../secrets/identity.mjs";
import { BROWSER_USE, HANDOFF_TOOLS, handoffScopeTools, machineRequester } from "./handoff-tools.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const MCP_PATH = "/mcp";
const SCOPED = /^\/handoff\/([a-z0-9][a-z0-9-]{0,31})$/;
/** The shape of a conversation id the head sends: anything else is treated as absent, never recorded as a target nothing will match. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Sessions are kept in memory: a bound keeps a client that never closes one from growing this process. */
const MAX_SESSIONS = 1000;

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./handoff-tools.mjs").createHandoffTools>} deps.tools
 * @param {(headers: object, capability?: string) => { ok: boolean, status?: number, caller?: object }} deps.authorize `createAuthorizer`, audience `escalation`
 * @param {() => string} deps.keyFile the head key's file
 * @param {(line: string) => void} deps.log
 */
export function createHandoffMcp({ tools, authorize, keyFile, log }) {
  const sessions = new Map();

  const toolsFor = (scopedProfile) => (scopedProfile ? handoffScopeTools(scopedProfile) : HANDOFF_TOOLS);

  async function handleMessage(msg, scopedProfile, caller, machine) {
    const { id, method, params } = msg;
    if (method === "initialize") {
      const sessionId = randomUUID();
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      sessions.set(sessionId, Date.now());
      return { body: rpcResult(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "escalation", version: "1.0.0" } }), sessionId };
    }
    if (method === "notifications/initialized") return { notification: true };
    if (method === "tools/list") return { body: rpcResult(id, { tools: toolsFor(scopedProfile) }) };
    if (method === "tools/call") {
      const { name, arguments: args } = params ?? {};
      const claimed = String(params?._meta?.["librechat/conversationId"] ?? "").trim();
      const conversationId = CONVERSATION_ID.test(claimed) ? claimed : null;
      const { isError, text } = scopedProfile
        ? await tools.callScoped(scopedProfile, name, args ?? {}, conversationId, caller, machine)
        : await tools.callTool(name, args ?? {}, conversationId, caller);
      return { body: rpcResult(id, { content: [{ type: "text", text }], isError }) };
    }
    if (method === "ping") return { body: rpcResult(id, {}) };
    return { body: rpcError(id, -32601, `unknown method: ${method}`) };
  }

  /** Answers the request when it is for this surface and returns true; returns false for any other URL. */
  async function handle(req, res) {
    const url = String(req.url ?? "");
    const scoped = SCOPED.exec(url);
    if (url !== MCP_PATH && !scoped) return false;
    const scopedProfile = scoped ? scoped[1] : null;
    // A refusal is answered before the body is read, and `connection: close` says the connection is ending (a pooling client would otherwise reuse a closing socket).
    const refuse = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(body));
      return true;
    };
    const expected = readBrowserGateKey(keyFile());
    if (!expected) return refuse(503, rpcError(null, -32000, "this service has no head key, so it answers nobody"));
    const auth = String(req.headers.authorization ?? "");
    const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : req.headers[BROWSER_GATE_KEY_HEADER];
    if (!browserGateKeyMatches(presented, expected)) return refuse(401, rpcError(null, -32000, "unauthorized"));
    let checked;
    try {
      // `doctor`'s key may open a session, list the tools and ask which browser profiles there are (below): nothing else.
      checked = authorize({ ...req.headers, [PROBE]: true }, BROWSER_USE);
    } catch (e) {
      log(`handoff surface: identity could not be checked: ${e.message}`);
      return refuse(503, rpcError(null, -32000, "this service cannot tell who is asking, so it answers nobody"));
    }
    if (!checked.ok) return refuse(checked.status, rpcError(null, -32000, checked.status === 401 ? "unauthorized" : "forbidden"));

    // The relay names the machine whose agent asks, on the per-profile surface alone.
    const machineHeader = scopedProfile ? req.headers["x-vera-machine"] : undefined;
    const machine = machineHeader === undefined ? null : machineRequester(machineHeader) ? machineHeader : false;
    if (machine === false) return refuse(400, rpcError(null, -32600, "x-vera-machine is not a machine id"));

    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (sid) sessions.delete(sid);
      res.writeHead(204).end();
      return true;
    }
    if (req.method !== "POST") return refuse(405, rpcError(null, -32000, "method not allowed; this server does not support server-initiated streams"));

    let msg;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
      return true;
    }
    if (checked.caller.via === "operator" && msg?.method === "tools/call" && msg.params?.name !== "list_browser_profiles") return refuse(403, rpcError(msg.id ?? null, -32000, "forbidden"));
    const sessionId = req.headers["mcp-session-id"];
    if (msg?.method !== "initialize") {
      if (!sessionId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify(rpcError(msg?.id ?? null, -32600, "Missing session ID")));
        return true;
      }
      if (!sessions.has(sessionId)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify(rpcError(msg?.id ?? null, -32001, "Session not found")));
        return true;
      }
    }
    let outcome;
    try {
      outcome = await handleMessage(msg, scopedProfile, checked.caller, machine);
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify(rpcError(msg?.id ?? null, -32000, String(e.message || e))));
      return true;
    }
    if (outcome.notification) {
      res.writeHead(202).end();
      return true;
    }
    res.writeHead(200, { "content-type": "application/json", ...(outcome.sessionId ? { "mcp-session-id": outcome.sessionId } : {}) });
    res.end(JSON.stringify(outcome.body));
    return true;
  }

  /** The head's routes: `{ status, body }` for `server.mjs`'s `headRoutes` (key, identity and `browser.use` are checked there). */
  const asAnswer = ({ isError, text }) => {
    if (isError) return { status: 409, body: { ok: false, code: "refused", reason: String(text).slice(0, 300) } };
    return { status: 200, body: { ok: true, ...JSON.parse(text) } };
  };
  const headRoutes = {
    /** `{ profile, conversationId?, page? }` -> `{ ok, granted, deadline? | reason? }` */
    async request(payload, caller) {
      return asAnswer(await tools.callHead(payload ?? {}, caller));
    },
    /** `{ profile, machine, name, args }` -> what the tool answers, with `ok: true`. */
    async machine(payload, caller) {
      const { profile, machine, name, args } = payload ?? {};
      if (typeof profile !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(profile)) return { status: 400, body: { ok: false, code: "invalid", reason: "malformed profile" } };
      if (!machineRequester(machine)) return { status: 400, body: { ok: false, code: "invalid", reason: "x-vera-machine is not a machine id" } };
      return asAnswer(await tools.callScoped(profile, name, args ?? {}, null, caller, machine));
    },
  };

  return { handle, headRoutes };
}
