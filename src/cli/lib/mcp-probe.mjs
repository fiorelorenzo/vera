// Speaks MCP's streamable-http transport directly from the host, the one real network call
// What `doctor` exists for: a healthy `initialize` banner does not prove a header
// credential resolved (a server like team-hub validates only at `tools/call`), so the verdict
// this module hands back is always the `tools/call` result, never the `initialize` one, even
// though it has to run `initialize` first to get a session.
//
// Same wire shape `src/shared/tool-cost.mjs`'s own `rpc` helper already speaks against these
// servers: a streamable-http endpoint answers either a bare JSON-RPC object or a single SSE
// `data:` frame, and `initialize` may hand back an `mcp-session-id` header every later request
// must carry back.

/** What one call of a probe may take before it is given up on; a server that answers does so in milliseconds. */
export const PROBE_TIMEOUT_MS = 10000;

async function rpc(url, headers, body, sessionId, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // No answer at all (`unanswered`) and an HTTP status of refusal or failure are told apart from what a server says (`outside-servers.mjs`).
    const unanswered = (err) => {
      throw Object.assign(err, { unanswered: true });
    };
    // Built before the call, so a key no header can carry is our own fault and not a server that does not answer. The error leaves the value out.
    let sent;
    try {
      sent = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) });
    } catch {
      throw new Error("a header value, most likely the key, holds a character a header cannot carry");
    }
    const res = await fetch(url, {
      method: "POST",
      headers: sent,
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch(unanswered);
    const text = await res.text().catch(unanswered);
    const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
    let json;
    try {
      json = JSON.parse(line.replace(/^data: /, ""));
    } catch {
      throw Object.assign(new Error(`${res.status} ${res.statusText}, body is not JSON-RPC`), { status: res.status });
    }
    return { sessionId: res.headers.get("mcp-session-id") ?? sessionId, json, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `initialize`, then one `tools/call` of `tool` with `args`, and the whole answer. `headers` carries whatever the server's own auth needs (e.g. `{ Authorization: "Bearer <value>" }`);
 * nothing read from it is ever returned.
 *
 * @returns {Promise<{ ok: true, isError: boolean, text: string | undefined } | { ok: false, reason: string }>} `ok: false` is a failure of the exchange, `isError` the server's own refusal.
 */
export async function callTool({ url, headers, tool, args, meta, timeoutMs }) {
  let hello;
  try {
    hello = await rpc(url, headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "vera-doctor", version: "1" } },
    }, undefined, { timeoutMs });
  } catch (err) {
    return { ok: false, reason: `initialize: ${err.message}`, status: err.status, unanswered: err.unanswered };
  }
  if (hello.json.error) {
    return { ok: false, reason: `initialize: ${hello.json.error.message ?? JSON.stringify(hello.json.error)}`, status: hello.status };
  }

  // Best-effort: some servers answer this notification with an empty body, which is not valid
  // JSON-RPC on its own; that is fine, nothing here reads the answer.
  await rpc(url, headers, { jsonrpc: "2.0", method: "notifications/initialized" }, hello.sessionId, { timeoutMs }).catch(() => {});

  let call;
  try {
    call = await rpc(url, headers, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) } }, hello.sessionId, { timeoutMs });
  } catch (err) {
    return { ok: false, reason: `tools/call: ${err.message}`, status: err.status, unanswered: err.unanswered };
  }
  if (call.json.error) {
    return { ok: false, reason: `tools/call: ${call.json.error.message ?? JSON.stringify(call.json.error)}`, status: call.status };
  }
  if (!call.json.result) return { ok: false, reason: "tools/call: no result in the response", status: call.status };
  return { ok: true, isError: Boolean(call.json.result.isError), text: call.json.result.content?.[0]?.text };
}

/**
 * `initialize`, then one `tools/call` of `healthcheck.tool` with `healthcheck.args`. This never logs `headers`
 * or any value read from them, only the pass/fail verdict and a reason built from the server's own JSON-RPC response.
 *
 * @param {{ url: string, headers: Record<string, string>, healthcheck: { tool: string, args: object }, timeoutMs?: number }} target
 * @returns {Promise<{ pass: boolean, reason: string }>}
 */
export async function probeHealthcheck({ url, headers, healthcheck, timeoutMs }) {
  const called = await callTool({ url, headers, tool: healthcheck.tool, args: healthcheck.args, timeoutMs });
  if (!called.ok) return { pass: false, reason: called.reason, status: called.status, unanswered: called.unanswered };
  if (called.isError) return { pass: false, reason: `tools/call: the server reported an error${called.text ? `: ${String(called.text).slice(0, 160)}` : ""}` };
  return { pass: true, reason: "tools/call ok" };
}

/**
 * `initialize`, then `tools/list` to the end of its pages. Same wire shape and the
 * same `rpc` as `probeHealthcheck`; its own session, since a probe is one-shot.
 *
 * @param {{ url: string, headers: Record<string, string>, timeoutMs?: number }} target
 * @returns {Promise<{ ok: true, tools: { name: string, annotations?: { readOnlyHint?: boolean } }[] } | { ok: false, reason: string, status?: number, unanswered?: boolean }>}
 */
export async function listTools({ url, headers, timeoutMs }) {
  let hello;
  try {
    hello = await rpc(url, headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "vera-doctor", version: "1" } },
    }, undefined, { timeoutMs });
  } catch (err) {
    return { ok: false, reason: `initialize: ${err.message}`, status: err.status, unanswered: err.unanswered };
  }
  if (hello.status >= 400 || hello.json.error) {
    return { ok: false, reason: `initialize: ${hello.json.error?.message ?? `HTTP ${hello.status}`}`, status: hello.status };
  }
  await rpc(url, headers, { jsonrpc: "2.0", method: "notifications/initialized" }, hello.sessionId, { timeoutMs }).catch(() => {});

  const tools = [];
  let cursor;
  // A page cap, not a policy: a server that answers a cursor forever must not hang doctor.
  for (let page = 0; page < 50; page++) {
    let res;
    try {
      res = await rpc(url, headers, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor ? { cursor } : {} }, hello.sessionId, { timeoutMs });
    } catch (err) {
      return { ok: false, reason: `tools/list: ${err.message}`, status: err.status, unanswered: err.unanswered };
    }
    if (res.status >= 400 || res.json.error) return { ok: false, reason: `tools/list: ${res.json.error?.message ?? `HTTP ${res.status}`}`, status: res.status };
    if (!Array.isArray(res.json.result?.tools)) return { ok: false, reason: "tools/list: no tools array in the response" };
    tools.push(...res.json.result.tools);
    cursor = res.json.result.nextCursor;
    if (!cursor) return { ok: true, tools };
  }
  return { ok: false, reason: "tools/list: more than 50 pages" };
}
