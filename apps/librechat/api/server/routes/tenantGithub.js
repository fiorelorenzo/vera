/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md ("The GitHub app").
 *
 * The browser's half of connecting GitHub (LOR-813, `docs/servers/settings.md`, "The GitHub app"). The installation has ONE GitHub App,
 * created from a manifest, and each person connects their own GitHub to it. Both are a round trip through github.com, so the head
 * owns the three redirects GitHub makes back; every rule stays in the Settings service. Mounted at `/api/tenant/github`; every call
 * answers 404 unless `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` are set, read per request.
 *
 *   POST /app/start        (session) `{ org?, name? }`: the service makes the manifest and a single-use state, the head keeps the
 *                          binding in a cookie and answers `{ action, manifest }`; the page then POSTs `manifest` to `action`.
 *   GET  /app/callback     (no session: GitHub sends the browser here) `?code&state`: the cookie is the check. Sent on to the
 *                          service with the binding; the cookie is cleared; 302 to the administrator's Connections area, Repositories tab.
 *   POST /user/start       (session) `{ returnTo? }`: `{ url }` (GitHub's authorize page) and the binding in a cookie of its own.
 *   GET  /user/callback    (no session) `?code&state`: as above; 302 to where the person started: their own Connections page
 *                          (`connections`) or the administrator's area (`settings`), both on the Repositories tab.
 *   GET  /installed        (no session) the app's Setup URL: 302 to the administrator's Repositories tab. Nothing is read from the query.
 *
 * The state is single use and recorded by the service together with the person who started it, so a callback needs no session and
 * cannot be made by anyone else: the binding is in an HttpOnly cookie of the browser that started, `SameSite=Lax` (sent on the
 * top-level navigation back from github.com), scoped to this path, ten minutes. A missing cookie, one that is not for this state
 * and a replay all end the same way: the person is sent back with `github=error&reason=<code>` and nothing was stored. Neither the
 * state nor the binding is ever in a body this router answers (the state is in the URL GitHub is sent to, which is its job), and
 * neither is logged. Everything else about `/github` (`GET`, `DELETE /app`, `DELETE /user`) goes through `tenantSettings.js`.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const router = express.Router();

const AUDIENCE = 'settings';
const TIMEOUT_MS = 30_000;
const MAX_BODY = '8kb';
const COOKIE_PATH = '/api/tenant/github';
const COOKIE_SECONDS = 600;
const APP_COOKIE = 'assistant_gh_app';
const USER_COOKIE = 'assistant_gh_user';
/** Where the person started a sign-in: a hint for a callback that failed (the service says it for one that worked). Not a secret. */
const WHERE_COOKIE = 'assistant_gh_user_to';
/** Where a person may be sent back to: their own Connections page, or the administrator's Connections area in Settings. */
const RETURNS = ['connections', 'settings'];
/** What an earlier version of the page asked for, and the service may still hold in a flow that began before the update: the Repositories area is now the administrator's Connections area, and the Account tab's GitHub is now the person's Connections page. */
const LEGACY = { repositories: 'settings', account: 'connections' };
/** A return the head knows: one of the current places, or an earlier name for one. Anything else is nothing. */
const placeOf = (value) => (RETURNS.includes(value) ? value : (LEGACY[value] ?? null));
/** What GitHub and the service put in a callback: bounded and printable, never trusted further than that. */
const PARAM = /^[\x21-\x7e]{1,512}$/;
const BINDING = /^[\x21-\x7e]{8,512}$/;
const REASON = /^[a-z][a-z_]{0,31}$/;

/** Where each place the person may start from is, in the head. Fixed paths: nothing of a request is ever part of one. */
const TARGETS = {
  connections: (query) => `/connections?tab=repositories&${query}`,
  settings: (query) => `/settings?area=connections&tab=repositories&${query}`,
};

/** Read per request: the deployment's env, and a spec flips it. */
function upstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (upstream() == null) {
    return res.status(404).json({ ok: false, code: 'not_found', message: 'not found' });
  }
  return next();
});

/** The value of one cookie of the request, or null. Read here, not by the app's parser, so the check does not depend on it. */
function cookieOf(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) {
      const value = part.slice(at + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

const secure = (req) => req.secure === true || req.get('x-forwarded-proto') === 'https';

function setCookie(req, res, name, value) {
  res.cookie(name, value, {
    httpOnly: true,
    secure: secure(req),
    sameSite: 'lax',
    path: COOKIE_PATH,
    maxAge: COOKIE_SECONDS * 1000,
  });
}

function clearCookie(req, res, name) {
  res.clearCookie(name, {
    httpOnly: true,
    secure: secure(req),
    sameSite: 'lax',
    path: COOKIE_PATH,
  });
}

/** A refusal of the service as the page may see it: its status and the fields a person can read, nothing else. */
function refusal(res, status, data) {
  const body = { ok: false, code: 'failed', message: 'the Settings service refused this' };
  if (data && typeof data === 'object') {
    if (typeof data.code === 'string') body.code = data.code;
    if (typeof data.message === 'string') body.message = data.message;
    if (Array.isArray(data.problems)) {
      body.problems = data.problems
        .filter((problem) => problem && typeof problem.message === 'string')
        .slice(0, 5)
        .map((problem) => ({
          ...(typeof problem.path === 'string' ? { path: problem.path } : {}),
          message: problem.message,
        }));
    }
  }
  return res.status(status).json(body);
}

/**
 * One call to the service. `person` is the session user for a call made as them, and null for a callback, which has no session: the
 * service knows the person from the state it recorded, so it gets the bearer alone.
 */
async function call(path, body, person) {
  const target = upstream();
  const response = await fetch(`${target.base}/v1${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.key}`,
      'content-type': 'application/json',
      ...(person ? identityHeaders(person, { aud: AUDIENCE }) : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

/** The name of a thing a person may type, passed on as a string and nothing else: the service validates it. */
const str = (value) => (typeof value === 'string' ? value : undefined);

/**
 * Starts a round trip as the signed-in person. `pick` makes the answer of the page out of what the service returned (the state and the
 * binding are never part of it); `cookies` are the ones to set when it worked.
 */
async function start(req, res, { path, body, valid, pick, cookies }) {
  try {
    const { status, data } = await call(path, body, req.user);
    if (status !== 200 || !data || typeof data.binding !== 'string' || !valid(data)) {
      return refusal(res, status === 200 ? 502 : status, status === 200 ? null : data);
    }
    for (const [name, value] of cookies(data)) {
      setCookie(req, res, name, value);
    }
    return res.status(200).json(pick(data));
  } catch (error) {
    logger.error(`[tenant/github] the Settings service is unreachable: ${error.message}`);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', message: 'the Settings service is not answering' });
  }
}

router.post('/app/start', requireJwtAuth, express.json({ limit: MAX_BODY }), (req, res) => {
  const org = str(req.body?.org);
  const name = str(req.body?.name);
  return start(req, res, {
    path: '/github/app/start',
    body: { ...(org ? { org } : {}), ...(name ? { name } : {}) },
    valid: (data) =>
      typeof data.action === 'string' &&
      data.manifest !== null &&
      typeof data.manifest === 'object',
    pick: (data) => ({ action: data.action, manifest: data.manifest }),
    cookies: (data) => [[APP_COOKIE, data.binding]],
  });
});

router.post('/user/start', requireJwtAuth, express.json({ limit: MAX_BODY }), (req, res) => {
  const asked = str(req.body?.returnTo);
  const returnTo = placeOf(asked) ?? 'settings';
  return start(req, res, {
    path: '/github/user/start',
    body: { returnTo },
    valid: (data) => typeof data.url === 'string',
    pick: (data) => ({ url: data.url }),
    cookies: (data) => [
      [USER_COOKIE, data.binding],
      [WHERE_COOKIE, returnTo],
    ],
  });
});

/**
 * What GitHub sent back, checked against the cookie of this browser. `denied` is a person who said no on GitHub's own page; the
 * cookie and the state are not asked then, since nothing is exchanged. Anything else without a cookie never reaches the service.
 */
async function callback(req, res, { path, cookie, done }) {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const binding = cookieOf(req, cookie);
  const where = cookieOf(req, WHERE_COOKIE);
  const hint = placeOf(where) ?? 'settings';
  clearCookie(req, res, cookie);
  clearCookie(req, res, WHERE_COOKIE);
  const fail = (reason, to) => res.redirect(302, TARGETS[to](`github=error&reason=${reason}`));
  if (typeof req.query.error === 'string') {
    return fail('denied', hint);
  }
  if (!PARAM.test(code) || !PARAM.test(state) || binding === null || !BINDING.test(binding)) {
    return fail('bad_state', hint);
  }
  try {
    const { status, data } = await call(path, { code, state, binding }, null);
    if (status === 200 && data?.ok === true) {
      return res.redirect(302, done(data, hint));
    }
    const reason = REASON.test(String(data?.code ?? '')) ? data.code : 'failed';
    return fail(reason, hint);
  } catch (error) {
    logger.error(`[tenant/github] the Settings service is unreachable: ${error.message}`);
    return fail('unreachable', hint);
  }
}

router.get('/app/callback', (req, res) =>
  callback(req, res, {
    path: '/github/callbacks/app',
    cookie: APP_COOKIE,
    done: () => TARGETS.settings('github=app'),
  }),
);

router.get('/user/callback', (req, res) =>
  callback(req, res, {
    path: '/github/callbacks/user',
    cookie: USER_COOKIE,
    done: (data, hint) => TARGETS[placeOf(data.returnTo) ?? hint]('github=connected'),
  }),
);

/** The app's Setup URL: GitHub sends the browser here after an install. The area asks the service what is installed; nothing is read here. */
router.get('/installed', (_req, res) => res.redirect(302, TARGETS.settings('github=installed')));

router.use((_req, res) =>
  res.status(404).json({ ok: false, code: 'not_found', message: 'not found' }),
);

module.exports = router;
