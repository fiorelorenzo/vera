// A throwaway OpenID Connect provider for the company sign-in proof (`tools/oidc-proof.mjs`, docs/administer/sign-in.md, "Proving it"): the authorization code flow
// of a confidential client and nothing else. Node's own modules only, so the base image's node runs it with no install (`tools/oidc/serve.mjs`).
//
// It is not a provider to configure and it keeps no state worth the name. A person's "login page" is one query parameter: the authorization request
// carries `as=<identity>` (the proof appends it to the address the head redirected to, which is what a person's typing at a login page stands for), and the
// identity table decides what the tokens say. That keeps every assertion about the HEAD, whose strategy does everything else: the discovery
// document, the redirect, the state, the code exchange, the ID token's signature, issuer, audience and expiry, the userinfo call, the roster.
//
// What it checks, because a double that accepts anything proves nothing about the head: the client id and secret (basic or post), the exact
// redirect address, that a code is used once and only by the redirect it was issued for, and PKCE when the request carried a challenge.
import { createHash, createSign, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

const CODE_TTL_MS = 60_000;
const TOKEN_TTL_S = 3600;

const b64 = (value) => Buffer.from(value).toString("base64url");
const sameSecret = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readForm(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * @param {object} options
 * @param {string} options.clientId
 * @param {string} options.clientSecret
 * @param {string[]} options.redirectUris the only redirect addresses the client may use
 * @param {Record<string, { sub: string, email: string, email_verified?: boolean, name?: string, [claim: string]: unknown }>} options.identities by the `as` name
 * @param {string} [options.host] the address to listen on (default loopback)
 * @param {number} [options.port] 0 for any
 * @param {{ key: string | Buffer, cert: string | Buffer }} [options.tls] https when given
 * @param {string} [options.issuer] what the discovery document names as the issuer; default `<scheme>://127.0.0.1:<port>/realms/proof`
 * @param {() => number} [options.now] milliseconds, for a test of expiry
 * @returns {Promise<{ issuer: string, port: number, close: () => Promise<void> }>}
 */
export async function startIdpDouble({ clientId, clientSecret, redirectUris, identities, host = "127.0.0.1", port = 0, tls, issuer, now = Date.now }) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: b64(randomBytes(6)) };
  const codes = new Map();
  const tokens = new Map();
  const refreshTokens = new Map();
  let base = issuer; // known once the server listens when the caller did not pick it
  let prefix = "";

  const sign = (claims) => {
    const head = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid }))}.${b64(JSON.stringify(claims))}`;
    return `${head}.${createSign("RSA-SHA256").update(head).sign(privateKey, "base64url")}`;
  };
  const claimsOf = (identity) => ({ ...identity, email_verified: identity.email_verified ?? true });

  const clientAuthorized = (req, form) => {
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const [user, ...rest] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
      id = decodeURIComponent(user);
      secret = decodeURIComponent(rest.join(":"));
    }
    return id === clientId && secret !== null && sameSecret(secret, clientSecret);
  };

  function authorize(url, res) {
    const q = url.searchParams;
    const redirectUri = q.get("redirect_uri") ?? "";
    // Before any redirect: an address the client did not register is never redirected to.
    if (q.get("client_id") !== clientId || !redirectUris.includes(redirectUri)) {
      return json(res, 400, { error: "invalid_request", error_description: "unknown client or redirect address" });
    }
    const target = new URL(redirectUri);
    const state = q.get("state");
    const back = (params) => {
      for (const [key, value] of Object.entries({ ...params, state, iss: base })) if (value !== null && value !== undefined) target.searchParams.set(key, value);
      res.writeHead(302, { location: target.href, "cache-control": "no-store" });
      res.end();
    };
    if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type" });
    const identity = identities[q.get("as") ?? ""];
    if (!identity) return back({ error: "access_denied", error_description: "this identity does not exist at the provider" });
    const code = b64(randomBytes(18));
    codes.set(code, { identity, redirectUri, nonce: q.get("nonce"), challenge: q.get("code_challenge"), method: q.get("code_challenge_method"), expires: now() + CODE_TTL_MS });
    return back({ code });
  }

  async function token(req, res) {
    const form = await readForm(req);
    if (!clientAuthorized(req, form)) return json(res, 401, { error: "invalid_client" }, { "www-authenticate": "Basic" });
    if (form.get("grant_type") === "refresh_token") {
      const identity = refreshTokens.get(form.get("refresh_token") ?? "");
      // Like Entra, a refresh token that was used stays good: using it is not revoking it.
      // `disabled`, set on an identity while the double runs, is the account being suspended at the provider.
      if (!identity || identity.disabled) return json(res, 400, { error: "invalid_grant" });
      return issue(res, identity);
    }
    if (form.get("grant_type") !== "authorization_code") return json(res, 400, { error: "unsupported_grant_type" });
    const issued = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? ""); // a code is used once, whatever came of it
    if (!issued || issued.expires < now() || issued.redirectUri !== form.get("redirect_uri")) return json(res, 400, { error: "invalid_grant" });
    if (issued.challenge) {
      const verifier = form.get("code_verifier") ?? "";
      const expected = issued.method === "S256" ? createHash("sha256").update(verifier).digest("base64url") : verifier;
      if (!sameSecret(expected, issued.challenge)) return json(res, 400, { error: "invalid_grant", error_description: "PKCE verifier mismatch" });
    }
    if (issued.identity.disabled) return json(res, 400, { error: "invalid_grant" });
    return issue(res, issued.identity, issued.nonce);
  }

  function issue(res, identity, nonce) {
    const iat = Math.floor(now() / 1000);
    const accessToken = b64(randomBytes(24));
    const refreshToken = b64(randomBytes(24));
    tokens.set(accessToken, { identity, expires: now() + TOKEN_TTL_S * 1000 });
    refreshTokens.set(refreshToken, identity);
    const idToken = sign({ ...claimsOf(identity), iss: base, aud: clientId, iat, exp: iat + TOKEN_TTL_S, ...(nonce ? { nonce } : {}) });
    return json(res, 200, { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: TOKEN_TTL_S, id_token: idToken, scope: "openid profile email offline_access" });
  }

  function userinfo(req, res) {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const held = bearer ? tokens.get(bearer) : undefined;
    if (!held || held.expires < now()) return json(res, 401, { error: "invalid_token" }, { "www-authenticate": 'Bearer error="invalid_token"' });
    return json(res, 200, claimsOf(held.identity));
  }

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, "http://double.invalid");
      if (!url.pathname.startsWith(prefix)) return json(res, 404, { error: "not_found" });
      const route = `${req.method} ${url.pathname.slice(prefix.length) || "/"}`;
      switch (route) {
        case "GET /.well-known/openid-configuration":
          return json(res, 200, {
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            userinfo_endpoint: `${base}/userinfo`,
            jwks_uri: `${base}/jwks`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
            code_challenge_methods_supported: ["S256"],
            scopes_supported: ["openid", "profile", "email", "offline_access"],
            claims_supported: ["sub", "email", "email_verified", "name"],
            authorization_response_iss_parameter_supported: true,
          });
        case "GET /jwks":
          return json(res, 200, { keys: [jwk] });
        case "GET /authorize":
          return authorize(url, res);
        case "POST /token":
          return await token(req, res);
        case "GET /userinfo":
        case "POST /userinfo":
          return userinfo(req, res);
        default:
          return json(res, 404, { error: "not_found" });
      }
    } catch (error) {
      return json(res, 500, { error: "server_error", error_description: String(error?.message ?? error) });
    }
  };

  const server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  base = (issuer ?? `${tls ? "https" : "http"}://127.0.0.1:${actualPort}/realms/proof`).replace(/\/+$/, "");
  prefix = new URL(base).pathname.replace(/\/+$/, "");
  return {
    issuer: base,
    port: actualPort,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
