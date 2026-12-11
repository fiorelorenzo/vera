// LOR-772, LOR-773: the stand-ins for two MCP servers that the connector proof (`packages/install/connector-proof.mjs`) runs inside its Docker-in-Docker host. Plain
// node, no dependency: it runs from the services image the proof builds, and from a test with a real HTTPS client.
//
// One process, one certificate (a throwaway CA's, with a name per site), two sites told apart by the Host header:
//
//   the OAuth site  `https://<oauthHost>/mcp`, an OAuth-protected MCP server written to the MCP authorization spec (2025-06-18) and what it cites:
//     every request to /mcp needs `Authorization: Bearer <access token>`; without one it answers 401 with `WWW-Authenticate: Bearer resource_metadata="<protected resource metadata>"`
//     /.well-known/oauth-protected-resource[/mcp]   RFC 9728: the resource and its authorization server
//     /.well-known/oauth-authorization-server       RFC 8414: endpoints, with `registration_endpoint` (dynamic client registration), `code_challenge_methods_supported: [S256]`
//     /register                                     RFC 7591: accepts a public or confidential client whose redirect URIs are https (or http on a loopback name), nothing else
//     /authorize                                    authorization code + PKCE S256, REQUIRED. It approves with no page (nobody is there to click) and redirects to the redirect URI with `code` and `state`.
//                                                   An unknown client or a redirect URI the client did not register is answered 400 and never redirected to (RFC 6749 4.1.2.1)
//     /token                                        the code (single use, a minute, bound to client, redirect URI and challenge; a failed attempt burns it, and reusing one revokes what it gave)
//                                                   and refresh tokens (rotated). Strict: a wrong code_verifier, a wrong redirect URI, another client, a wrong secret are refused
//     /mcp                                          Streamable HTTP, stateless: initialize, tools/list, tools/call (`list_notes`, `get_note` read-only by annotation, `create_note` a write by
//                                                   annotation, `delete_note` a write with no annotations at all). GET and DELETE answer 405, which the spec allows a server with no stream
//   the key site    `https://<keyServer.host><keyServer.path>`: an MCP server that wants one header, `<header>: <scheme> <the key>` (the key is read from `keyFile` at each request and
//                   compared, nothing more). 401 without it and 401 with another key. initialize, tools/list (the catalog entry's check tool, read-only, and a write) and tools/call
//
// Every request is written to the log, one JSON line: what was asked and which credential it carried (`none`, `wrong`, `ok`), which JSON-RPC method and which tool. Never a token, a code, a
// verifier, a client secret or the key. A registered client's redirect URIs are logged (they are addresses, not secrets).
//
// This is the double of the proof, not a product file.
import { createServer } from "node:https";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createSecureContext } from "node:tls";

const PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const CODE_TTL_MS = 60_000;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const MAX_BODY = 1024 * 1024;

const SEED_NOTES = [
  { id: "n1", title: "Groceries", body: "oat milk, coffee, lemons" },
  { id: "n2", title: "Ideas", body: "a proof that is boring is a proof that works" },
  { id: "n3", title: "Trip", body: "train at 7:40" },
];

/** The OAuth site's tools. `get_note` and `list_notes` say they only read; `create_note` says it does not; `delete_note` says nothing (no `annotations` key). */
const OAUTH_TOOLS = [
  { name: "list_notes", title: "List notes", description: "Lists the notes: an id and a title each.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "get_note", title: "Read a note", description: "Returns one note by its id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } },
  { name: "create_note", title: "Create a note", description: "Saves a new note.", inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title"] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "delete_note", title: "Delete a note", description: "Removes a note by its id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
];

const sha256 = (text) => createHash("sha256").update(text).digest();
const token = (prefix) => `${prefix}-${randomBytes(24).toString("base64url")}`;
const sameSecret = (given, expected) => {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The host of a request, without a port, lowercase. */
export const hostOf = (req) => String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();

/** The redirect URIs a client may register: https, or http on a loopback name, without a fragment. */
export function redirectUriProblem(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return "is not an absolute URI";
  }
  if (url.hash !== "") return "has a fragment";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return "is neither https nor http on a loopback name";
  return null;
}

const readBody = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * @param {{
 *   oauthHost: string,
 *   aliases?: Record<string, "oauth">,
 *   mcpPaths?: Record<string, string>,
 *   keyServer?: { host: string, path: string, header: string, scheme?: string, checkTool: string, checkItems?: number } | null,
 *   keyFile?: string,
 *   logFile?: string,
 *   onLog?: (entry: object) => void,
 *   accessTtlSeconds?: number,
 *   now?: () => number,
 * }} config
 * `aliases` are more names of the OAuth site (a second address the proof reaches it by); each answers as itself (its own issuer). `mcpPaths` names the MCP path of a name when it is not `/mcp`
 * (a catalog entry's own address).
 * @returns {{ handle: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>, connection: (local: string) => void, entries: object[], notes: () => object[], names: () => string[] }}
 */
export function createStub({ oauthHost, aliases = {}, mcpPaths = {}, keyServer = null, keyFile, logFile, onLog, accessTtlSeconds = 3600, now = Date.now }) {
  const entries = [];
  if (logFile) mkdirSync(dirname(logFile), { recursive: true });
  const record = (entry) => {
    const line = { at: new Date(now()).toISOString(), ...entry };
    entries.push(line);
    if (logFile) appendFileSync(logFile, `${JSON.stringify(line)}\n`);
    onLog?.(line);
  };

  const clients = new Map();
  const codes = new Map();
  const access = new Map();
  const refresh = new Map();
  const notes = SEED_NOTES.map((n) => ({ ...n }));
  let noteCount = notes.length;

  const mcpPathOf = (host) => mcpPaths[host] ?? "/mcp";
  const siteOf = (host) => (host === oauthHost.toLowerCase() || aliases[host] === "oauth" ? "oauth" : keyServer && host === keyServer.host.toLowerCase() ? "key" : null);
  const names = () => [oauthHost, ...Object.keys(aliases), ...(keyServer ? [keyServer.host] : [])].map((n) => n.toLowerCase());

  const send = (res, status, body, headers = {}) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
    res.end(text);
  };
  const oauthError = (res, status, error, description, headers = {}) => send(res, status, { error, error_description: description }, { pragma: "no-cache", ...headers });

  // ---- the credential a request carries --------------------------------------------------------------------------------

  const bearerOf = (req) => {
    const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    return match ? match[1] : null;
  };
  /** `none` (no credential), `wrong` (one that is not a live access token), `ok`. */
  const oauthCredential = (req) => {
    const given = bearerOf(req);
    if (given === null) return "none";
    const found = access.get(given);
    return found && !found.revoked && found.exp > now() ? "ok" : "wrong";
  };
  const keyCredential = (req) => {
    const given = req.headers[keyServer.header.toLowerCase()];
    if (given === undefined) return "none";
    const expected = `${keyServer.scheme ? `${keyServer.scheme} ` : ""}${readFileSync(keyFile, "utf8").trim()}`;
    return sameSecret(given, expected) ? "ok" : "wrong";
  };

  // ---- OAuth ---------------------------------------------------------------------------------------------------------

  /** RFC 9728: the metadata of the resource at the root of the origin, and with the resource's own path inserted after the well-known name. */
  const isResourceMetadata = (host, path) => path === "/.well-known/oauth-protected-resource" || path === `/.well-known/oauth-protected-resource${mcpPathOf(host)}`;

  function register(req, res, body, base) {
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return oauthError(res, 400, "invalid_client_metadata", "send application/json"), "bad_content_type";
    let meta;
    try {
      meta = JSON.parse(body);
      if (meta === null || typeof meta !== "object" || Array.isArray(meta)) throw new Error("not an object");
    } catch {
      return oauthError(res, 400, "invalid_client_metadata", "the body is not a JSON object"), "bad_json";
    }
    const uris = meta.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5) return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris is a list of 1 to 5 addresses"), "no_redirect_uris";
    for (const uri of uris) {
      const problem = redirectUriProblem(uri);
      if (problem) return oauthError(res, 400, "invalid_redirect_uri", `a redirect URI ${problem}`), "bad_redirect_uri";
    }
    const method = meta.token_endpoint_auth_method ?? "client_secret_basic";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return oauthError(res, 400, "invalid_client_metadata", "unsupported token_endpoint_auth_method"), "bad_auth_method";
    const grants = meta.grant_types ?? ["authorization_code"];
    if (!Array.isArray(grants) || grants.some((g) => !["authorization_code", "refresh_token"].includes(g))) return oauthError(res, 400, "invalid_client_metadata", "unsupported grant_types"), "bad_grant_types";
    if (meta.response_types !== undefined && (!Array.isArray(meta.response_types) || meta.response_types.some((t) => t !== "code"))) return oauthError(res, 400, "invalid_client_metadata", "only response_type code"), "bad_response_types";
    const clientId = `client-${randomBytes(9).toString("hex")}`;
    const secret = method === "none" ? null : token("secret");
    clients.set(clientId, { redirectUris: [...uris], secret, method, grants });
    send(res, 201, { client_id: clientId, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}), client_id_issued_at: Math.floor(now() / 1000), redirect_uris: uris, token_endpoint_auth_method: method, grant_types: grants, response_types: ["code"], client_name: String(meta.client_name ?? "").slice(0, 120) });
    record({ kind: "oauth", site: "oauth", host: new URL(base).hostname, step: "register", redirectUris: uris, authMethod: method, outcome: "ok" });
    return null;
  }

  function authorize(req, res, url, base) {
    const q = url.searchParams;
    const client = clients.get(q.get("client_id") ?? "");
    if (!client) return send(res, 400, "unknown client"), "unknown_client";
    const redirectUri = q.get("redirect_uri");
    if (redirectUri === null || !client.redirectUris.includes(redirectUri)) return send(res, 400, "the redirect address is not one this client registered"), "redirect_mismatch";
    const back = (params) => {
      const to = new URL(redirectUri);
      for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
      if (q.get("state") !== null) to.searchParams.set("state", q.get("state"));
      res.writeHead(302, { location: to.toString(), "cache-control": "no-store" });
      res.end();
    };
    if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type" }), "bad_response_type";
    const challenge = q.get("code_challenge");
    if (!challenge || !/^[A-Za-z0-9\-._~]{43}$/.test(challenge)) return back({ error: "invalid_request", error_description: "code_challenge is required (a 43 character S256 value)" }), "no_challenge";
    if (q.get("code_challenge_method") !== "S256") return back({ error: "invalid_request", error_description: "code_challenge_method must be S256" }), "bad_challenge_method";
    const resource = q.get("resource");
    if (resource !== null && resource !== `${base}${mcpPathOf(new URL(base).hostname)}`) return back({ error: "invalid_target", error_description: "resource is not this server" }), "bad_resource";
    const code = token("code");
    codes.set(code, { clientId: q.get("client_id"), redirectUri, challenge, resource, scope: q.get("scope") ?? "", exp: now() + CODE_TTL_MS, used: false, issued: [] });
    // Nobody is here to click: the person's sign-in is the proof's own request, so the page is the redirect.
    back({ code, iss: base });
    return null;
  }

  function clientOf(req, form) {
    const basic = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    if (basic) {
      const [user, ...rest] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
      id = decodeURIComponent(user);
      secret = decodeURIComponent(rest.join(":"));
    }
    const client = clients.get(id ?? "");
    if (!client) return null;
    if (client.secret !== null && (secret === null || !sameSecret(secret, client.secret))) return null;
    return { id, client };
  }

  function issue(clientId, scope, from) {
    const accessToken = token("at");
    const refreshToken = token("rt");
    access.set(accessToken, { clientId, exp: now() + accessTtlSeconds * 1000, revoked: false });
    refresh.set(refreshToken, { clientId, scope, revoked: false });
    from?.push({ accessToken, refreshToken });
    return { access_token: accessToken, token_type: "Bearer", expires_in: accessTtlSeconds, refresh_token: refreshToken, ...(scope ? { scope } : {}) };
  }

  function tokenEndpoint(req, res, body) {
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return oauthError(res, 400, "invalid_request", "send application/x-www-form-urlencoded"), "bad_content_type";
    const form = new URLSearchParams(body);
    const who = clientOf(req, form);
    if (!who) return oauthError(res, 401, "invalid_client", "the client is unknown or its secret is wrong", { "www-authenticate": 'Basic realm="token"' }), "invalid_client";
    const grant = form.get("grant_type");
    if (!who.client.grants.includes(grant ?? "")) return oauthError(res, 400, grant ? "unauthorized_client" : "invalid_request", "the client may not use this grant type"), "grant_not_allowed";
    if (grant === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      if (!code) return oauthError(res, 400, "invalid_grant", "unknown code"), "unknown_code";
      if (code.used) {
        // A code presented twice: what it gave is revoked (RFC 6749 4.1.2).
        for (const t of code.issued) {
          const a = access.get(t.accessToken);
          const r = refresh.get(t.refreshToken);
          if (a) a.revoked = true;
          if (r) r.revoked = true;
        }
        return oauthError(res, 400, "invalid_grant", "the code was already used"), "code_reused";
      }
      code.used = true;
      if (code.clientId !== who.id) return oauthError(res, 400, "invalid_grant", "the code was not given to this client"), "code_other_client";
      if (code.exp <= now()) return oauthError(res, 400, "invalid_grant", "the code expired"), "code_expired";
      if (form.get("redirect_uri") !== code.redirectUri) return oauthError(res, 400, "invalid_grant", "redirect_uri is not the one of the authorization request"), "redirect_mismatch";
      const verifier = form.get("code_verifier");
      if (!verifier) return oauthError(res, 400, "invalid_request", "code_verifier is required"), "no_verifier";
      if (!VERIFIER.test(verifier) || !sameSecret(sha256(verifier).toString("base64url"), code.challenge)) return oauthError(res, 400, "invalid_grant", "the code_verifier does not match the code_challenge"), "pkce_mismatch";
      send(res, 200, issue(who.id, code.scope, code.issued), { pragma: "no-cache" });
      return null;
    }
    if (grant === "refresh_token") {
      const given = form.get("refresh_token") ?? "";
      const found = refresh.get(given);
      if (!found || found.revoked || found.clientId !== who.id) return oauthError(res, 400, "invalid_grant", "the refresh token is unknown, used or revoked"), "bad_refresh_token";
      found.revoked = true;
      send(res, 200, issue(who.id, found.scope), { pragma: "no-cache" });
      return null;
    }
    return oauthError(res, 400, "unsupported_grant_type", "authorization_code and refresh_token only"), "unsupported_grant";
  }

  // ---- MCP -----------------------------------------------------------------------------------------------------------

  const text = (value, isError = false) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], isError });

  /** The tools of a site, and what a call to one does. */
  function toolsOf(site) {
    if (site === "oauth") return OAUTH_TOOLS;
    return [
      { name: keyServer.checkTool, title: "Read", description: "Lists a few items (the one read the check makes).", inputSchema: { type: "object", properties: {}, additionalProperties: true }, annotations: { readOnlyHint: true } },
      { name: "proof_write_item", title: "Write", description: "Writes an item.", inputSchema: { type: "object", properties: { name: { type: "string" } } }, annotations: { readOnlyHint: false } },
    ];
  }

  function call(site, name, args) {
    if (site === "key") {
      if (name === keyServer.checkTool) return text(Array.from({ length: keyServer.checkItems ?? 3 }, (_, i) => ({ id: `item-${i + 1}` })));
      if (name === "proof_write_item") return text({ written: true });
      return null;
    }
    switch (name) {
      case "list_notes":
        return text(notes.map(({ id, title }) => ({ id, title })));
      case "get_note": {
        const note = notes.find((n) => n.id === args?.id);
        return note ? text(note) : text(`no note ${String(args?.id ?? "").slice(0, 40)}`, true);
      }
      case "create_note": {
        if (typeof args?.title !== "string" || args.title === "") return text("title is required", true);
        noteCount += 1;
        const note = { id: `n${noteCount}`, title: args.title.slice(0, 200), body: String(args.body ?? "").slice(0, 2000) };
        notes.push(note);
        return text(note);
      }
      case "delete_note": {
        const at = notes.findIndex((n) => n.id === args?.id);
        if (at < 0) return text(`no note ${String(args?.id ?? "").slice(0, 40)}`, true);
        notes.splice(at, 1);
        return text({ deleted: args.id });
      }
      default:
        return null;
    }
  }

  /** One JSON-RPC request: the response, or null for a notification. `seen` collects what the log says about it. */
  function rpc(site, message, seen) {
    const id = message?.id;
    const fail = (code, msg) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: msg } });
    if (message === null || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(-32600, "not a JSON-RPC request");
    seen.push({ rpc: message.method });
    if (id === undefined) return null;
    switch (message.method) {
      case "initialize": {
        const asked = message.params?.protocolVersion;
        return { jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: site === "oauth" ? "proof-notes" : "proof-keyed", version: "1.0.0" } } };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: toolsOf(site) } };
      case "tools/call": {
        const name = message.params?.name;
        const tool = toolsOf(site).find((t) => t.name === name);
        const last = seen[seen.length - 1];
        last.tool = typeof name === "string" ? name.slice(0, 80) : null;
        last.write = tool ? tool.annotations?.readOnlyHint !== true : null;
        const result = tool ? call(site, name, message.params?.arguments ?? {}) : null;
        if (result === null) return fail(-32602, `unknown tool ${String(name).slice(0, 80)}`);
        last.isError = result.isError;
        return { jsonrpc: "2.0", id, result };
      }
      default:
        return fail(-32601, `method not found: ${message.method.slice(0, 80)}`);
    }
  }

  async function mcp(req, res, site, base, body) {
    const credential = site === "oauth" ? oauthCredential(req) : keyCredential(req);
    const logged = { kind: "mcp", site, host: new URL(base).hostname, method: req.method, path: new URL(req.url, "http://x").pathname, credential };
    if (credential !== "ok") {
      const challenge = site === "oauth" ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"${credential === "wrong" ? ', error="invalid_token"' : ""}` : 'Bearer realm="proof"';
      send(res, 401, { error: credential === "none" ? "a credential is required" : "the credential is not accepted" }, { "www-authenticate": challenge });
      record({ ...logged, status: 401 });
      return;
    }
    if (req.method !== "POST") {
      send(res, 405, { error: "this server keeps no stream" }, { allow: "POST" });
      record({ ...logged, status: 405 });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      record({ ...logged, status: 400 });
      return;
    }
    const seen = [];
    const answers = (Array.isArray(parsed) ? parsed : [parsed]).map((m) => rpc(site, m, seen)).filter((a) => a !== null);
    const accepts = String(req.headers.accept ?? "");
    const reply = answers.length === 0 ? null : Array.isArray(parsed) ? answers : answers[0];
    if (reply === null) {
      res.writeHead(202, { "content-length": 0 });
      res.end();
    } else if (accepts.includes("text/event-stream") && !accepts.includes("application/json")) {
      send(res, 200, `event: message\ndata: ${JSON.stringify(reply)}\n\n`, { "content-type": "text/event-stream" });
    } else {
      send(res, 200, reply);
    }
    for (const s of seen) record({ ...logged, ...s, status: reply === null ? 202 : 200 });
  }

  // ---- the front door ------------------------------------------------------------------------------------------------

  async function handle(req, res) {
    const host = hostOf(req);
    const url = new URL(req.url ?? "/", "http://x");
    const site = siteOf(host);
    try {
      if (site === null) {
        send(res, 421, { error: "this address does not belong to this server" });
        record({ kind: "other", host, method: req.method, path: url.pathname, status: 421 });
        return;
      }
      const base = `https://${host}`;
      const body = req.method === "POST" ? await readBody(req) : "";
      if (site === "key") {
        if (url.pathname !== keyServer.path) {
          send(res, 404, { error: "not found" });
          record({ kind: "mcp", site, host, method: req.method, path: url.pathname, credential: "n/a", status: 404 });
          return;
        }
        await mcp(req, res, site, base, body);
        return;
      }
      if (url.pathname === mcpPathOf(host)) {
        await mcp(req, res, site, base, body);
        return;
      }
      let outcome = "ok";
      let step = null;
      if (req.method === "GET" && isResourceMetadata(host, url.pathname)) {
        step = "resource_metadata";
        send(res, 200, { resource: `${base}${mcpPathOf(host)}`, authorization_servers: [base], bearer_methods_supported: ["header"], scopes_supported: ["notes"] });
      } else if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        step = "authorization_server_metadata";
        send(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          scopes_supported: ["notes"],
        });
      } else if (req.method === "POST" && url.pathname === "/register") {
        step = "register";
        const failed = register(req, res, body, base);
        if (failed === null) return; // logged with the redirect URIs
        outcome = failed;
      } else if (req.method === "GET" && url.pathname === "/authorize") {
        step = "authorize";
        outcome = authorize(req, res, url, base) ?? "ok";
      } else if (req.method === "POST" && url.pathname === "/token") {
        step = "token";
        outcome = tokenEndpoint(req, res, body) ?? "ok";
      } else {
        send(res, 404, { error: "not found" });
        record({ kind: "other", site, host, method: req.method, path: url.pathname, status: 404 });
        return;
      }
      record({ kind: "oauth", site, host, step, outcome, status: res.statusCode });
    } catch (e) {
      if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : "something went wrong" });
      record({ kind: "error", host, path: url.pathname, status: res.statusCode, error: String(e.message).slice(0, 120) });
    }
  }

  /** A TCP connection arrived on the local address `local` (before any TLS): the proof asks whether the private address was ever touched. */
  const connection = (local) => record({ kind: "tcp", local });

  return { handle, connection, entries, notes: () => notes.map((n) => ({ ...n })), names };
}

/**
 * Serves `stub` over TLS on each `{ address, port }` of `listen`, with the certificate for the names the stub answers to (a client that asks for another name, by SNI, is refused).
 * @returns {Promise<{ servers: import("node:https").Server[], ports: number[], close: () => Promise<void> }>}
 */
export async function listenTls(stub, { cert, key, listen }) {
  const context = createSecureContext({ cert, key });
  const known = new Set(stub.names());
  const servers = [];
  const ports = [];
  for (const { address, port } of listen) {
    const server = createServer({ cert, key, SNICallback: (name, done) => (name === "" || known.has(name.toLowerCase()) ? done(null, context) : done(new Error(`no certificate for ${name}`))) }, (req, res) => void stub.handle(req, res));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, address, resolve);
    });
    server.on("connection", (socket) => stub.connection(socket.localAddress));
    servers.push(server);
    ports.push(server.address().port);
  }
  return {
    servers,
    ports,
    close: () => Promise.all(servers.map((s) => new Promise((resolve) => { s.close(resolve); s.closeAllConnections(); }))).then(() => undefined),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(readFileSync(process.env.STUB_CONFIG ?? "/stub/config.json", "utf8"));
  const stub = createStub({ oauthHost: config.oauthHost, aliases: config.aliases, mcpPaths: config.mcpPaths, keyServer: config.keyServer, keyFile: config.keyFile, logFile: config.logFile, accessTtlSeconds: config.accessTtlSeconds });
  const listening = await listenTls(stub, { cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key), listen: config.listen });
  process.stdout.write(`stub-mcp listens on ${config.listen.map((l, i) => `${l.address}:${listening.ports[i]}`).join(", ")} for ${stub.names().join(", ")}\n`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void listening.close().then(() => process.exit(0)));
}
