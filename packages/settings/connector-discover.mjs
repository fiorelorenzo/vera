// LOR-773: "What is at this address, and how does it want me to sign in?": the probe behind the custom connector wizard, and the
// classification of the tools it finds (`classifyTools`, also used on its own for tools the head listed after a sign-in).
//
// Discovery is a handful of requests, in this order, every one of them judged by the public-address guard first (`checkConnectorUrl`: https,
// a public address after the lookup) and made pinned to the address that was judged (`post`, `pinnedLookup`), with no redirect followed, a
// body read for at most 64 KB (the tool list: 2 MiB) and one budget of eight seconds for the whole probe:
//
//   1. `initialize` at the address, with the key when one was typed (and nowhere else: the key goes to this address and to no address
//      the server names);
//   2. a 401 or 403: the sign-in is looked for, in the way the MCP authorization specification says. The `WWW-Authenticate` header may
//      name `resource_metadata`; else `/.well-known/oauth-protected-resource[/<path>]` at the server's origin. Its `authorization_servers[0]`
//      is asked for its metadata (`/.well-known/oauth-authorization-server`, with the path of the issuer inserted after it as RFC 8414
//      says, then OpenID's `openid-configuration`). A `registration_endpoint` means dynamic client registration (`oauth_dcr`: the head
//      registers itself, the person only signs in); an authorization endpoint without one means the vendor wants an app registered
//      first (`oauth_app`); no OAuth information at all means a key (`key`);
//   3. an answer to `initialize`: the connector needs nothing (`none`) or accepted the key (`key`); its tools are listed over the session
//      as the connector test does (`notifications/initialized`, `tools/list`, 300 tools at most).
//
// An address a server names (its resource metadata, its authorization server) that is private, or not https, is ignored: never fetched, and
// reported as a `blocked` line of the checklist, so a hostile server cannot make this service fetch an address inside the network.
//
// Nothing a server said is returned as it came: strings are stripped of control characters and cut short, tool lists are capped, and no
// body is passed on. The answer never contains the key.
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockedTargetError, parseTarget } from "@assistant/websearch-mcp/url-guard.mjs";
import { checkConnectorUrl } from "./changes.mjs";
import { CERTIFICATE_ERRORS, MAX_BODY_BYTES, MAX_LIST_BYTES, PROTOCOL_VERSION, TIMEOUT_MS, firstMessage, keyProblem, post, upFirst } from "./connector-test.mjs";

export const MAX_TOOLS = 300;
export const MAX_DESCRIPTION = 240;
const MAX_TITLE = 120;
const MAX_TOOL_NAME = 120;
const MAX_SCOPES = 50;
const MAX_PAGES = 10;
const MAX_FETCHES = 10;
const MAX_URL = 2048;

// ---- the tools, and the one judgement made of them ----------------------------------------------------------------------------

/** Verbs whose tool changes something somewhere: a name that has one of them anywhere in it asks first. */
export const WRITE_VERBS = Object.freeze([
  "create", "update", "delete", "remove", "send", "post", "write", "set", "add", "edit", "run", "execute", "publish", "move", "merge", "close", "cancel", "approve", "reject", "invite", "upload", "import", "transfer", "charge", "pay", "refund",
  "submit", "save", "destroy", "drop", "clear", "reset", "restart", "archive", "assign", "unassign", "append", "insert", "replace", "rename", "reply", "share", "grant", "revoke", "install", "deploy", "trigger", "sync", "enable", "disable", "apply", "subscribe", "unsubscribe", "revert", "rollback", "restore", "truncate", "wipe", "erase", "kill", "terminate", "reopen", "withdraw", "put", "patch", "start", "stop", "pause", "resume", "retry",
]);
/** Verbs whose tool only looks. */
export const READ_VERBS = Object.freeze(["get", "list", "search", "read", "find", "fetch", "describe", "show", "query", "lookup", "count", "view", "browse", "check"]);

const WRITE = new Set(WRITE_VERBS);
const READ = new Set(READ_VERBS);

/** The lower-case words of a tool name: `getOrCreate_user` is get, or, create, user. Case changes and anything that is not a letter or a digit split. */
export function nameWords(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

/** Whether a tool name carries a write verb anywhere in it. */
export const hasWriteVerb = (name) => nameWords(name).some((word) => WRITE.has(word));

/**
 * What a tool does when the person leaves the proposal alone: `"free"` (runs without asking) or `"asks"` (asks first). A server that says it only
 * reads (`readOnlyHint: true`) is believed; one that says it does not (`false`) asks. A server that says nothing is judged by the name: a read
 * verb (get, list, search...) and no write verb anywhere in it runs freely (so `get_or_create_user` asks); a name with neither asks, because a
 * tool nobody can classify is one that may write. Pure. A tool is `{ name, readOnly: true|false|null }` (or a raw MCP tool with
 * `annotations.readOnlyHint`).
 * @param {Array<{ name: string, readOnly?: boolean|null, annotations?: { readOnlyHint?: boolean } }>} tools
 * @returns {Record<string, "free"|"asks">}
 */
export function classifyTools(tools) {
  const out = {};
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = tool?.name;
    if (typeof name !== "string" || name === "" || name === "__proto__") continue;
    const hint = tool.readOnly ?? tool.annotations?.readOnlyHint;
    if (hint === true) out[name] = "free";
    else if (hint === false) out[name] = "asks";
    else {
      const words = nameWords(name);
      out[name] = words.some((word) => READ.has(word)) && !words.some((word) => WRITE.has(word)) ? "free" : "asks";
    }
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;
/** A string a server sent, made safe to show: control and direction-override characters become a space, the whole cut to `max`. */
export const cleanText = (value, max) => (typeof value === "string" ? value.replace(UNSAFE_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * The tools of a `tools/list` answer as the wizard shows them: `{ name, title?, description?, readOnly }`, at most `MAX_TOOLS`, a name that is not a
 * plain short string left out.
 */
export function shapeTools(list) {
  const seen = new Set();
  const out = [];
  for (const tool of Array.isArray(list) ? list : []) {
    const name = tool?.name;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_TOOL_NAME || name !== name.trim() || cleanText(name, MAX_TOOL_NAME) !== name || name === "__proto__" || seen.has(name)) continue;
    seen.add(name);
    const title = cleanText(tool.title ?? tool.annotations?.title, MAX_TITLE);
    const description = cleanText(tool.description, MAX_DESCRIPTION);
    const hint = tool.annotations?.readOnlyHint;
    out.push({ name, ...(title === "" ? {} : { title }), ...(description === "" ? {} : { description }), readOnly: typeof hint === "boolean" ? hint : null });
    if (out.length >= MAX_TOOLS) break;
  }
  return out;
}

// ---- the WWW-Authenticate header ----------------------------------------------------------------------------------------------

const TOKEN_CHAR = /[!#$%&'*+.^_`|~0-9A-Za-z-]/;

/**
 * The challenges of a `WWW-Authenticate` header (several may share one header value, separated by commas): `[{ scheme, params }]` with the scheme
 * and the parameter names in lower case and a quoted value unquoted. A token68 is read as the end of its challenge.
 * @param {string|string[]|undefined} header
 */
export function parseChallenges(header) {
  const text = Array.isArray(header) ? header.join(", ") : typeof header === "string" ? header : "";
  const out = [];
  let current = null;
  let i = 0;
  const skip = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === ",")) i++;
  };
  const token = () => {
    const start = i;
    while (i < text.length && TOKEN_CHAR.test(text[i])) i++;
    return text.slice(start, i);
  };
  while (i < text.length) {
    skip();
    if (i >= text.length) break;
    const word = token();
    if (word === "") {
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
    if (text[j] === "=" && text[j + 1] !== "=" && j + 1 < text.length && text[j + 1] !== ",") {
      // name=value, a parameter of the challenge being read.
      i = j + 1;
      while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
      let value = "";
      if (text[i] === '"') {
        i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < text.length) i++;
          value += text[i++];
        }
        i++;
      } else {
        value = token();
      }
      if (current !== null && !Object.hasOwn(current.params, word.toLowerCase())) current.params[word.toLowerCase()] = value;
    } else if (text[j] === "=") {
      // The padding of a token68 (`abc==`): part of the challenge's credentials, nothing to keep.
      while (text[j] === "=") j++;
      i = j;
    } else {
      current = { scheme: word.toLowerCase(), params: {} };
      out.push(current);
    }
  }
  return out;
}

/** The `resource_metadata` address a Bearer challenge names, or null. */
export function resourceMetadataOf(header) {
  for (const challenge of parseChallenges(header)) if (challenge.scheme === "bearer" && typeof challenge.params.resource_metadata === "string" && challenge.params.resource_metadata !== "") return challenge.params.resource_metadata;
  return null;
}

// ---- the probe --------------------------------------------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const urlOf = (value) => (typeof value === "string" && value.length <= MAX_URL ? value : null);

/** The addresses to ask for an authorization server's metadata (RFC 8414 with the issuer's path inserted, then OpenID's), without repeats. */
export function metadataCandidates(issuer) {
  let parsed;
  try {
    parsed = new URL(issuer);
  } catch {
    return [];
  }
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  const list = [`${parsed.origin}/.well-known/oauth-authorization-server${path}`, `${parsed.origin}/.well-known/openid-configuration${path}`];
  if (path !== "") list.push(`${parsed.origin}${path}/.well-known/openid-configuration`);
  return [...new Set(list)];
}

/** The addresses of the protected resource's own metadata when the header named none: the well-known one at the server's origin, with and without its path. */
function resourceCandidates(serverUrl) {
  const parsed = new URL(serverUrl);
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return [...new Set([`${parsed.origin}/.well-known/oauth-protected-resource${path}`, `${parsed.origin}/.well-known/oauth-protected-resource`])];
}

const scopesOf = (value) => (Array.isArray(value) ? value.map((scope) => cleanText(scope, 100)).filter(Boolean).slice(0, MAX_SCOPES) : []);

/**
 * @param {{ resolveHost?: Function, transport?: Function, timeoutMs?: number }} [options] `transport` stands in for `https.request` in a test.
 * @returns {(input: { url: string, key?: string, header?: string, scheme?: string }) => Promise<{
 *   ok: boolean, host: string|null,
 *   checks: Array<{ id: "public"|"mcp"|"auth"|"tools", ok: boolean|null, code?: string, detail?: string }>,
 *   auth: { kind: "none"|"key"|"oauth_dcr"|"oauth_app"|"unknown", authorizationUrl?: string, tokenUrl?: string, scopes?: string[] },
 *   server: { name?: string, title?: string, version?: string }, tools: Array<object>|null, proposal: Record<string, "free"|"asks">, icons: object[]
 * }>} Never rejects for a probe failure: the failure is a line of `checks`. `icons` is the `serverInfo.icons` the server declared, for the service's own logo lookup only.
 */
export function createDiscover({ resolveHost = (host) => dnsLookup(host, { all: true }), transport = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  return async function discover({ url, key, header = "Authorization", scheme = "Bearer" }) {
    const line = { public: { ok: null }, mcp: { ok: null }, auth: { ok: null }, tools: { ok: null } };
    const answer = { host: null, auth: { kind: "unknown" }, server: {}, tools: null, icons: [] };
    const finish = () => {
      const checks = ["public", "mcp", "auth", "tools"].map((id) => ({ id, ...line[id] }));
      const ok = line.public.ok === true && line.mcp.ok === true && checks.every((check) => check.ok !== false);
      return { ok, host: answer.host, checks, auth: answer.auth, server: answer.server, tools: answer.tools, proposal: answer.tools === null ? {} : classifyTools(answer.tools), icons: answer.icons };
    };

    if (typeof url !== "string" || url === "" || url.length > MAX_URL) {
      line.public = { ok: false, code: "bad_url", detail: "That is not a web address" };
      return finish();
    }
    try {
      answer.host = new URL(url).host.slice(0, 253);
    } catch {
      line.public = { ok: false, code: "bad_url", detail: "That is not a web address" };
      return finish();
    }
    const refused = await checkConnectorUrl(url, resolveHost);
    if (refused) {
      line.public = { ok: false, code: "blocked", detail: upFirst(refused) };
      return finish();
    }
    line.public = { ok: true };
    const unsendable = keyProblem({ key: key === "" ? undefined : key, header, scheme });
    if (unsendable) {
      line.auth = { ok: false, code: unsendable.code, detail: unsendable.reason };
      return finish();
    }
    const withKey = typeof key === "string" && key !== "";

    const target = parseTarget(url);
    const signal = AbortSignal.timeout(timeoutMs);
    const base = { accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": "assistant-settings/1.0", ...(withKey ? { [header.toLowerCase()]: scheme === "" ? key : `${scheme} ${key}` } : {}) };
    const call = (extra, message, limit) => post(target, { transport, resolver: resolveHost, signal, headers: { ...base, ...extra }, payload: JSON.stringify(message), limit });

    /** One GET of an address a server named (never the key): the JSON object it answers, `{ blocked }` when the guard refuses it, `{}` otherwise. */
    let fetches = 0;
    const getJson = async (address) => {
      if (fetches >= MAX_FETCHES) return {};
      fetches++;
      const why = await checkConnectorUrl(address, resolveHost);
      if (why) return { blocked: upFirst(why) };
      try {
        const got = await post(parseTarget(address), { transport, resolver: resolveHost, signal, headers: { accept: "application/json", "user-agent": "assistant-settings/1.0" }, method: "GET", limit: MAX_BODY_BYTES });
        if (got.status !== 200 || got.truncated) return {};
        const data = JSON.parse(got.body);
        return isObject(data) ? { data } : {};
      } catch (err) {
        if (err instanceof BlockedTargetError || err?.name === "BlockedTargetError") return { blocked: upFirst(String(err.message)) };
        return {};
      }
    };

    /** The sign-in the server asks for, from what it advertises. `{ auth, blocked? }`; `auth` is null when it advertises none. */
    const signIn = async (headerValue) => {
      let blocked = null;
      let advertised = false;
      const named = resourceMetadataOf(headerValue);
      const candidates = [];
      if (named !== null) {
        advertised = true;
        let resolved = null;
        try {
          resolved = new URL(named, url).href;
        } catch {
          resolved = null;
        }
        if (resolved !== null) candidates.push(resolved);
      }
      candidates.push(...resourceCandidates(url));
      let issuers = [];
      for (const candidate of [...new Set(candidates)]) {
        const got = await getJson(candidate);
        if (got.blocked) blocked ??= got.blocked;
        const listed = got.data?.authorization_servers;
        if (Array.isArray(listed) && typeof listed[0] === "string") {
          issuers = [listed[0]];
          advertised = true;
          break;
        }
      }
      // A server that is its own authorization server (the earlier revision of the specification) says so at its own origin.
      if (issuers.length === 0) issuers = [new URL(url).origin];
      const meta = [];
      for (const issuer of issuers) {
        for (const address of metadataCandidates(issuer)) {
          const got = await getJson(address);
          if (got.blocked) blocked ??= got.blocked;
          if (isObject(got.data) && (typeof got.data.authorization_endpoint === "string" || typeof got.data.registration_endpoint === "string")) {
            meta.push(got.data);
            break;
          }
        }
        if (meta.length > 0) break;
      }
      if (meta.length === 0) return { auth: null, blocked, advertised };
      const data = meta[0];
      if (urlOf(data.registration_endpoint) !== null) return { auth: { kind: "oauth_dcr", ...(scopesOf(data.scopes_supported).length > 0 ? { scopes: scopesOf(data.scopes_supported) } : {}) }, blocked: null, advertised: true };
      const authorizationUrl = urlOf(data.authorization_endpoint);
      const tokenUrl = urlOf(data.token_endpoint);
      if (authorizationUrl !== null && tokenUrl !== null) {
        const scopes = scopesOf(data.scopes_supported);
        return { auth: { kind: "oauth_app", authorizationUrl, tokenUrl, ...(scopes.length > 0 ? { scopes } : {}) }, blocked: null, advertised: true };
      }
      return { auth: null, blocked, advertised: true };
    };

    try {
      const init = await call({}, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "assistant-settings", version: "1.0" } } });

      if (init.status === 401 || init.status === 403) {
        line.mcp = { ok: true };
        const found = await signIn(init.headers["www-authenticate"]);
        if (found.auth !== null) {
          answer.auth = found.auth;
          line.auth = { ok: true };
        } else if (found.blocked) {
          answer.auth = { kind: "unknown" };
          line.auth = { ok: false, code: "blocked", detail: `The server names a sign-in address this service will not use: ${found.blocked}` };
        } else if (found.advertised) {
          answer.auth = { kind: "unknown" };
          line.auth = { ok: false, code: "auth", detail: "The server asks you to sign in, but its sign-in details could not be read" };
        } else if (withKey) {
          answer.auth = { kind: "key" };
          line.auth = { ok: false, code: "bad_key", detail: "The address answers, but it did not accept that key" };
        } else {
          answer.auth = { kind: "key" };
          line.auth = { ok: true };
        }
        return finish();
      }
      if (init.status >= 300 && init.status < 400) {
        line.mcp = { ok: false, code: "redirect", detail: "The address sends you to another address; use the address the service gives for its MCP endpoint" };
        return finish();
      }
      if (init.status < 200 || init.status >= 300) {
        line.mcp = { ok: false, code: "not_mcp", detail: `The address answers, but it is not an MCP endpoint (it replied ${init.status})` };
        return finish();
      }
      const reply = firstMessage(init.type, init.body);
      if (reply === null || typeof reply !== "object" || reply.jsonrpc !== "2.0") {
        line.mcp = { ok: false, code: "not_speaking", detail: "The address answers, but it does not speak MCP" };
        return finish();
      }
      if (reply.error || reply.result === null || typeof reply.result !== "object") {
        line.mcp = { ok: false, code: "handshake", detail: "The address answers like an MCP server, but it refused the handshake" };
        return finish();
      }
      line.mcp = { ok: true };
      line.auth = { ok: true };
      answer.auth = { kind: withKey ? "key" : "none" };
      const info = reply.result.serverInfo;
      if (isObject(info)) {
        const name = cleanText(info.name, MAX_TITLE);
        const title = cleanText(info.title, MAX_TITLE);
        const version = cleanText(info.version, 60);
        answer.server = { ...(name === "" ? {} : { name }), ...(title === "" ? {} : { title }), ...(version === "" ? {} : { version }) };
        answer.icons = Array.isArray(info.icons) ? info.icons.slice(0, 16) : [];
      }

      const session = { ...(init.headers["mcp-session-id"] ? { "mcp-session-id": String(init.headers["mcp-session-id"]) } : {}), "mcp-protocol-version": String(reply.result.protocolVersion ?? PROTOCOL_VERSION) };
      await call(session, { jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
      const listed = [];
      let cursor;
      let complete = false;
      try {
        for (let page = 0; page < MAX_PAGES; page++) {
          const got = await call(session, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor === undefined ? {} : { cursor } }, MAX_LIST_BYTES);
          const message = got.status >= 200 && got.status < 300 && !got.truncated ? firstMessage(got.type, got.body) : null;
          if (!Array.isArray(message?.result?.tools)) break;
          listed.push(...message.result.tools);
          cursor = typeof message.result.nextCursor === "string" && message.result.nextCursor !== "" ? message.result.nextCursor : undefined;
          if (cursor === undefined) {
            complete = true;
            break;
          }
          if (listed.length >= MAX_TOOLS) break;
        }
      } catch {
        // The handshake worked; a server that will not list its tools in time is still an MCP server.
      }
      if (complete || listed.length >= MAX_TOOLS) {
        answer.tools = shapeTools(listed);
        line.tools = { ok: true };
      } else {
        line.tools = { ok: false, code: "handshake", detail: "The server answers, but it did not list its tools" };
      }
      return finish();
    } catch (err) {
      if (err instanceof BlockedTargetError || err?.name === "BlockedTargetError") line.public = { ok: false, code: "blocked", detail: upFirst(String(err.message)) };
      else if (CERTIFICATE_ERRORS.test(String(err?.code ?? ""))) line.mcp = { ok: false, code: "certificate", detail: "The address answers, but its certificate is not one a browser would trust" };
      else line.mcp = { ok: false, code: "unreachable", detail: "Nothing answered at that address" };
      return finish();
    }
  };
}
