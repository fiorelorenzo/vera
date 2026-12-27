// How people sign in, as Settings shows it and as the owner tests it (docs/administer/sign-in.md, "From Settings"). The method is only shown: changing it is a command
// (it links accounts and deletes passwords). What Settings changes, the owner alone: the allowed domains, who may join and the OAuth client.
//
// A test of the sign-in runs the provider's authorization code flow with values that need not be saved, on the head's one registered redirect address, with a
// `state` marked `vera-test.` that the head hands here instead of to its own sign-in. It signs nobody in and makes no account or session: the whole of it is in
// this process's memory (the typed secret included, never written, never logged, never answered back) and ends as the result shown to the person who started
// it. A test is bound to the browser that started it (a random value only that browser holds, in a cookie the head sets), is used once and lasts minutes.
//
// A new OAuth client is saved only after a test passed with exactly its id and secret (`guard`), and every change of how people sign in is checked after it is
// applied and put back when the check fails (`settings.mjs`).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accessOf, normalizeEmail, ownerEmail, rosteredEmails } from "../../tenant/capabilities.mjs";
import { OIDC_CREDENTIAL_REFS, oidcIssuer } from "../../tenant/tenant.mjs";
import { UNSET_VALUE } from "../../install/secrets.mjs";
import { ChangeError } from "./changes.mjs";

export const TEST_STATE_PREFIX = "vera-test.";
/** How long a started test waits for the provider, and how long a passed one lets its values be saved. */
const WAITING_MS = 5 * 60_000;
const PASSED_MS = 15 * 60_000;
const TIMEOUT_MS = 10_000;
const [ID_REF, SECRET_REF] = OIDC_CREDENTIAL_REFS;

/** How the file lists an address that signed in, or null when it does not name it. */
export function listedAs(tenant, email) {
  if (email !== ownerEmail(tenant) && !rosteredEmails(tenant).includes(email)) return null;
  const { roles, kind } = accessOf(tenant, email);
  return { role: roles.join(", "), kind };
}

const random = () => randomBytes(32).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const same = (a, b) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const trimSlash = (value) => String(value ?? "").replace(/\/+$/, "");
const text = (value) => (typeof value === "string" && value !== "" ? value : null);
const oneLine = (value) => (typeof value === "string" ? value.replace(/\r?\n$/, "") : value);

/** The claims of an ID token. Its signature is not checked: it comes straight from the token endpoint over TLS (OpenID Connect Core 3.1.3.7), as the head's own sign-in takes it. */
function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {{ current: () => Promise<{ tenant: object|null }>, readSecret: (tenant: object, ref: string) => string|null, checkValue: (value: unknown) => string|null,
 *   can: Function, audit: { record(entry: object): void }, fetchFn?: typeof fetch, now?: () => number }} options
 */
export function createSignIn({ current, readSecret, checkValue, can, audit, fetchFn = fetch, now = Date.now }) {
  const digestKey = randomBytes(32);
  /** By the hash of the state: the tests waiting for the provider. */
  const waiting = new Map();
  /** By test id: what a finished test showed. */
  const results = new Map();
  /** By the owner's address: the client a test passed with, as a keyed digest. */
  const passed = new Map();

  const digest = (clientId, clientSecret) => createHmac("sha256", digestKey).update(JSON.stringify([clientId, clientSecret])).digest("base64url");
  const isOwner = (tenant, caller) => Boolean(caller?.email) && ownerEmail(tenant) === normalizeEmail(caller.email);

  function prune() {
    for (const map of [waiting, results, passed]) for (const [key, entry] of map) if (entry.expires <= now()) map.delete(key);
  }

  async function tenantFor(caller, action) {
    const { tenant } = await current();
    if (tenant === null) throw new ChangeError("the current configuration does not load, so nobody can be checked against it", { code: "broken", status: 409 });
    if (!caller?.email || !can(tenant, caller.email, "settings.read")) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { capability: "settings.read" } });
      throw new ChangeError("this account does not hold settings.read", { code: "forbidden", status: 403 });
    }
    return tenant;
  }

  function ownerOnly(tenant, caller, action) {
    if (isOwner(tenant, caller)) return;
    audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "not the owner" } });
    throw new ChangeError("only the installation's owner changes or tests how people sign in", { code: "forbidden", status: 403 });
  }

  const redirectOf = (tenant) => `https://${tenant.domain}/oauth/openid/callback`;
  const savedValue = (tenant, ref) => {
    const value = tenant.credentials?.[ref] === undefined ? null : readSecret(tenant, ref)?.trim();
    return value && value !== UNSET_VALUE ? value : null;
  };

  /** What the Sign-in area draws besides the configuration: for the owner, the redirect address and the client; for anyone else, only that it is not theirs. */
  async function view(caller) {
    const tenant = await tenantFor(caller, "sign_in.read");
    if (!isOwner(tenant, caller)) return { owner: false };
    if (tenant.auth.kind !== "oidc") return { owner: true };
    return { owner: true, redirectUri: redirectOf(tenant), clientId: savedValue(tenant, ID_REF), secretSet: savedValue(tenant, SECRET_REF) !== null };
  }

  async function discover(tenant) {
    const issuer = oidcIssuer(tenant.auth);
    const res = await fetchFn(`${trimSlash(issuer)}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { code: "discovery", detail: `HTTP ${res.status}` };
    const config = await res.json();
    if (trimSlash(config.issuer) !== trimSlash(issuer)) return { code: "issuer", detail: String(config.issuer).slice(0, 200) };
    // The client secret goes to the token endpoint and the access token to userinfo: neither over plain http.
    const https = (url) => typeof url === "string" && url.startsWith("https://");
    if (!https(config.authorization_endpoint) || !https(config.token_endpoint) || (config.userinfo_endpoint && !https(config.userinfo_endpoint))) return { code: "discovery", detail: "an endpoint is not https" };
    return { config };
  }

  /**
   * Starts a test with the values given, each one not given being the saved one. Answers `{ id, url, binding }`: the address to open at the provider and the value
   * the browser must show again when the provider sends it back; or `{ id }` alone when the provider could not even be asked (the result says why).
   */
  async function start(caller, { clientId, clientSecret, allowedDomains } = {}) {
    const action = "sign_in.test";
    const tenant = await tenantFor(caller, action);
    ownerOnly(tenant, caller, action);
    if (tenant.auth.kind !== "oidc") throw new ChangeError("this installation signs people in with email and password: there is no provider to test", { code: "conflict", status: 409 });
    for (const typed of [clientId, clientSecret]) {
      const problem = typed === undefined ? null : checkValue(typed);
      if (problem) throw new ChangeError(problem, { code: "invalid", status: 422 });
    }
    const id = clientId === undefined ? savedValue(tenant, ID_REF) : oneLine(clientId).trim();
    const secret = clientSecret === undefined ? savedValue(tenant, SECRET_REF) : oneLine(clientSecret);
    if (!id || !secret) throw new ChangeError("type the client id and the client secret first", { code: "invalid", status: 422 });
    const domains = Array.isArray(allowedDomains) && allowedDomains.length > 0 && allowedDomains.length <= 50 ? allowedDomains.map((domain) => String(domain).trim().toLowerCase()) : tenant.auth.allowedDomains;

    prune();
    const email = normalizeEmail(caller.email);
    // One test at a time: a new one takes the place of the one still waiting.
    for (const [key, entry] of waiting) if (entry.email === email) waiting.delete(key);
    const testId = randomBytes(12).toString("hex");
    let found;
    try {
      found = await discover(tenant);
    } catch {
      found = { code: "discovery", detail: "unreachable" };
    }
    if (!found.config) {
      results.set(testId, { email, result: { ok: false, at: new Date(now()).toISOString(), code: found.code, detail: found.detail }, expires: now() + WAITING_MS });
      return { id: testId };
    }

    const state = `${TEST_STATE_PREFIX}${random()}`;
    const [verifier, nonce, binding] = [random(), random(), random()];
    waiting.set(sha256(state), { id: testId, email, verifier, nonce, binding: sha256(binding), clientId: id, clientSecret: secret, domains, config: found.config, redirectUri: redirectOf(tenant), expires: now() + WAITING_MS });
    const url = new URL(found.config.authorization_endpoint);
    for (const [key, value] of Object.entries({ client_id: id, redirect_uri: redirectOf(tenant), response_type: "code", scope: "openid profile email", state, nonce, code_challenge: sha256(verifier), code_challenge_method: "S256" })) url.searchParams.set(key, value);
    return { id: testId, url: url.href, binding };
  }

  async function exchange(tenant, entry, code) {
    const res = await fetchFn(entry.config.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: entry.redirectUri, code_verifier: entry.verifier, client_id: entry.clientId, client_secret: entry.clientSecret }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const tokens = await res.json().catch(() => ({}));
    if (!res.ok) return tokens.error === "invalid_client" ? { code: "secret" } : { code: "token", detail: String(tokens.error ?? `HTTP ${res.status}`).slice(0, 100) };

    const idClaims = text(tokens.id_token) && claimsOf(tokens.id_token);
    const audience = [idClaims?.aud].flat();
    if (!idClaims || trimSlash(idClaims.iss) !== trimSlash(entry.config.issuer) || !audience.includes(entry.clientId) || idClaims.nonce !== entry.nonce || !(idClaims.exp * 1000 > now() - 60_000) || !idClaims.sub) {
      return { code: "token", detail: "the ID token is not the answer to this request" };
    }
    let claims = idClaims;
    if (entry.config.userinfo_endpoint && text(tokens.access_token)) {
      const info = await fetchFn(entry.config.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const userinfo = info.ok ? await info.json().catch(() => null) : null;
      if (userinfo?.sub === idClaims.sub) claims = { ...idClaims, ...userinfo };
    }

    // The same reading of the address as the head's own sign-in (`openidStrategy.js`, `OPENID_STRICT_EMAIL` and `OPENID_EMAIL_CLAIM`).
    if (claims.email_verified === false || claims.email_verified === "false") return { code: "unverified" };
    const pinned = tenant.auth.emailClaim ?? (tenant.auth.provider === "entra" ? "email" : undefined);
    if (pinned && !text(claims[pinned])) return { code: pinned === "email" ? "no_email" : "claim", detail: pinned };
    const address = text(claims[pinned]) ?? text(claims.email) ?? text(claims.preferred_username) ?? text(claims.upn);
    if (!address?.includes("@")) return { code: "no_email" };

    const email = normalizeEmail(address);
    const domain = email.slice(email.lastIndexOf("@") + 1);
    return {
      ok: true,
      email,
      name: text(claims.name) ?? (`${text(claims.given_name) ?? ""} ${text(claims.family_name) ?? ""}`.trim() || null),
      emailVerified: claims.email_verified === true || claims.email_verified === "true" ? true : null,
      domain: { name: domain, allowed: entry.domains.includes(domain) },
      listed: listedAs(tenant, email),
      ...(tenant.auth.requiredGroup ? { group: [idClaims.groups ?? []].flat().includes(tenant.auth.requiredGroup) } : {}),
    };
  }

  /**
   * The provider sent the browser back with a test's state. Asked by the head with no identity: the binding the browser holds is what says it is the one that
   * started the test. It answers nothing of the claims; the person who started the test reads them with `result`.
   */
  async function finish({ state, code, error, iss, binding } = {}) {
    prune();
    const key = typeof state === "string" ? sha256(state) : "";
    const entry = waiting.get(key);
    if (!entry) throw new ChangeError("no sign-in test is waiting for this answer", { code: "conflict", status: 409 });
    if (typeof binding !== "string" || !same(sha256(binding), entry.binding)) throw new ChangeError("this sign-in test was started in another browser session", { code: "forbidden", status: 403 });
    waiting.delete(key); // one use, whatever comes of it
    const { tenant } = await current();
    if (tenant === null || tenant.auth.kind !== "oidc" || ownerEmail(tenant) !== entry.email) throw new ChangeError("only the installation's owner tests how people sign in", { code: "forbidden", status: 403 });

    let outcome;
    if (text(error)) outcome = { code: "provider", detail: error.slice(0, 100) };
    else if (!text(code) || (text(iss) && trimSlash(iss) !== trimSlash(entry.config.issuer))) outcome = { code: "token", detail: "the answer is not the provider's" };
    else outcome = await exchange(tenant, entry, code).catch(() => ({ code: "discovery", detail: "unreachable" }));

    const result = { ok: false, ...outcome, at: new Date(now()).toISOString() };
    results.set(entry.id, { email: entry.email, result, expires: now() + PASSED_MS });
    if (result.ok) passed.set(entry.email, { digest: digest(entry.clientId, entry.clientSecret), expires: now() + PASSED_MS });
    return { ok: true };
  }

  /** `{ status: "waiting" }` or `{ status: "done", result }` of a test this person started. */
  async function result(caller, testId) {
    const action = "sign_in.test";
    const tenant = await tenantFor(caller, action);
    ownerOnly(tenant, caller, action);
    prune();
    const email = normalizeEmail(caller.email);
    const done = results.get(testId);
    if (done?.email === email) return { status: "done", result: done.result };
    if ([...waiting.values()].some((entry) => entry.id === testId && entry.email === email)) return { status: "waiting" };
    throw new ChangeError("that sign-in test is over", { code: "not_found", status: 404 });
  }

  /**
   * What a change of `tenant.yaml` or of the OAuth client must satisfy when it touches how people sign in: the owner makes it, and a client set is one a test
   * passed with. Returns null for a change that touches neither, else the values it replaces (`ref -> { was, set }`), read before they are written.
   */
  function guard(caller, tenant, paths, credentials) {
    const client = tenant.auth.kind === "oidc" ? credentials.filter((c) => OIDC_CREDENTIAL_REFS.includes(c.ref)) : [];
    if (client.length === 0 && !paths.some((path) => path[0] === "auth")) return null;
    if (!isOwner(tenant, caller)) throw new ChangeError("only the installation's owner changes how people sign in", { code: "forbidden", status: 403 });
    // Every value this save writes is put back with it: the client's, and any other key typed beside it.
    const replaced = new Map(credentials.filter((c) => c.action === "set").map((c) => [c.ref, { was: readSecret(tenant, c.ref), set: oneLine(c.value) }]));
    if (client.some((c) => c.action === "set")) {
      prune();
      const next = (ref) => replaced.get(ref)?.set.trim() ?? savedValue(tenant, ref);
      const secret = replaced.get(SECRET_REF)?.set ?? savedValue(tenant, SECRET_REF);
      const test = passed.get(normalizeEmail(caller.email));
      if (!test || !same(test.digest, digest(next(ID_REF), secret))) {
        throw new ChangeError("test the sign-in with this client id and secret first: a client the provider refuses would lock everyone out", { code: "untested", status: 422 });
      }
    }
    return replaced;
  }

  return { view, start, finish, result, guard };
}
