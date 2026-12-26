// GitHub as a signed-in person of an installation's App sees it, and the few calls made with a token already held: signing in (user
// authorization with PKCE), renewing and revoking a person's token, reading with any bearer, writing as the person for a plan they
// approved (`settings/github-tracker.mjs`), and turning a manifest's code into an App (docs/develop/servers/code-access.md).
import { createHash } from "node:crypto";
import { GITHUB_URL, GitHubError } from "./github.mjs";

export const GITHUB_WEB = "https://github.com";
const TIMEOUT_MS = 15_000;

/** The PKCE challenge of a verifier (S256). */
export const challengeOf = (verifier) => createHash("sha256").update(verifier).digest("base64url");

/** Where a browser goes to sign in to the App. */
export function authorizeUrl({ clientId, redirectUri, state, verifier, web = GITHUB_WEB }) {
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, code_challenge: challengeOf(verifier), code_challenge_method: "S256" });
  return `${web}/login/oauth/authorize?${query}`;
}

/** `rateLimited` marks a 403 or 429 that says to wait, which says nothing of who may read what; `resetAt` says until when. */
const failure = (res, data) => {
  const error = new GitHubError(res.status, `GitHub answered ${res.status}: ${data?.message ?? "no reason"}`);
  error.rateLimited = res.status === 429 || (res.status === 403 && /rate limit|abuse/i.test(data?.message ?? ""));
  if (error.rateLimited) {
    const after = Number(res.headers?.get("retry-after"));
    const reset = Number(res.headers?.get("x-ratelimit-reset"));
    error.resetAt = after ? Date.now() + after * 1000 : reset ? reset * 1000 : Date.now() + 60_000;
  }
  return error;
};

/**
 * @param {object} [args]
 * @param {typeof fetch} [args.fetch]
 * @param {string} [args.url] - the API.
 * @param {string} [args.web] - where people sign in and tokens are issued.
 */
export function createGitHubUser({ fetch: send = fetch, url = GITHUB_URL, web = GITHUB_WEB } = {}) {
  async function request(target, init) {
    const res = await send(target, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = res.status === 204 ? {} : await res.json().catch(() => null);
    if (!res.ok || data === null) throw failure(res, data);
    return data;
  }

  const api = (bearer, method, path, body) =>
    request(`${url}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", ...(bearer ? { authorization: bearer } : {}), "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  /** A token answer as GitHub gives it, with the times it ends (null where the App's tokens do not expire). */
  async function grant(params, now) {
    const data = await request(`${web}/login/oauth/access_token`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(params) });
    if (!data.access_token) {
      const error = new GitHubError(400, `GitHub refused the sign-in: ${data.error ?? "no reason"}`);
      error.refused = data.error ?? "no_token";
      throw error;
    }
    const at = (seconds) => (seconds ? now + Number(seconds) * 1000 : null);
    return { access: data.access_token, accessExpiresAt: at(data.expires_in), refresh: data.refresh_token ?? null, refreshExpiresAt: at(data.refresh_token_expires_in) };
  }

  return {
    exchange: ({ clientId, clientSecret, code, verifier, redirectUri }, now = Date.now()) =>
      grant({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri }, now),
    refresh: ({ clientId, clientSecret, refresh }, now = Date.now()) => grant({ client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: refresh }, now),
    /** Takes back everything the person authorised the App to do, for every token of theirs. */
    revoke: ({ clientId, clientSecret, access }) => api(`Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`, "DELETE", `/applications/${encodeURIComponent(clientId)}/grant`, { access_token: access }),
    /** One read with a user's or an installation's token. */
    get: (token, path) => api(`Bearer ${token}`, "GET", path),
    /** A write with a person's token, which GitHub holds to what both the person and the App may do. */
    send: (token, method, path, body) => api(`Bearer ${token}`, method, path, body),
    graphql: async (token, query, variables) => {
      const data = await api(`Bearer ${token}`, "POST", "/graphql", { query, variables });
      if (data.errors?.length) {
        const error = new GitHubError(data.errors[0].type === "NOT_FOUND" || data.errors[0].type === "FORBIDDEN" ? 404 : 502, data.errors[0].message);
        throw error;
      }
      return data.data;
    },
    /** The App GitHub made from a manifest, for the code its page redirected with: `{ id, slug, pem, client_id, client_secret }`. */
    convertManifest: (code) => api(null, "POST", `/app-manifests/${encodeURIComponent(code)}/conversions`),
  };
}
