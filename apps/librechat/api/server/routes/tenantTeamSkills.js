/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The Settings area's Skills area, server half (LOR-707): a proxy to the host's skills service (`TENANT_SKILLS_URL`, loopback,
 * `docs/skills.md`), which owns the team's skills, the repository they live in, the lint gate and the history. The head holds no
 * capability logic and writes no host file: it says WHO is asking, with the signed identity of the signed-in person
 * (`tenantIdentity.js`, audience `skills`), and the service decides what that person may see (`settings.read`) and change
 * (`settings.write`). Behind the deployment's own session auth (`requireJwtAuth`); answers 404 unless `TENANT_SKILLS_URL` and
 * `SKILLS_API_KEY` (the bearer the skills MCP mount already uses, `secrets.env`) are both set, read per request.
 *
 * Only the routes in `ROUTES` are forwarded, by method and exact shape; anything else is the app's 404. The person's own
 * `Authorization` and cookies are never forwarded. The response status and JSON body pass through; other response headers are
 * dropped and the answer is `no-store`.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const router = express.Router();

const AUDIENCE = 'skills';
const MAX_BODY_BYTES = 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** A skill name: lowercase words joined by hyphens, at most 48 characters (`isValidSkillName` in `src/services/skills/lint.mjs`). */
const NAME_SOURCE = '(?=.{1,48}$)[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}';
const NAME = new RegExp(`^${NAME_SOURCE}$`);
/** The pages of this API that sit next to `/<name>`: the service refuses them as skill names, so no name route takes them. */
const PAGE_NAMES = '(?!(?:history|undo|catalog)$)';

/**
 * The service's whole team-skills surface, by method and path: `[method, path pattern, the service's path for it]`. `history`,
 * `undo` and `catalog` are names the service refuses for a skill, so they never shadow one.
 */
const ROUTES = [
  ['GET', /^\/$/, () => '/v1/team/skills'],
  ['GET', /^\/history$/, () => '/v1/team/history'],
  ['GET', /^\/catalog$/, () => '/v1/team/catalog'],
  ['POST', /^\/undo$/, () => '/v1/team/undo'],
  ['GET', new RegExp(`^/(${PAGE_NAMES}${NAME_SOURCE})$`), (m) => `/v1/team/skills/${m[1]}`],
  ['PUT', new RegExp(`^/(${PAGE_NAMES}${NAME_SOURCE})$`), (m) => `/v1/team/skills/${m[1]}`],
  ['DELETE', new RegExp(`^/(${PAGE_NAMES}${NAME_SOURCE})$`), (m) => `/v1/team/skills/${m[1]}`],
];

/** Read per request: the deployment's env, and a test flips it. */
function upstream() {
  const base = (process.env.TENANT_SKILLS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.SKILLS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/** The service's path for this request, or null when it is not one of the routes. */
function target(method, path) {
  for (const [m, pattern, to] of ROUTES) {
    const found = m === method ? pattern.exec(path) : null;
    if (found) {
      return to(found);
    }
  }
  return null;
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (upstream() == null) {
    return res.status(404).json({ ok: false, code: 'not_found', message: 'not found' });
  }
  return next();
});

router.use(requireJwtAuth);
router.use(express.json({ limit: MAX_BODY_BYTES }));

router.use(async (req, res) => {
  const path = target(req.method, req.path);
  if (path === null) {
    return res.status(404).json({ ok: false, code: 'not_found', message: 'not found' });
  }
  const service = upstream();
  const query = new URLSearchParams();
  if (typeof req.query.limit === 'string' && /^\d{1,3}$/.test(req.query.limit)) {
    query.set('limit', req.query.limit);
  }
  if (typeof req.query.name === 'string' && NAME.test(req.query.name)) {
    query.set('name', req.query.name);
  }
  const hasBody = req.method === 'POST' || req.method === 'PUT';
  try {
    const response = await fetch(
      `${service.base}${path}${query.size > 0 ? `?${query.toString()}` : ''}`,
      {
        method: req.method,
        headers: {
          authorization: `Bearer ${service.key}`,
          ...identityHeaders(req.user, { aud: AUDIENCE }),
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = {
        ok: false,
        code: 'bad_gateway',
        message: 'the skills service answered something unreadable',
      };
    }
    return res.status(response.status).json(body);
  } catch (error) {
    logger.error(`[tenant/team-skills] the skills service is unreachable: ${error.message}`);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', message: 'the skills service is not answering' });
  }
});

module.exports = router;
