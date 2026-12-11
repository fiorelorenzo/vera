// LOR-800: the stand-in for Google that the Google wizard proof (`packages/install/google-proof.mjs`) runs inside its Docker-in-Docker host. Plain node, no dependency: it runs from the
// services image the proof builds, and from a test with a real HTTPS client.
//
// It answers for the three names the Google Workspace MCP server (workspace-mcp 1.28.0, `ghcr.io/taylorwilsdon/google_workspace_mcp`) calls, behind one certificate of a throwaway CA:
//
//   accounts.google.com      GET  /o/oauth2/auth             the consent page, with nobody to click: it signs in as the account `login_hint` names (an unknown hint signs in `defaultAccount`, as
//                                                            Google's chooser would be answered by a person) and redirects to the redirect address with `code` and `state`. An account marked `deny` answers
//                                                            `error=access_denied`. A client the stub does not know, or a redirect address that is not `http://localhost` / `127.0.0.1` (a Desktop app's only
//                                                            redirect), is answered 400 and never redirected to (RFC 6749 4.1.2.1)
//   oauth2.googleapis.com    POST /token                     `authorization_code` and `refresh_token`. STRICT: the client id and secret of one of the clients the run made (in the body or as Basic), a
//                                                            code that is single use, a minute old at most, bound to its client, its redirect address and its PKCE challenge, and a `code_verifier` whose
//                                                            S256 is that challenge. A failed attempt burns the code. Google's own error words (`invalid_client`, `invalid_grant`)
//   www.googleapis.com       GET  /oauth2/v2/userinfo        the account behind the bearer
//                            GET  /calendar/v3/users/me/calendarList   what `list_calendars` calls: the calendars of the account behind the bearer
//
// Every request is written to the log, one JSON line: what was asked, which client (by its label, never its id), which account, which credential class (`none`, `wrong`, `ok`). Never a token, a
// code, a verifier, a state, a client secret. The double has to SEE those to judge them, so it also writes them to `secretsFile` (a file of its own, away from the log): the proof reads it
// afterwards to know which strings to look for in the installation, and to see that the Google side received what the installation says it sent.
//
// This is the double of the proof, not a product file.
import { createServer } from "node:https";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createSecureContext } from "node:tls";

export const AUTH_HOST = "accounts.google.com";
export const TOKEN_HOST = "oauth2.googleapis.com";
export const API_HOST = "www.googleapis.com";
export const GOOGLE_NAMES = [AUTH_HOST, TOKEN_HOST, API_HOST];

const CODE_TTL_MS = 60_000;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9\-_]{43}$/;
const MAX_BODY = 64 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const sha256 = (text) => createHash("sha256").update(text).digest();
const same = (given, expected) => {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(String(expected ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
};
const lower = (text) => String(text ?? "").trim().toLowerCase();
const hostOf = (req) => lower(String(req.headers.host ?? "").replace(/:\d+$/, ""));

/** The redirect addresses a Desktop app may use: `http` on a loopback name, any port and path, no fragment. */
export function redirectProblem(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return "is not an absolute address";
  }
  if (url.hash !== "") return "has a fragment";
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) return "is not http on a loopback name (a Desktop app's only redirect)";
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

/** The calendars of an account the stub lists: its primary one (named by its address, as Google's is) and one more that says whose it is. */
export const defaultCalendars = (email) => [
  { kind: "calendar#calendarListEntry", id: email, summary: email, primary: true, accessRole: "owner", timeZone: "Europe/Rome", selected: true },
  { kind: "calendar#calendarListEntry", id: `stub-${email.split("@")[0]}@group.calendar.google.com`, summary: `Stub calendar of ${email.split("@")[0]}`, accessRole: "owner", timeZone: "Europe/Rome" },
];

/**
 * @param {{
 *   clients: Array<{ label: string, id: string, secret: string }> | (() => Array<{ label: string, id: string, secret: string }>),
 *   accounts: Array<{ email: string, name?: string, deny?: boolean, calendars?: object[] }>,
 *   defaultAccount?: string,
 *   logFile?: string, secretsFile?: string, onLog?: (entry: object) => void,
 *   accessTtlSeconds?: number, now?: () => number,
 * }} config `clients` may be a function, read at each request (the proof makes the client files after the stub started).
 */
export function createGoogleStub({ clients, accounts, defaultAccount, logFile, secretsFile, onLog, accessTtlSeconds = 3600, now = Date.now }) {
  const entries = [];
  for (const file of [logFile, secretsFile]) if (file) mkdirSync(dirname(file), { recursive: true });
  const record = (entry) => {
    const line = { at: new Date(now()).toISOString(), ...entry };
    entries.push(line);
    if (logFile) appendFileSync(logFile, `${JSON.stringify(line)}\n`);
    onLog?.(line);
  };
  /** What the stub saw and a person of the proof must be able to look for elsewhere: never in the log. */
  const seenSecret = (entry) => {
    if (secretsFile) appendFileSync(secretsFile, `${JSON.stringify(entry)}\n`);
  };

  const clientList = () => (typeof clients === "function" ? clients() : clients);
  const clientById = (id) => clientList().find((c) => c.id === id) ?? null;
  const accountByEmail = (email) => accounts.find((a) => lower(a.email) === lower(email)) ?? null;
  const fallback = accountByEmail(defaultAccount ?? accounts[0]?.email);

  const codes = new Map();
  const access = new Map();
  const refresh = new Map();

  const send = (res, status, body, headers = {}) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
    res.end(text);
  };
  const tokenError = (res, status, error, description) => send(res, status, { error, error_description: description });
  const page = (res, status, title) => send(res, status, `<!doctype html><title>${title}</title><h1>${title}</h1>`);

  const bearerOf = (req) => /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? null;
  /** `none`, `wrong` (not a live access token) or `ok`; with the account behind an `ok` one. */
  const credentialOf = (req) => {
    const given = bearerOf(req);
    if (given === null) return { credential: "none", account: null };
    const found = access.get(given);
    return found && found.exp > now() ? { credential: "ok", account: found.email } : { credential: "wrong", account: null };
  };

  // ---- accounts.google.com ---------------------------------------------------------------------------------------------

  function authorize(res, url) {
    const q = url.searchParams;
    const client = clientById(q.get("client_id"));
    const redirect = q.get("redirect_uri") ?? "";
    if (client === null) {
      page(res, 400, "Error 401: invalid_client");
      return { outcome: "unknown_client" };
    }
    const problem = redirectProblem(redirect);
    if (problem !== null) {
      page(res, 400, "Error 400: redirect_uri_mismatch");
      return { client: client.label, outcome: "redirect_uri_mismatch", detail: problem };
    }
    const state = q.get("state");
    const back = (error, description) => {
      const target = new URL(redirect);
      target.searchParams.set("error", error);
      if (description) target.searchParams.set("error_description", description);
      if (state) target.searchParams.set("state", state);
      send(res, 302, "", { location: target.toString() });
      return { client: client.label, outcome: error };
    };
    if (q.get("response_type") !== "code") return back("unsupported_response_type");
    if (!state) return back("invalid_request", "state is required");
    if (!CHALLENGE.test(q.get("code_challenge") ?? "") || q.get("code_challenge_method") !== "S256") return back("invalid_request", "code_challenge with code_challenge_method S256 is required");
    const scope = (q.get("scope") ?? "").split(/\s+/).filter(Boolean);
    if (scope.length === 0) return back("invalid_scope");
    const hint = q.get("login_hint");
    const account = (hint ? accountByEmail(hint) : null) ?? fallback;
    if (account === null) return back("access_denied");
    if (account.deny) return { ...back("access_denied"), account: account.email };
    const code = `4/0A${randomBytes(30).toString("base64url")}`;
    codes.set(code, { clientId: client.id, label: client.label, redirect, challenge: q.get("code_challenge"), scope, email: account.email, offline: q.get("access_type") === "offline", exp: now() + CODE_TTL_MS });
    const target = new URL(redirect);
    target.searchParams.set("state", state);
    target.searchParams.set("code", code);
    target.searchParams.set("scope", scope.join(" "));
    send(res, 302, "", { location: target.toString() });
    seenSecret({ kind: "authorize", client: client.label, state, challenge: q.get("code_challenge"), code });
    return { client: client.label, outcome: "ok", account: account.email, pkce: "S256", hint: hint ? (accountByEmail(hint) ? "known" : "unknown") : "none", redirectPort: Number(new URL(redirect).port) || null, scopes: scope.length };
  }

  // ---- oauth2.googleapis.com -------------------------------------------------------------------------------------------

  /** The client the token request authenticates as (body or Basic), or null. */
  function authenticate(req, form) {
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    let method = "body";
    const basic = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
    if (basic) {
      const [user, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":");
      id = decodeURIComponent(user);
      secret = decodeURIComponent(rest.join(":"));
      method = "basic";
    }
    const client = id ? clientById(id) : null;
    if (client === null || !same(secret, client.secret)) return { client: null, method };
    return { client, method, secret };
  }

  function issue(email, scope, clientId, withRefresh, existingRefresh) {
    const accessToken = `ya29.${randomBytes(30).toString("base64url")}`;
    access.set(accessToken, { email, scope, clientId, exp: now() + accessTtlSeconds * 1000 });
    const body = { access_token: accessToken, expires_in: accessTtlSeconds, scope: scope.join(" "), token_type: "Bearer" };
    let refreshToken = existingRefresh;
    if (withRefresh) {
      refreshToken = `1//0${randomBytes(40).toString("base64url")}`;
      refresh.set(refreshToken, { email, scope, clientId });
      body.refresh_token = refreshToken;
    }
    seenSecret({ kind: "issued", accessToken, refreshToken: refreshToken ?? null });
    return body;
  }

  function token(res, req, bodyText) {
    const form = new URLSearchParams(bodyText);
    const grant = form.get("grant_type");
    const { client, method, secret } = authenticate(req, form);
    if (client === null) {
      tokenError(res, 401, "invalid_client", "Unauthorized");
      return { grant, outcome: "invalid_client", authMethod: method };
    }
    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const held = codes.get(code);
      codes.delete(code); // single use, and a failed attempt burns it
      if (!held) {
        tokenError(res, 400, "invalid_grant", "Malformed auth code.");
        return { grant, client: client.label, outcome: "unknown_code", authMethod: method };
      }
      if (held.exp <= now()) {
        tokenError(res, 400, "invalid_grant", "Bad Request");
        return { grant, client: client.label, outcome: "expired_code", authMethod: method };
      }
      if (held.clientId !== client.id) {
        tokenError(res, 400, "invalid_grant", "Bad Request");
        return { grant, client: client.label, outcome: "code_of_another_client", authMethod: method };
      }
      if (form.get("redirect_uri") !== held.redirect) {
        tokenError(res, 400, "invalid_grant", "Bad Request");
        return { grant, client: client.label, outcome: "redirect_uri_mismatch", authMethod: method };
      }
      const verifier = form.get("code_verifier");
      if (!verifier) {
        tokenError(res, 400, "invalid_grant", "Missing code verifier.");
        return { grant, client: client.label, outcome: "no_verifier", pkce: "missing", authMethod: method };
      }
      if (!VERIFIER.test(verifier) || !same(sha256(verifier).toString("base64url"), held.challenge)) {
        tokenError(res, 400, "invalid_grant", "Bad Request");
        return { grant, client: client.label, outcome: "bad_verifier", pkce: "mismatch", authMethod: method };
      }
      const body = issue(held.email, held.scope, client.id, true);
      send(res, 200, body);
      seenSecret({ kind: "exchange", client: client.label, code, verifier, clientSecret: secret });
      return { grant, client: client.label, outcome: "ok", account: held.email, pkce: "verified", authMethod: method };
    }
    if (grant === "refresh_token") {
      const held = refresh.get(form.get("refresh_token") ?? "");
      if (!held || held.clientId !== client.id) {
        tokenError(res, 400, "invalid_grant", "Bad Request");
        return { grant, client: client.label, outcome: "bad_refresh_token", authMethod: method };
      }
      send(res, 200, issue(held.email, held.scope, client.id, false, form.get("refresh_token")));
      seenSecret({ kind: "refresh", client: client.label, clientSecret: secret });
      return { grant, client: client.label, outcome: "ok", account: held.email, authMethod: method };
    }
    tokenError(res, 400, "unsupported_grant_type", "Invalid grant_type");
    return { grant, client: client.label, outcome: "unsupported_grant_type", authMethod: method };
  }

  // ---- www.googleapis.com ----------------------------------------------------------------------------------------------

  const unauthenticated = (res) => send(res, 401, { error: { code: 401, message: "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.", status: "UNAUTHENTICATED" } });

  function api(res, req, url) {
    const who = credentialOf(req);
    const step = url.pathname === "/oauth2/v2/userinfo" ? "userinfo" : "calendarList";
    if (who.credential !== "ok") {
      unauthenticated(res);
      return { step, credential: who.credential };
    }
    const account = accountByEmail(who.account);
    if (step === "userinfo") {
      send(res, 200, { id: String(BigInt(`0x${createHash("sha256").update(account.email).digest("hex").slice(0, 14)}`)).padStart(21, "1"), email: account.email, verified_email: true, name: account.name ?? account.email.split("@")[0], picture: "https://www.googleapis.com/stub-avatar.png" });
    } else {
      const items = account.calendars ?? defaultCalendars(account.email);
      send(res, 200, { kind: "calendar#calendarList", etag: `"${randomBytes(6).toString("hex")}"`, nextSyncToken: randomBytes(8).toString("hex"), items });
    }
    return { step, credential: "ok", account: account.email, ...(step === "calendarList" ? { calendars: (account.calendars ?? defaultCalendars(account.email)).length } : {}) };
  }

  // ---- routing ------------------------------------------------------------------------------------------------------------

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "https://stub.invalid");
    const host = hostOf(req);
    try {
      let result;
      let kind = "google";
      if (host === AUTH_HOST && req.method === "GET" && (url.pathname === "/o/oauth2/auth" || url.pathname === "/o/oauth2/v2/auth")) {
        result = { step: "authorize", ...authorize(res, url) };
      } else if (host === TOKEN_HOST && req.method === "POST" && url.pathname === "/token") {
        result = { step: "token", ...token(res, req, await readBody(req)) };
      } else if (host === API_HOST && req.method === "GET" && (url.pathname === "/oauth2/v2/userinfo" || url.pathname === "/calendar/v3/users/me/calendarList")) {
        result = api(res, req, url);
      } else {
        send(res, 404, { error: { code: 404, message: "Not Found", status: "NOT_FOUND" } });
        kind = "other";
        result = { method: req.method, path: url.pathname };
      }
      record({ kind, host, ...(kind === "other" ? {} : { path: url.pathname }), ...result, status: res.statusCode });
    } catch (e) {
      if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : "something went wrong" });
      record({ kind: "error", host, path: url.pathname, status: res.statusCode, error: String(e.message).slice(0, 120) });
    }
  }

  /** A TCP connection arrived (before any TLS). */
  const connection = (local) => record({ kind: "tcp", local });

  return { handle, connection, entries, names: () => [...GOOGLE_NAMES] };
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
  const stub = createGoogleStub({
    clients: () => JSON.parse(readFileSync(config.clientsFile, "utf8")),
    accounts: config.accounts,
    defaultAccount: config.defaultAccount,
    logFile: config.logFile,
    secretsFile: config.secretsFile,
    accessTtlSeconds: config.accessTtlSeconds,
  });
  const listening = await listenTls(stub, { cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key), listen: config.listen });
  process.stdout.write(`stub-google listens on ${config.listen.map((l, i) => `${l.address}:${listening.ports[i]}`).join(", ")} for ${stub.names().join(", ")}\n`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void listening.close().then(() => process.exit(0)));
}
