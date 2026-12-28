/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The person's own Claude and ChatGPT plan accounts, the head's half of the Accounts area: a proxy to the Settings
 * service's `/v1/accounts` routes (`TENANT_SETTINGS_URL`, loopback, `docs/develop/servers/settings.md`). The head holds no
 * account, no token and no prefix: it says WHO is asking, with the signed identity of the signed-in person
 * (`tenantIdentity.js`, audience `settings`, signed per request), and the service decides
 * what that person may see, add and remove. Every endpoint is behind the deployment's own session auth
 * (`requireJwtAuth`) and answers 404 unless `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` are both set, read per
 * request.
 *
 * Only the routes in `ROUTES` are forwarded, by method and exact shape; anything else is the app's 404. The body sent on
 * is rebuilt from the fields the service reads (`service`; `state` and `redirectUrl`; `state` and `choice`; `name` and `grants`
 * (`who`, `models`); `service`, `autoSwitch` and `account`; `job` and `ref`; `provider` and `key`, a person's own API key, which is never logged),
 * never passed through, and the only query names forwarded are `state`,
 * `service` and, on `choices`, `person`. The service's `route` read (the
 * prefixes a turn tries) is the model client's own call (`packages/api/src/utils/subscriptionPrefix.ts`) and `own-key` (a person's key) is
 * `ownKey.ts`'s: neither is a route here, so no browser can ask for a prefix or a key. The person's own `Authorization` and cookies are never forwarded. A session that
 * cannot be signed is a 401 and nothing is forwarded. The service's status and JSON body pass through; other response
 * headers are dropped and the answer is `no-store`.
 *
 * The head notes on the person's record which providers they keep a key of their own for, and asks about a key only of those people. The note
 * is written before the service is asked to keep a key, taken back when it refuses one or when the key is removed, and added to from the list.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { noteOwnKeyHolder, forgetOwnKeyHolder, spendsOwnKeyOnly } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const router = express.Router();

const AUDIENCE = 'settings';
/** A person account reaches their own keys and nothing else: the list, adding (which tries the key) and removing, under an audience of its own. */
const OUTSIDE_AUDIENCE = 'own-keys';
const OUTSIDE_KINDS = ['list', 'addKey', 'removeKey'];
const MAX_BODY_BYTES = 16 * 1024;
const MAX_REDIRECT_URL_CHARS = 4096;
const TIMEOUT_MS = 30_000;
const SERVICES = ['claude', 'codex'];
const STATE = /^[A-Za-z0-9_.~-]{1,256}$/;
/** A credential file name as the proxy keeps it, one path segment (never the sign-in sub-route). */
const ACCOUNT_ID = /^[A-Za-z0-9._@+-]{1,200}$/;

/** The head's whole surface: `[method, pattern, kind]`; the service's path is rebuilt, never copied. */
const ROUTES = [
  ['GET', /^\/?$/, 'list'],
  ['POST', /^\/sign-in\/?$/, 'start'],
  ['POST', /^\/sign-in\/complete\/?$/, 'complete'],
  ['GET', /^\/sign-in\/?$/, 'status'],
  ['DELETE', /^\/sign-in\/?$/, 'cancel'],
  ['POST', /^\/sign-in\/confirm\/?$/, 'confirm'],
  ['GET', /^\/next\/?$/, 'next'],
  ['GET', /^\/preferences\/?$/, 'preferences'],
  ['PUT', /^\/preferences\/?$/, 'setPreferences'],
  ['GET', /^\/choices\/?$/, 'choices'],
  ['GET', /^\/jobs\/?$/, 'jobs'],
  ['PUT', /^\/jobs\/?$/, 'setJob'],
  ['POST', /^\/keys\/?$/, 'addKey'],
  ['DELETE', /^\/keys\/([^/]+)$/, 'removeKey'],
  ['PUT', /^\/([^/]+)\/access\/?$/, 'access'],
  ['DELETE', /^\/([^/]+)$/, 'remove'],
];
const CHOICES = ['move', 'share', 'keep'];
const MAX_GRANTS = 200;
const MAX_MODELS = 200;
const MAX_WHO_CHARS = 254;
const MAX_MODEL_CHARS = 200;
const MAX_NAME_CHARS = 200;
const MAX_KEY_CHARS = 4096;
/** A provider id of the tenant file. */
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;

/** Read per request: the deployment's env, and a test flips it. */
function upstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

const refuse = (res, status, code, message) =>
  res.status(status).json({ ok: false, code, message });

const routeOf = (method, path) => {
  for (const [m, re, kind] of ROUTES) {
    const match = m === method ? re.exec(path) : null;
    if (match) {
      const withId = kind === 'remove' || kind === 'access' || kind === 'removeKey';
      const shape = kind === 'removeKey' ? PROVIDER_ID : ACCOUNT_ID;
      if (withId && !shape.test(decodeSegment(match[1]))) {
        return null;
      }
      return { kind, id: withId ? decodeSegment(match[1]) : null };
    }
  }
  return null;
};

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return '';
  }
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (upstream() == null) {
    return refuse(res, 404, 'not_found', 'not found');
  }
  return next();
});

router.use(requireJwtAuth);
router.use(express.json({ limit: MAX_BODY_BYTES }));

/** The service's path, query and body for one head request, or a refusal `[status, code, message]`. */
function plan(req, route) {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  switch (route.kind) {
    case 'list':
      return { path: '/v1/accounts' };
    case 'start': {
      const service = req.body?.service;
      if (!SERVICES.includes(service)) {
        return [400, 'bad_service', 'service must be claude or codex'];
      }
      return { path: '/v1/accounts/sign-in', body: { service } };
    }
    case 'complete': {
      const { state: bodyState, redirectUrl } = req.body ?? {};
      if (typeof bodyState !== 'string' || !STATE.test(bodyState)) {
        return [400, 'bad_state', 'state must be the one the sign-in gave'];
      }
      if (
        typeof redirectUrl !== 'string' ||
        redirectUrl.trim() === '' ||
        redirectUrl.length > MAX_REDIRECT_URL_CHARS
      ) {
        return [400, 'bad_redirect', 'redirectUrl must be the address, as a string'];
      }
      return { path: '/v1/accounts/sign-in/complete', body: { state: bodyState, redirectUrl } };
    }
    case 'status':
    case 'cancel':
      if (!STATE.test(state)) {
        return [400, 'bad_state', 'state must be the one the sign-in gave'];
      }
      return { path: `/v1/accounts/sign-in?state=${encodeURIComponent(state)}` };
    case 'confirm': {
      const { state: bodyState, choice } = req.body ?? {};
      if (typeof bodyState !== 'string' || !STATE.test(bodyState)) {
        return [400, 'bad_state', 'state must be the one the sign-in gave'];
      }
      if (!CHOICES.includes(choice)) {
        return [400, 'bad_choice', 'choice must be move, share or keep'];
      }
      return { path: '/v1/accounts/sign-in/confirm', body: { state: bodyState, choice } };
    }
    case 'next': {
      const service = typeof req.query.service === 'string' ? req.query.service : '';
      if (!SERVICES.includes(service)) {
        return [400, 'bad_service', 'service must be claude or codex'];
      }
      return { path: `/v1/accounts/next?service=${service}` };
    }
    case 'addKey': {
      const { provider, key } = req.body ?? {};
      if (typeof provider !== 'string' || !PROVIDER_ID.test(provider)) {
        return [400, 'bad_provider', 'provider must name one of the providers'];
      }
      if (typeof key !== 'string' || key.trim() === '' || key.length > MAX_KEY_CHARS) {
        return [400, 'bad_key', 'key must be the key, as a string'];
      }
      return { path: '/v1/accounts/keys', body: { provider, key } };
    }
    case 'removeKey':
      return { path: `/v1/accounts/keys/${encodeURIComponent(route.id)}` };
    case 'jobs':
      return { path: '/v1/accounts/jobs' };
    case 'setJob': {
      const { job, ref } = req.body ?? {};
      if (typeof job !== 'string' || job === '' || job.length > MAX_MODEL_CHARS) {
        return [400, 'bad_job', 'job must name a kind of work'];
      }
      if (ref !== null && (typeof ref !== 'string' || ref === '' || ref.length > MAX_MODEL_CHARS)) {
        return [400, 'bad_model', 'ref must name a model, or be null'];
      }
      return { path: '/v1/accounts/jobs', body: { job, ref } };
    }
    case 'preferences':
      return { path: '/v1/accounts/preferences' };
    case 'setPreferences': {
      const { service, autoSwitch, account } = req.body ?? {};
      if (!SERVICES.includes(service)) {
        return [400, 'bad_service', 'service must be claude or codex'];
      }
      if (autoSwitch !== undefined && typeof autoSwitch !== 'boolean') {
        return [400, 'bad_switch', 'autoSwitch must be true or false'];
      }
      if (
        account !== undefined &&
        account !== null &&
        (typeof account !== 'string' || !ACCOUNT_ID.test(account))
      ) {
        return [400, 'bad_account', 'account must be one of the accounts, or null'];
      }
      return {
        path: '/v1/accounts/preferences',
        body: {
          service,
          ...(autoSwitch === undefined ? {} : { autoSwitch }),
          ...(account === undefined ? {} : { account }),
        },
      };
    }
    case 'choices': {
      const person = req.query.person;
      if (person === undefined) {
        return { path: '/v1/accounts/choices' };
      }
      if (typeof person !== 'string' || person === '' || person.length > MAX_WHO_CHARS) {
        return [400, 'bad_person', 'person must be an email'];
      }
      return { path: `/v1/accounts/choices?person=${encodeURIComponent(person)}` };
    }
    case 'access': {
      const { name, grants } = req.body ?? {};
      if (
        name !== undefined &&
        name !== null &&
        (typeof name !== 'string' || name.length > MAX_NAME_CHARS)
      ) {
        return [400, 'bad_name', 'name must be a string, or null'];
      }
      if (
        !Array.isArray(grants) ||
        grants.length > MAX_GRANTS ||
        !grants.every(
          (grant) =>
            typeof grant?.who === 'string' &&
            grant.who.length <= MAX_WHO_CHARS &&
            Array.isArray(grant.models) &&
            grant.models.length <= MAX_MODELS &&
            grant.models.every(
              (model) => typeof model === 'string' && model.length <= MAX_MODEL_CHARS,
            ),
        )
      ) {
        return [400, 'bad_grants', 'grants must be a list of { who, models }'];
      }
      return {
        path: `/v1/accounts/${encodeURIComponent(route.id)}/access`,
        body: {
          ...(name === undefined ? {} : { name }),
          grants: grants.map(({ who, models }) => ({ who, models: [...models] })),
        },
      };
    }
    default:
      return { path: `/v1/accounts/${encodeURIComponent(route.id)}` };
  }
}

/** Keeps the head's note of the person's keys in step with what the service just said. A note that cannot be written only costs a question. */
async function note(req, route, target, response, answer, noted) {
  try {
    /* A refusal keeps nothing; after a 5xx or no answer the key may be kept, so the note stays. */
    if (route.kind === 'addKey' && !response.ok && response.status < 500 && noted === false) {
      await forgetOwnKeyHolder(req.user.id, target.body.provider);
    } else if (route.kind === 'removeKey' && (response.ok || response.status === 404)) {
      await forgetOwnKeyHolder(req.user.id, route.id);
    } else if (route.kind === 'list' && response.ok && answer?.keys?.mine?.length > 0) {
      await noteOwnKeyHolder(
        req.user.id,
        answer.keys.mine.map((key) => key.provider),
      );
    }
  } catch (error) {
    logger.warn(`[tenant/accounts] the note of a key could not be updated: ${error.message}`);
  }
}

const forward = async (req, res) => {
  const route = routeOf(req.method, req.path);
  const outside = spendsOwnKeyOnly(req.user);
  if (route == null || (outside && !OUTSIDE_KINDS.includes(route.kind))) {
    return refuse(res, 404, 'not_found', 'not found');
  }
  const target = plan(req, route);
  if (Array.isArray(target)) {
    return refuse(res, ...target);
  }
  const identity = identityHeaders(req.user, { aud: outside ? OUTSIDE_AUDIENCE : AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return refuse(
      res,
      401,
      'identity_unavailable',
      'this session cannot be identified to the Settings service',
    );
  }
  const base = upstream();
  /** Set while a key is being added: whether its provider was noted before this request. */
  let noted = null;
  if (route.kind === 'addKey') {
    try {
      const before = await noteOwnKeyHolder(req.user.id, [target.body.provider]);
      noted = before.includes(target.body.provider);
    } catch (error) {
      logger.error(`[tenant/accounts] the key could not be noted: ${error.message}`);
      return refuse(res, 500, 'unavailable', 'the key could not be saved; try again');
    }
  }
  try {
    const response = await fetch(`${base.base}${target.path}`, {
      method: req.method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${base.key}`,
        ...identity,
        ...(target.body != null ? { 'content-type': 'application/json' } : {}),
      },
      body: target.body != null ? JSON.stringify(target.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      logger.error(
        `[tenant/accounts] the Settings service answered something unreadable (${response.status})`,
      );
      return refuse(res, 502, 'bad_gateway', 'the Settings service answered something unreadable');
    }
    await note(req, route, target, response, answer, noted);
    return res.status(response.status).json(answer);
  } catch (error) {
    logger.error(`[tenant/accounts] the Settings service is unreachable: ${error.message}`);
    return refuse(res, 502, 'unreachable', 'the Settings service is not answering');
  }
};

/* The addresses a person account reaches, as routes, so the walk of the booted head lists them; `ROUTES` still decides each call. */
router.get('/', forward);
router.post('/keys', forward);
router.delete('/keys/:provider', forward);
router.use(forward);

/** A body that is not JSON (or too large) is refused before anything is forwarded. */
router.use((err, _req, res, _next) =>
  refuse(res, err?.status === 413 ? 413 : 400, 'bad_body', 'the request body is not valid'),
);

module.exports = router;
