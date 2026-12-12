// LOR-813: the dispatch side's way into the Settings service's GitHub App routes (`/v1/github/access`, `run-token`, `clone-token`, `pull-request`; docs/servers/settings.md,
// "The GitHub connection", docs/servers/dispatch.md, "The GitHub App account"). Settings holds the app's secrets and every person's own token; this is the only code of the dispatch
// side that speaks to it, and what comes back is never more than what a run is given: an installation token narrowed to one repository, a pull request's number and address, an answer
// to "may this person use this repository".
//
// Who is asking is a signed identity (`x-assistant-identity`, audience `settings`) made here with the identity key this process already holds: the person a run is for, or, with no
// person (the command line, the clone sync, a run with no stamp), the owner. The Settings service's own refusal words travel unchanged in `message`: this client never rewrites them,
// so the person reads the same sentence whichever surface they were refused on. Only "could not ask Settings at all" is worded here, because there is no Settings answer to show.
import { signIdentity } from "../secrets/identity.mjs";
import { ownerEmail } from "./capabilities.mjs";
import { ownerUserIdOf } from "./scope.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { credentialReader } from "../secrets/credential-reader.mjs";
import { settingsUrlFor } from "../render/render-env.mjs";
import { SETTINGS_CREDENTIAL, loadTenant } from "./tenant.mjs";
import { tenantDir } from "./tenant-dir.mjs";
import { GITHUB_HOST, coveredRepo } from "./repo-url.mjs";

/** How long one call to Settings may take: a person waits on it at reservation, and the reservation holds the box's lock. */
export const SETTINGS_TIMEOUT_MS = 10_000;

/** An installation token is renewed this long before it would expire (the run's channel, the clone sync): a push that starts at the end of the margin still has minutes of life. */
export const TOKEN_RENEW_MARGIN_MS = 10 * 60_000;

export const UNREACHABLE = "The Settings service could not be reached, so GitHub could not be checked. Try again in a minute; if it keeps happening, tell whoever runs the installation.";

/**
 * @param {{
 *   tenant: object | (() => object),
 *   env?: NodeJS.ProcessEnv,
 *   fetchFn?: typeof fetch,
 *   key?: () => string,
 *   identityKey?: () => string | null,
 *   timeoutMs?: number,
 * }} options `tenant` may be a function (a service that reloads its tenant file). `key` is the Settings service's bearer, read at each call (default: the credential `SETTINGS_API_KEY`).
 */
export function createGithubSettings({ tenant, env = process.env, fetchFn = fetch, key, identityKey, timeoutMs = SETTINGS_TIMEOUT_MS }) {
  const tenantNow = () => (typeof tenant === "function" ? tenant() : tenant);

  /** The identity a call is signed with: the person's, or the owner's for no person. A person whose email is not known cannot be identified, and nothing is sent. */
  function identityOf(current, who) {
    const person = who?.userId || who?.email;
    const userId = who?.userId ?? ownerUserIdOf(current) ?? "owner";
    const email = person ? who?.email : ownerEmail(current);
    const signingKey = (identityKey ?? (() => readServiceIdentityKey(current.id)))();
    if (!email || !signingKey) return null;
    return signIdentity({ uid: userId, email, aud: "settings" }, signingKey);
  }

  /**
   * One POST. `{ status, body }` with the Settings service's own JSON, or `{ unreachable: true }` when there is no answer to show (not running, a timeout, a key that cannot
   * be read, a person who cannot be identified): the caller words that case, never as the service's refusal.
   */
  async function post(path, who, body) {
    const current = tenantNow();
    let identity;
    let bearer;
    try {
      identity = identityOf(current, who);
      bearer = (key ?? (() => credentialReader(current, env)(SETTINGS_CREDENTIAL)))();
    } catch {
      return { unreachable: true };
    }
    if (!identity || !bearer) return { unreachable: true };
    try {
      const res = await fetchFn(`${settingsUrlFor(current)}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "x-assistant-identity": identity, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed };
    } catch {
      return { unreachable: true };
    }
  }

  const target = ({ host = GITHUB_HOST, repo }) => ({ repo, host });
  const refusal = (answer) => ({ ok: false, code: String(answer.body?.code ?? `http_${answer.status}`), message: String(answer.body?.message ?? "GitHub refused the request."), status: answer.status });
  const gone = () => ({ ok: false, code: "unreachable", message: UNREACHABLE, status: null });

  /** What Settings answers to a request that returns `{ token, expiresAt }`. `extra` is added to the body (`access` of a run's token). */
  async function tokenOf(path, who, repoRef, extra = {}) {
    const answer = await post(path, who, { ...target(repoRef), ...extra });
    if (answer.unreachable) return gone();
    if (answer.status !== 200 || typeof answer.body?.token !== "string" || answer.body.token === "") return refusal(answer);
    return { ok: true, token: answer.body.token, expiresAt: Date.parse(answer.body.expiresAt) || 0 };
  }

  return {
    /**
     * May this person use this repository now? `{ known: true, allowed, code, message }` is Settings' own answer; `{ known: false, message }` is "could not be asked", which a caller
     * that only informs (`list_repos`) shows as "not known" and one that decides (the reservation) treats as a refusal with those words.
     */
    async access(who, repoRef) {
      const answer = await post("/v1/github/access", who, target(repoRef));
      if (answer.unreachable) return { known: false, message: UNREACHABLE };
      if (answer.status !== 200 || typeof answer.body?.allowed !== "boolean") return { known: false, message: String(answer.body?.message ?? UNREACHABLE) };
      return { known: true, allowed: answer.body.allowed, code: String(answer.body.code ?? ""), message: String(answer.body.message ?? "") };
    },
    /**
     * An installation token narrowed to this one repository, after Settings checked the person: `{ ok, token, expiresAt }` or `{ ok: false, code, message }`. `access` `read` (`contents` and
     * `pull_requests` read: what an agent can reach, `GET /worker/<id>/github-token`) or `write` (`contents` and `pull_requests` write: only the push bridge holds it, LOR-1162). No default: a caller says which.
     */
    runToken: (who, repoRef, access) => tokenOf("/v1/github/run-token", who, repoRef, { access }),
    /** A read-only installation token narrowed to this one repository, for the clone sync: no person is asked about (the owner's identity is the housekeeping one). */
    cloneToken: (repoRef) => tokenOf("/v1/github/clone-token", null, repoRef),
    /** Opens the pull request with the person's own GitHub token (Settings does that: the author is the person): `{ ok, number, url, state }` or `{ ok: false, code, message }`. */
    async pullRequest(who, { host = GITHUB_HOST, repo, head, base, title, body, draft }) {
      const answer = await post("/v1/github/pull-request", who, { repo, host, head, ...(base ? { base } : {}), title, ...(body ? { body } : {}), ...(draft ? { draft: true } : {}) });
      if (answer.unreachable) return gone();
      if (answer.status !== 200 || typeof answer.body?.url !== "string") return refusal(answer);
      return { ok: true, number: answer.body.number, url: answer.body.url, state: answer.body.state ?? "open" };
    },
  };
}

/**
 * A token cache: one token per key, kept until `TOKEN_RENEW_MARGIN_MS` before it expires, in memory only. Two callers that ask for the same key at once share one request. A refusal is
 * never cached (the next call asks again), so a person who just connected GitHub is not told "not connected" for ten minutes.
 *
 * @param {{ now?: () => number, marginMs?: number }} [options]
 * @returns {(key: string, make: () => Promise<{ ok: true, token: string, expiresAt: number } | { ok: false }>) => Promise<any>}
 */
export function createTokenCache({ now = Date.now, marginMs = TOKEN_RENEW_MARGIN_MS } = {}) {
  const held = new Map();
  const pending = new Map();
  return async (key, make) => {
    const have = held.get(key);
    if (have && have.expiresAt - marginMs > now()) return have;
    if (pending.has(key)) return pending.get(key);
    const asking = (async () => {
      try {
        const made = await make();
        if (made.ok) held.set(key, made);
        else held.delete(key);
        return made;
      } finally {
        pending.delete(key);
      }
    })();
    pending.set(key, asking);
    return asking;
  };
}

/** How long a refusal of the skills token is remembered: a push asks three times under the store's lock, and each ask may wait for Settings. */
export const SKILLS_REFUSAL_MS = 5 * 60_000;

/**
 * The skills repository's push token for the skills service, `() => Promise<string | null>`: `POST /v1/github/skills-token` on the Settings service with the skills service's OWN bearer
 * (`key`, its `SKILLS_API_KEY`) and no identity: Settings opens that one route to it and nothing else, so the service holds no key that signs a person. The token is held until
 * `TOKEN_RENEW_MARGIN_MS` before it expires, in memory only; a refusal is held `SKILLS_REFUSAL_MS` and thrown again with Settings' own words (or "could not be reached"), so the store
 * can report why there was no token and Settings is not asked for the same refusal every call.
 *
 * @param {{ tenant: object, key: () => string, fetchFn?: typeof fetch, timeoutMs?: number, now?: () => number }} options
 */
export function createSkillsAuth({ tenant, key, fetchFn = fetch, timeoutMs = SETTINGS_TIMEOUT_MS, now = Date.now }) {
  const cached = createTokenCache({ now });
  let refused = null;
  async function ask() {
    let answer;
    try {
      const res = await fetchFn(`${settingsUrlFor(tenant)}/v1/github/skills-token`, { method: "POST", headers: { authorization: `Bearer ${key()}` }, signal: AbortSignal.timeout(timeoutMs) });
      let body = null;
      try {
        body = JSON.parse(await res.text());
      } catch {
        body = null;
      }
      answer = { status: res.status, body };
    } catch {
      return { ok: false, message: UNREACHABLE, unreachable: true };
    }
    if (answer.status === 200 && typeof answer.body?.token === "string" && answer.body.token !== "") return { ok: true, token: answer.body.token, expiresAt: Date.parse(answer.body.expiresAt) || 0 };
    return { ok: false, message: String(answer.body?.message ?? `The Settings service refused the request (${answer.status}).`) };
  }
  return async () => {
    if (refused && refused.until > now()) throw new Error(refused.message);
    const made = await cached("skills", ask);
    if (made.ok) return made.token;
    // "Could not be reached" is not remembered: Settings may be up a minute later, and the call that found it down waited the timeout once already.
    if (!made.unreachable) refused = { message: made.message, until: now() + SKILLS_REFUSAL_MS };
    throw new Error(made.message);
  };
}

/**
 * The read-only installation token the clone and fetch of a repository use, as `{ origin, token }` for git's `http.<origin>/.extraHeader`, or null when the app cannot make one
 * (not set up, not installed on that repository, Settings out of reach): a public repository still clones without one, and a private one fails with the `app` code that says to
 * install the app. Cached per repository until `TOKEN_RENEW_MARGIN_MS` before it expires, in memory only.
 *
 * @param {{ settings: ReturnType<typeof createGithubSettings>, now?: () => number }} options
 * @returns {(repo: { host: string, owner: string, repo: string }) => Promise<{ origin: string, token: string } | null>}
 */
export function createCloneTokens({ settings, now = Date.now }) {
  const cached = createTokenCache({ now });
  return async ({ host, owner, repo }) => {
    const made = await cached(`${host}/${owner}/${repo}`.toLowerCase(), () => settings.cloneToken({ host, repo: `${owner}/${repo}` }));
    return made.ok ? { origin: `https://${host}`, token: made.token } : null;
  };
}

/**
 * LOR-813: the read-only clone token for the repository whose remotes are `remoteUrls`, as `{ origin, token }` for git's `extraHeader` (`withExtraHeader`), or null: a repository that is not
 * one of `dispatch.repos`, one the GitHub App is not installed on, Settings out of reach. The fetch a run makes before it cuts its worktree uses it, as the clone sync does, so a private
 * repository's run starts from its newest commit. The tenant file is read afresh at each call (a repository an administrator added a moment ago applies to the next run); the token is cached
 * per repository until ten minutes before it expires. It is a read-only token of one repository and is never given to an agent: the agent's own token is the run's (`dispatch.mjs`).
 *
 * @param {import("./tenant.mjs").Tenant} tenant
 * @returns {(run: { remoteUrls: string[] }) => Promise<{ origin: string, token: string } | null>}
 */
export function cloneTokensFor(tenant, { env = process.env, load = () => loadTenant(tenantDir(env)), settings = createGithubSettings({ tenant, env }) } = {}) {
  const tokens = createCloneTokens({ settings });
  return async ({ remoteUrls }) => {
    let current = tenant;
    try {
      current = load();
    } catch {
      /* keep the tenant this runner was built from */
    }
    const covered = coveredRepo(current.dispatch, remoteUrls);
    return covered === null ? null : tokens(covered);
  };
}
