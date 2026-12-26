// The connect service's requests (docs/develop/servers/connect.md): where every tenant's sign-ins with Vera's own apps end, at one return address.
//
// A tenant asks for a sign-in (`POST /v1/start`), its person's browser opens it here (`GET /start`), the provider sends it back here (`GET /callback`) and
// from here to the tenant's own callback, which trades the code by asking (`POST /v1/token`). The client secret is read here and leaves only towards the
// provider; the tokens go back in the answer to the tenant that asked and are kept and logged nowhere.
//
// What holds it:
//   - the tenant authenticates each call with the head's signed identity (audience `connect`), checked with that tenant's public keys alone;
//   - the state is signed here, names tenant, person, server and provider, ends in ten minutes, is bound to the first browser that opens it and is traded once;
//   - the return addresses are built here from the tenant's registered address: a tenant names a server, never a return address or a provider endpoint;
//   - a sign-in starts, is traded and is renewed only for a server at an address listed for the app: the tokens reach no other;
//   - a refresh token is handed out tagged for its tenant and person, and renewed for no other.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { claimedTenant, IDENTITY_HEADER, verifyIdentity } from "../../secrets/identity.mjs";
import { readKeyring } from "../../secrets/identity-key.mjs";

export const AUDIENCE = "connect";
export const SIGN_IN_MS = 10 * 60_000;
const BODY_BYTES = 32 * 1024;
const PROVIDER_MS = 15_000;
/** The name of a provider or a server, as a tenant file names one. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDER_CODE = /^[a-z0-9_.-]{1,64}$/;
const SCOPE = /^[\x20-\x7e]{0,4096}$/;
/** What of a provider's token answer the tenant is given. */
const TOKEN_FIELDS = ["access_token", "token_type", "expires_in", "scope", "id_token"];

const hmac = (key, value) => createHmac("sha256", key).update(value).digest("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const same = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};
const trimmed = (url) => url.replace(/\/+$/, "");

/** An answer that ends a request: `error` is a short code, the only thing the log and the caller are told. */
class Refusal extends Error {
  constructor(status, error, reason = error) {
    super(reason);
    this.status = status;
    this.error = error;
    this.reason = reason;
  }
}
const refuse = (status, error, reason) => {
  throw new Refusal(status, error, reason);
};

function send(res, status, body, headers = {}) {
  const page = typeof body === "string";
  res.writeHead(status, {
    "content-type": page ? "text/plain; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(page ? body : JSON.stringify(body));
}

async function jsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_BYTES) refuse(413, "bad_request", "body too large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // Refused below.
  }
  return refuse(400, "bad_request", "not a JSON object");
}

const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
};
const cookieName = (nonce) => `__Host-vc-${nonce}`;
const cookie = (nonce, value, maxAge) => `${cookieName(nonce)}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

/**
 * @param {object} deps
 * @param {() => import("./config.mjs").ConnectConfig} deps.config - read at each request, so a tenant or a provider added applies without a restart.
 * @param {string} deps.key - the service's own secret: states, PKCE verifiers and refresh tags are derived from it.
 * @param {ReturnType<typeof import("./flows.mjs").createFlowStore>} deps.store
 * @param {() => number} [deps.now]
 * @param {typeof fetch} [deps.fetch] - the providers'.
 * @param {(event: object) => void} [deps.log] - given names and short codes, never a state, a code or a token.
 */
export function createConnect({ config, key, store, now = Date.now, fetch: request = fetch, log = () => {} }) {
  const stateKey = hmac(key, "state");
  const refreshKey = hmac(key, "refresh");
  const pkceKey = hmac(key, "pkce");

  const provider = (name) => (typeof name === "string" && Object.hasOwn(config().providers, name) ? config().providers[name] : refuse(400, "unknown_provider"));
  const redirectUri = () => `${trimmed(config().publicUrl)}/callback`;
  /** `serverUrl`, the address the head will send the tokens to, must be one the app's are for. */
  const allowedServer = (app, serverUrl) => {
    if (typeof serverUrl !== "string" || !URL.canParse(serverUrl) || !app.servers.includes(new URL(serverUrl).href)) refuse(403, "server_not_allowed");
  };
  /** Derived and never stored: the same state always gives the same verifier, and only this service can. */
  const verifierOf = (nonce) => hmac(pkceKey, nonce);

  const signState = (claims) => {
    const body = `c1.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
    return `${body}.${hmac(stateKey, body)}`;
  };
  /** The claims of a state this service signed, still in time. */
  function openState(state) {
    const parts = typeof state === "string" && state.length <= 2048 ? state.split(".") : [];
    if (parts.length !== 3 || parts[0] !== "c1" || !same(parts[2], hmac(stateKey, `${parts[0]}.${parts[1]}`))) refuse(403, "sign_in_refused", "forged_state");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (claims.e <= now()) refuse(403, "sign_in_refused", "expired_state");
    return claims;
  }

  /** Who is calling: the tenant and the person its head signed, checked with that tenant's keys alone. */
  function caller(req) {
    const value = req.headers[IDENTITY_HEADER];
    const id = claimedTenant(value);
    const tenant = id && Object.hasOwn(config().tenants, id) ? config().tenants[id] : null;
    const ring = tenant && readKeyring(tenant.keyring);
    if (!ring) refuse(401, "not_authenticated", tenant ? "no_keyring" : "unknown_tenant");
    const checked = verifyIdentity(value, { tenant: id, keys: ring.keys, shared: null }, { now: now(), aud: AUDIENCE });
    if (!checked.ok) refuse(401, "not_authenticated", checked.reason);
    return { tenant: id, userId: checked.identity.userId };
  }

  const refreshTag = (who, name, raw) => hmac(refreshKey, JSON.stringify([who.tenant, who.userId, name, raw]));
  /** The provider's refresh token in a value this service handed to this tenant and person, or a refusal that reads as a dead grant. */
  function openRefresh(who, name, value) {
    const found = typeof value === "string" ? /^vc1\.([A-Za-z0-9_-]{43})\.([^]+)$/.exec(value) : null;
    if (!found || !same(found[1], refreshTag(who, name, found[2]))) refuse(400, "invalid_grant", "refresh_token_not_theirs");
    return found[2];
  }

  /** One call to a provider's token or revocation endpoint, with the app's credentials. */
  async function call(app, url, params) {
    const form = new URLSearchParams(params);
    const headers = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
    const secret = readFileSync(app.clientSecretFile, "utf8").trim();
    if (app.tokenAuth === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(app.clientId)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    } else {
      form.set("client_id", app.clientId);
      form.set("client_secret", secret);
    }
    let res;
    try {
      res = await request(url, { method: "POST", headers, body: form.toString(), redirect: "error", signal: AbortSignal.timeout(PROVIDER_MS) });
    } catch (error) {
      refuse(503, "provider_unavailable", `provider_unreached:${error.name}`);
    }
    const body = await res.json().catch(() => null);
    if (res.status === 408 || res.status === 429 || res.status >= 500) refuse(503, "provider_unavailable", `provider_${res.status}`);
    return { res, body };
  }

  /** The tokens of one grant, the refresh token tagged for who asked. Some providers refuse with a 200. */
  async function grant(who, name, params) {
    const app = provider(name);
    const { res, body } = await call(app, app.tokenUrl, params);
    if (!res.ok || typeof body?.access_token !== "string") {
      const code = typeof body?.error === "string" && PROVIDER_CODE.test(body.error) ? body.error : "provider_refused";
      // The app itself is refused: ours to fix, and nothing the tenant should forget a sign-in over.
      if (code === "invalid_client") refuse(502, "app_refused", "provider_refused_app");
      refuse(400, code);
    }
    const tokens = Object.fromEntries(TOKEN_FIELDS.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]));
    tokens.token_type ??= "Bearer";
    if (typeof body.refresh_token === "string") tokens.refresh_token = `vc1.${refreshTag(who, name, body.refresh_token)}.${body.refresh_token}`;
    return tokens;
  }

  async function start(req, res) {
    const who = caller(req);
    const { provider: name, server, server_url: serverUrl, scope } = await jsonBody(req);
    const app = provider(name);
    if (typeof server !== "string" || !NAME.test(server)) refuse(400, "bad_request", "no server");
    allowedServer(app, serverUrl);
    if (scope !== undefined && (typeof scope !== "string" || !SCOPE.test(scope))) refuse(400, "bad_request", "bad scope");
    const allowed = app.scopes.split(/[\s,]+/);
    if (scope && !scope.split(/[\s,]+/).every((each) => each === "" || allowed.includes(each))) refuse(400, "bad_request", "scope_not_allowed");
    const nonce = randomBytes(16).toString("base64url");
    const state = signState({ t: who.tenant, u: who.userId, s: server, p: name, n: nonce, e: now() + SIGN_IN_MS, ...(scope ? { c: scope } : {}) });
    log({ event: "start", tenant: who.tenant, provider: name });
    send(res, 200, { url: `${trimmed(config().publicUrl)}/start?state=${state}`, state });
  }

  /** The person's browser, on its way to the provider. The first browser to come is the only one the sign-in can end in. */
  function open(req, res, query) {
    const claims = openState(query.get("state"));
    const app = provider(claims.p);
    const held = store.get(claims.n);
    let binding = cookieOf(req, cookieName(claims.n));
    if (held) {
      if (held.returned) refuse(403, "sign_in_refused", "used_state");
      if (!binding || !same(held.browser, sha256(binding))) refuse(403, "sign_in_refused", "another_browser");
    } else {
      binding = randomBytes(32).toString("base64url");
      store.put(claims.n, { expiresAt: claims.e, browser: sha256(binding) });
    }
    const url = new URL(app.authorizationUrl);
    for (const [name, value] of Object.entries(app.params ?? {})) url.searchParams.set(name, value);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", app.clientId);
    url.searchParams.set("redirect_uri", redirectUri());
    url.searchParams.set("state", query.get("state"));
    url.searchParams.set("scope", claims.c ?? app.scopes);
    if (app.pkce) {
      url.searchParams.set("code_challenge", sha256(verifierOf(claims.n)));
      url.searchParams.set("code_challenge_method", "S256");
    }
    send(res, 302, "", { location: url.href, "set-cookie": cookie(claims.n, binding, Math.ceil((claims.e - now()) / 1000)) });
  }

  /** The provider's answer, at the one return address, sent on to the tenant's own callback. */
  function returned(req, res, query) {
    const state = query.get("state");
    const claims = openState(state);
    const tenant = Object.hasOwn(config().tenants, claims.t) ? config().tenants[claims.t] : refuse(403, "sign_in_refused", "unknown_tenant");
    const held = store.get(claims.n);
    const binding = cookieOf(req, cookieName(claims.n));
    if (!held || !binding || !same(held.browser, sha256(binding))) refuse(403, "sign_in_refused", "another_browser");
    if (held.returned) refuse(403, "sign_in_refused", "used_state");
    const code = query.get("code");
    const failed = query.get("error") ?? (code ? null : "missing_code");
    const back = new URL(`${trimmed(tenant.url)}/api/mcp/${encodeURIComponent(claims.s)}/oauth/callback`);
    back.searchParams.set("state", state);
    if (failed) back.searchParams.set("error", PROVIDER_CODE.test(failed) ? failed : "provider_refused");
    else back.searchParams.set("code", code);
    store.put(claims.n, { ...held, returned: true, ...(failed ? { used: true } : { code: sha256(code) }) });
    log({ event: "return", tenant: claims.t, provider: claims.p, ...(failed ? { refused: true } : {}) });
    send(res, 302, "", { location: back.href, "set-cookie": cookie(claims.n, "", 0) });
  }

  async function token(req, res) {
    const who = caller(req);
    const body = await jsonBody(req);
    if (body.grant_type === "refresh_token") {
      allowedServer(provider(body.provider), body.server_url);
      // No scope: a renewal keeps what was granted (RFC 6749 §6), and some providers refuse one that names it.
      const tokens = await grant(who, body.provider, { grant_type: "refresh_token", refresh_token: openRefresh(who, body.provider, body.refresh_token) });
      log({ event: "refresh", tenant: who.tenant, provider: body.provider });
      return send(res, 200, tokens);
    }
    if (body.grant_type !== "authorization_code") refuse(400, "bad_request", "unknown grant type");
    const claims = openState(body.state);
    if (claims.t !== who.tenant) refuse(403, "sign_in_refused", "another_tenant");
    if (claims.u !== who.userId) refuse(403, "sign_in_refused", "another_person");
    const held = store.get(claims.n);
    if (held?.used) refuse(403, "sign_in_refused", "used_state");
    if (typeof body.code !== "string" || !held?.code || !same(held.code, sha256(body.code))) refuse(403, "sign_in_refused", "code_not_returned_here");
    const app = provider(claims.p);
    allowedServer(app, body.server_url);
    // Marked before the provider is asked, with nothing awaited since the check: two askers cannot both pass.
    store.put(claims.n, { ...held, used: true });
    const tokens = await grant(who, claims.p, { grant_type: "authorization_code", code: body.code, redirect_uri: redirectUri(), ...(app.pkce ? { code_verifier: verifierOf(claims.n) } : {}) });
    log({ event: "token", tenant: who.tenant, provider: claims.p });
    return send(res, 200, tokens);
  }

  async function revoke(req, res) {
    const who = caller(req);
    const body = await jsonBody(req);
    const app = provider(body.provider);
    const hint = body.token_type_hint === "refresh_token" ? "refresh_token" : "access_token";
    if (typeof body.token !== "string" || body.token === "") refuse(400, "bad_request", "no token");
    const value = hint === "refresh_token" ? openRefresh(who, body.provider, body.token) : body.token;
    if (!app.revocationUrl) return send(res, 200, { revoked: false });
    const { res: answer } = await call(app, app.revocationUrl, { token: value, token_type_hint: hint });
    if (!answer.ok) refuse(400, "provider_refused", `revocation_${answer.status}`);
    log({ event: "revoke", tenant: who.tenant, provider: body.provider });
    return send(res, 200, { revoked: true });
  }

  const ROUTES = { "GET /start": open, "GET /callback": returned, "POST /v1/start": start, "POST /v1/token": token, "POST /v1/revoke": revoke, "GET /health": (req, res) => send(res, 200, { ok: true }) };

  return async function handle(req, res) {
    let path = "";
    try {
      const url = new URL(req.url, "http://connect");
      path = url.pathname;
      const route = ROUTES[`${req.method} ${path}`];
      if (!route) return send(res, 404, { error: "not_found" });
      await route(req, res, url.searchParams);
    } catch (error) {
      const known = error instanceof Refusal;
      // The path carries no query: a state or a code in an address never reaches the log. An unknown error's message may quote one, so its name alone.
      log({ event: "refused", path, reason: known ? error.reason : `internal:${error.name}` });
      if (res.headersSent) return res.destroy();
      const status = known ? error.status : 500;
      const code = known ? error.error : "server_error";
      // The two addresses a browser opens answer with words, the calls with a code.
      if (path === "/start" || path === "/callback") return send(res, status, "This sign-in cannot be finished: it was already used, took too long, or was started in another browser. Close this page and connect again from Vera.\n");
      return send(res, status, { error: code });
    }
  };
}
