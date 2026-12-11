/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * How the signed-in person's own coding-agent assignments ask for approval (LOR-1120): a proxy to the Settings service's
 * `/v1/approvals` (`TENANT_SETTINGS_URL`, loopback, `docs/servers/settings.md`). The head holds nothing of it: it says WHO is
 * asking, with the signed identity of the signed-in person (`tenantIdentity.js`, audience `settings`, signed per request), and
 * the service keeps the choice per person, bounds it by their role and answers what the person's assignments are started with.
 * Not `/api/approvals`, which is the head's own ledger of the writes the chat voice asks to make.
 *
 * Every endpoint is behind the deployment's own session auth (`requireJwtAuth`) and answers 404 unless `TENANT_SETTINGS_URL`
 * and `TENANT_SETTINGS_API_KEY` are both set, read per request. Two routes only, `GET /` and `PUT /`, forwarded by method;
 * anything else is the app's 404. The body sent on is rebuilt from the four fields the service reads (`mode`, `ask`, `allow`,
 * `restrictedFolders`, each a value or `null`), never passed through. The person's own `Authorization` and cookies are never
 * forwarded. A session that cannot be signed is a 401 and nothing is forwarded. The service's status and JSON body pass
 * through; other response headers are dropped and the answer is `no-store`.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const router = express.Router();

const AUDIENCE = 'settings';
const MAX_BODY_BYTES = 64 * 1024;
const TIMEOUT_MS = 30_000;
const MODES = ['always-ask-cached', 'always-ask', 'write', 'yolo'];
const LISTS = ['ask', 'allow', 'restrictedFolders'];
const MAX_ENTRIES = 40;
const MAX_ENTRY_CHARS = 300;

/** Read per request: the deployment's env, and a test flips it. */
function upstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

const refuse = (res, status, code, message) =>
  res.status(status).json({ ok: false, code, message });

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (upstream() == null) {
    return refuse(res, 404, 'not_found', 'not found');
  }
  return next();
});

router.use(requireJwtAuth);
router.use(express.json({ limit: MAX_BODY_BYTES }));

/** The body the service reads, rebuilt field by field, or a refusal `[status, code, message]`. */
function bodyOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return [400, 'bad_body', 'say what to change: mode, ask, allow or restrictedFolders'];
  }
  const body = {};
  if (Object.hasOwn(raw, 'mode')) {
    if (raw.mode !== null && !MODES.includes(raw.mode)) {
      return [400, 'bad_mode', `mode is one of ${MODES.join(', ')}, or null`];
    }
    body.mode = raw.mode;
  }
  for (const key of LISTS) {
    if (!Object.hasOwn(raw, key)) {
      continue;
    }
    const list = raw[key];
    if (list === null) {
      body[key] = null;
    } else if (
      !Array.isArray(list) ||
      list.length > MAX_ENTRIES ||
      !list.every((entry) => typeof entry === 'string' && entry.length <= MAX_ENTRY_CHARS)
    ) {
      return [
        400,
        `bad_${key}`,
        `${key} is a list of text of at most ${MAX_ENTRIES} entries, or null`,
      ];
    } else {
      body[key] = [...list];
    }
  }
  if (Object.keys(body).length === 0) {
    return [400, 'bad_body', 'say what to change: mode, ask, allow or restrictedFolders'];
  }
  return body;
}

router.use(async (req, res) => {
  if (!/^\/?$/.test(req.path) || (req.method !== 'GET' && req.method !== 'PUT')) {
    return refuse(res, 404, 'not_found', 'not found');
  }
  const body = req.method === 'PUT' ? bodyOf(req.body) : null;
  if (Array.isArray(body)) {
    return refuse(res, ...body);
  }
  const identity = identityHeaders(req.user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return refuse(
      res,
      401,
      'identity_unavailable',
      'this session cannot be identified to the Settings service',
    );
  }
  const base = upstream();
  try {
    const response = await fetch(`${base.base}/v1/approvals`, {
      method: req.method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${base.key}`,
        ...identity,
        ...(body != null ? { 'content-type': 'application/json' } : {}),
      },
      body: body != null ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      logger.error(
        `[tenant/approvals] the Settings service answered something unreadable (${response.status})`,
      );
      return refuse(res, 502, 'bad_gateway', 'the Settings service answered something unreadable');
    }
    return res.status(response.status).json(answer);
  } catch (error) {
    logger.error(`[tenant/approvals] the Settings service is unreachable: ${error.message}`);
    return refuse(res, 502, 'unreachable', 'the Settings service is not answering');
  }
});

/** A body that is not JSON (or too large) is refused before anything is forwarded. */
router.use((err, _req, res, _next) =>
  refuse(res, err?.status === 413 ? 413 : 400, 'bad_body', 'the request body is not valid'),
);

module.exports = router;
