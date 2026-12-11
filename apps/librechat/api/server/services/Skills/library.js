/**
 * TENANT-ONLY (LOR-920). Never goes upstream: see docs/fork.md.
 *
 * The head's client of the skills service's per-person library (`/v1/library/`, `packages/skills/library-http.mjs`). It is how the
 * head's own skills page writes, reads and removes a person's OWN skills: the service owns the files (a git working copy, a lint
 * gate, a history), the head signs WHO is asking (`tenantIdentity.js`, audience `skills`, the same signing the team-skills proxy in
 * `routes/tenantTeamSkills.js` uses) and never sends a person it did not take from the verified session. The bearer is the
 * team-skills proxy's (`SKILLS_API_KEY`, `TENANT_SKILLS_URL`), read per request.
 *
 * `enabled()` is the one switch the page and the personal-skill reads follow: the tenant layer is active, the service is
 * configured and the head reads the people directory the library writes into (`DEPLOYMENT_SKILLS_PEOPLE_DIR`). With any of them
 * missing the head is exactly what it was before: the page writes the database.
 *
 * `copyComplete` is the service's `databaseCopy.complete` for the person (their personal skills of the head's database have been
 * copied into the library). Once true the database skills of that person are no longer read. It is remembered for good in this
 * process; a `false` (or an unreachable service) is asked again after `RECHECK_MS`, so a person is never cut off from the database
 * skills by a service that is merely down.
 */
const { personKeyOfUser } = require('@librechat/api');
const { IDENTITY_HEADER, identityHeaders } = require('~/server/services/tenantIdentity');
const { tenantActive } = require('~/server/services/tenantAccess');

const AUDIENCE = 'skills';
const TIMEOUT_MS = 30_000;
const RECHECK_MS = 10_000;

/** What the service (or the road to it) answered when it did not say yes. */
class LibraryError extends Error {
  /**
   * @param {number} status the HTTP status the page answers with
   * @param {string} code the service's `code`, or `unreachable` / `unidentified`
   * @param {string} message
   * @param {Array<{ message: string }>} [problems]
   */
  constructor(status, code, message, problems = []) {
    super(message);
    this.name = 'LibraryError';
    this.status = status;
    this.code = code;
    this.problems = problems;
  }
}

/** The service's address and bearer, or null when the head is not wired to one. Read per request: a test flips the env. */
function serviceOf(env) {
  const base = (env.TENANT_SKILLS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (env.SKILLS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/**
 * @param {{ fetchImpl?: typeof fetch, env?: NodeJS.ProcessEnv, now?: () => number }} [deps] `fetchImpl` is resolved per call
 * (a test replaces `global.fetch`), `env` and `now` are the tests' own.
 */
function createLibraryClient({ fetchImpl, env = process.env, now = Date.now } = {}) {
  /** person key -> { complete, at } */
  const copies = new Map();

  function enabled() {
    return (
      tenantActive() &&
      serviceOf(env) != null &&
      (env.DEPLOYMENT_SKILLS_PEOPLE_DIR ?? '').trim() !== ''
    );
  }

  /**
   * The voices of the tenant: the values of the agent -> voice map the render writes (`TENANT_VOICE_AGENTS`), without repeats.
   * A skill the page creates goes to all of them.
   * @returns {string[]}
   */
  function voices() {
    try {
      const parsed = JSON.parse(env.TENANT_VOICE_AGENTS || '{}');
      const values = parsed !== null && typeof parsed === 'object' ? Object.values(parsed) : [];
      return [...new Set(values.filter((voice) => typeof voice === 'string' && voice !== ''))];
    } catch {
      return [];
    }
  }

  /**
   * One call as `user`. `user` is the verified session's person (`req.user`), never anything a request body names.
   * @returns {Promise<any>} the service's JSON body of a 2xx
   */
  async function call(user, method, path, body) {
    const service = serviceOf(env);
    if (service == null) {
      throw new LibraryError(502, 'unreachable', 'the skills service is not configured');
    }
    const identity = identityHeaders(user, { aud: AUDIENCE });
    if (!identity[IDENTITY_HEADER]) {
      throw new LibraryError(401, 'unidentified', 'the skills service needs to know who is asking');
    }
    let response;
    let text;
    try {
      response = await (fetchImpl ?? globalThis.fetch)(`${service.base}/v1/library${path}`, {
        method,
        headers: {
          authorization: `Bearer ${service.key}`,
          ...identity,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      throw new LibraryError(502, 'unreachable', 'the skills service is not answering');
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LibraryError(
        502,
        'bad_gateway',
        'the skills service answered something unreadable',
      );
    }
    if (!response.ok) {
      throw new LibraryError(
        // The head's own 401 means the PERSON's session is gone and logs them out: the service refusing the head is not that.
        response.status === 401 ? 502 : response.status,
        typeof parsed?.code === 'string' ? parsed.code : 'error',
        typeof parsed?.message === 'string' ? parsed.message : 'the skills service refused that',
        Array.isArray(parsed?.problems) ? parsed.problems : [],
      );
    }
    return parsed;
  }

  const rememberCopy = (user, list) => {
    const key = personKeyOfUser(user);
    if (key !== undefined && typeof list?.databaseCopy?.complete === 'boolean') {
      copies.set(key, { complete: list.databaseCopy.complete, at: now() });
    }
  };

  /** The person's skills with who gets each, the library's limits and `databaseCopy` (what the page asks to list). */
  async function list(user) {
    const listed = await call(user, 'GET', '/skills');
    rememberCopy(user, listed);
    return listed;
  }

  /** One skill with its body and references, or null when the person has none of that name. */
  async function get(user, name) {
    try {
      return await call(user, 'GET', `/skills/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error instanceof LibraryError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /** Creates or replaces a skill: `{ description, body, references?, audience?, origin?, why? }`. */
  function write(user, name, payload) {
    return call(user, 'PUT', `/skills/${encodeURIComponent(name)}`, payload);
  }

  function remove(user, name) {
    return call(user, 'DELETE', `/skills/${encodeURIComponent(name)}`);
  }

  /**
   * Whether the person's database skills have all been copied into the library, so the head no longer reads them. True only on the
   * service's word; anything else (not asked yet, not complete, the service down, a person with no usable key) is false.
   */
  async function copyComplete(user) {
    const key = personKeyOfUser(user);
    if (key === undefined || !enabled()) {
      return false;
    }
    const known = copies.get(key);
    if (known?.complete === true || (known != null && now() - known.at < RECHECK_MS)) {
      return known.complete;
    }
    try {
      await list(user);
    } catch {
      copies.set(key, { complete: false, at: now() });
    }
    return copies.get(key)?.complete === true;
  }

  /**
   * Any other call of the library's API as `user` (the rules, notes, proposals, history, undo and audience routes the page's routes
   * forward, `routes/tenantLibrary.js`): `path` is under `/v1/library` and may carry a query string.
   */
  const request = call;

  return { enabled, voices, list, get, write, remove, copyComplete, request };
}

module.exports = { ...createLibraryClient(), createLibraryClient, LibraryError };
