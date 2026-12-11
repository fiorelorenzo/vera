// "Does this address answer like an MCP server?": the check a person runs from the Settings area before saving a connector.
// It is the same address policy as saving one (`checkConnectorUrl`, which uses the page reader's `url-guard.mjs`): plain HTTPS to
// a public address, a name that resolves to public addresses only. And the connection is pinned the way the page reader pins
// its own (`pinnedLookup`): the name is resolved and judged again by the socket at connect time and the socket connects to
// exactly what was judged, so a name that changes its answer between the check and the connect reaches nothing.
//
// What it does, and no more: one MCP streamable-HTTP `initialize` (JSON-RPC over POST, `Accept: application/json,
// text/event-stream`, a bearer key when one is typed), and when that works the `notifications/initialized` every server expects
// next and one `tools/list` to count the tools. Eight seconds in all, no redirect followed, a response read for at most 64 KB (the
// `tools/list` one for at most 2 MiB: a connector with a couple of dozen tools describes them in more than 64 KB, and the count is
// what the person asked for) and never repeated to the caller: the answer is a status, a count and a sentence of ours.
//
// The key is used for these requests and nowhere else: it is not stored, logged, audited or returned.
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockedTargetError, parseTarget, pinnedLookup } from "@assistant/websearch-mcp/url-guard.mjs";
import { checkConnectorUrl } from "./changes.mjs";

export const TIMEOUT_MS = 8000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_KEY = 4096;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export const PROTOCOL_VERSION = "2025-06-18";
export const CERTIFICATE_ERRORS = /^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ERR_TLS_CERT|HOSTNAME_MISMATCH|ERR_SSL_)/;

const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
// Headers the test sets itself or that would change what kind of request it is: a connector may name its key's header, not these.
const OWN_HEADERS = new Set(["host", "content-length", "content-type", "accept", "connection", "transfer-encoding", "upgrade", "user-agent", "cookie", "mcp-session-id", "mcp-protocol-version"]);

export const upFirst = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/**
 * Why a key typed for a connector cannot be sent (a character a key cannot hold, or a header or scheme this test would not set), as the answer
 * the test gives, or null. Shared by the connector test and the discovery probe, so both refuse the same keys.
 */
export function keyProblem({ key, header = "Authorization", scheme = "Bearer" }) {
  if (key !== undefined && (typeof key !== "string" || key.length > MAX_KEY || CONTROL.test(key))) return { ok: false, code: "bad_key", reason: "That key has a character a key cannot hold (a line break or a control character)" };
  if (key && (typeof header !== "string" || !HEADER_NAME.test(header) || OWN_HEADERS.has(header.toLowerCase()) || typeof scheme !== "string" || CONTROL.test(scheme))) return { ok: false, code: "bad_header", reason: "The connector asks for its key in a way this test cannot send" };
  return null;
}

/** The first JSON-RPC message in a response body: a JSON document, or the first `data:` event of an event stream. */
export function firstMessage(type, body) {
  try {
    if (/text\/event-stream/i.test(type)) {
      for (const event of body.split(/\r?\n\r?\n/)) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) return JSON.parse(data);
      }
      return null;
    }
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * One request to the connector (a POST unless `method` says otherwise; the model providers' test reuses it for their GETs), pinned and
 * capped. Resolves `{ status, type, headers, body, truncated }`; rejects with the transport error. An event stream is read only until
 * its first complete event: a server may keep it open.
 */
export function post(target, { transport, resolver, signal, headers, payload, limit = MAX_BODY_BYTES, method = "POST" }) {
  return new Promise((resolve, reject) => {
    const req = transport(
      target.url,
      { method, agent: false, signal, lookup: pinnedLookup(resolver), headers: { ...headers, ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }) } },
      (res) => {
        const status = res.statusCode ?? 0;
        const type = String(res.headers["content-type"] ?? "");
        const chunks = [];
        let size = 0;
        let truncated = false;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          resolve({ status, type, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), truncated });
          res.destroy();
        };
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > limit) {
            truncated = true;
            chunks.push(chunk.subarray(0, chunk.length - (size - limit)));
            finish();
            return;
          }
          chunks.push(chunk);
          if (/text\/event-stream/i.test(type) && firstMessage(type, Buffer.concat(chunks).toString("utf8")) !== null) finish();
        });
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", (err) => {
          if (finished) return;
          finished = true;
          reject(err);
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/**
 * @param {{ resolveHost?: (host: string, options?: object) => Promise<Array<{address: string, family?: number}>>, transport?: Function, timeoutMs?: number }} [options]
 *   `transport` stands in for `https.request` in a test.
 * @returns {(input: { url: string, key?: string, header?: string, scheme?: string }) => Promise<{ ok: boolean, status?: number, tools?: number, code?: string, reason?: string, blocked?: boolean }>}
 * `header` and `scheme` say how the connector takes its key (`Authorization` and `Bearer` unless the connector names others). `icons: true` stops after
 * the handshake and answers the `serverInfo.icons` the server declared (for the logo, `logos.mjs`); that answer is for the service's own code, no route sends it on.
 * `code` is what the head labels in the person's language (`bad_url`, `blocked`, `bad_key`, `bad_header`, `auth`, `redirect`, `not_mcp`, `not_speaking`, `handshake`, `certificate`, `unreachable`); `reason` is the same in English, for a caller with no labels.
 */
export function createConnectorTest({ resolveHost = (host) => dnsLookup(host, { all: true }), transport = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  return async function testConnector({ url, key, header = "Authorization", scheme = "Bearer", icons = false }) {
    try {
      new URL(url);
    } catch {
      return { ok: false, code: "bad_url", reason: "That is not a web address", blocked: true };
    }
    const refused = await checkConnectorUrl(url, resolveHost);
    if (refused) return { ok: false, code: "blocked", reason: upFirst(refused), blocked: true };
    const unsendable = keyProblem({ key, header, scheme });
    if (unsendable) return unsendable;
    const target = parseTarget(url);
    const signal = AbortSignal.timeout(timeoutMs);
    const base = { accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": "assistant-settings/1.0", ...(key ? { [header.toLowerCase()]: scheme === "" ? key : `${scheme} ${key}` } : {}) };
    const call = (extra, message, limit) => post(target, { transport, resolver: resolveHost, signal, headers: { ...base, ...extra }, payload: JSON.stringify(message), limit });

    try {
      const init = await call({}, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "assistant-settings", version: "1.0" } } });
      if (init.status === 401 || init.status === 403) return { ok: false, status: init.status, code: "auth", reason: "The address answers, but it asked for a sign-in key" };
      if (init.status >= 300 && init.status < 400) return { ok: false, status: init.status, code: "redirect", reason: "The address sends you to another address; use the address the service gives for its MCP endpoint" };
      if (init.status < 200 || init.status >= 300) return { ok: false, status: init.status, code: "not_mcp", reason: `The address answers, but it is not an MCP endpoint (it replied ${init.status})` };
      const reply = firstMessage(init.type, init.body);
      if (reply === null || typeof reply !== "object" || reply.jsonrpc !== "2.0") return { ok: false, status: init.status, code: "not_speaking", reason: "The address answers, but it does not speak MCP" };
      if (reply.error || reply.result === null || typeof reply.result !== "object") return { ok: false, status: init.status, code: "handshake", reason: "The address answers like an MCP server, but it refused the handshake" };

      // The logo's lookup (LOR-785) only wants what the server says about itself: the icons of its `serverInfo`, never returned to a browser.
      if (icons) return { ok: true, status: init.status, icons: Array.isArray(reply.result.serverInfo?.icons) ? reply.result.serverInfo.icons.slice(0, 16) : [] };

      // The rest of the session: the id and version the server named, the "initialized" notice, and one `tools/list`.
      const session = { ...(init.headers["mcp-session-id"] ? { "mcp-session-id": String(init.headers["mcp-session-id"]) } : {}), "mcp-protocol-version": String(reply.result.protocolVersion ?? PROTOCOL_VERSION) };
      await call(session, { jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
      let tools;
      try {
        const listed = await call(session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, MAX_LIST_BYTES);
        const message = listed.status >= 200 && listed.status < 300 && !listed.truncated ? firstMessage(listed.type, listed.body) : null;
        if (Array.isArray(message?.result?.tools)) tools = message.result.tools.length;
      } catch {
        // The handshake worked; a server that will not list its tools in time is still an MCP server.
      }
      return { ok: true, status: init.status, ...(tools === undefined ? {} : { tools }) };
    } catch (err) {
      if (err instanceof BlockedTargetError || err?.name === "BlockedTargetError") return { ok: false, code: "blocked", reason: upFirst(String(err.message)), blocked: true };
      if (CERTIFICATE_ERRORS.test(String(err?.code ?? ""))) return { ok: false, code: "certificate", reason: "The address answers, but its certificate is not one a browser would trust" };
      return { ok: false, code: "unreachable", reason: "Nothing answered at that address" };
    }
  };
}
