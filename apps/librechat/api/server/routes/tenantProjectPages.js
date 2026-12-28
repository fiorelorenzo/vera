/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The project page's pages, server half: a proxy to the host's projects service (`TENANT_PROJECTS_URL`, loopback,
 * `docs/develop/servers/projects.md`), which owns each project's repository and decides what a person reaches. The head says WHO is asking
 * with the signed identity of the signed-in person (audience `projects`, no voice: the page is the person's), and nothing else.
 * Behind `requireJwtAuth`; answers 404 unless `TENANT_PROJECTS_URL` and `PROJECTS_API_KEY` are both set, read per request.
 *
 * Only the routes in `ROUTES` are forwarded, by method and exact shape; the person's `Authorization` and cookies never are.
 */
const express = require('express');
const { Readable } = require('node:stream');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { projectsService } = require('~/server/services/projectPages');

const router = express.Router();

const TIMEOUT_MS = 30_000;
/** As the head's own parser, which reads a JSON body first: a page of escapes beyond it is refused there. */
const MAX_BODY = '3mb';
const ID = '([0-9a-f]{24}|frame)';
const at = (path) => new RegExp(`^/${ID}/${path}$`);

/** `[method, path]`: the service serves `/v1/projects<path>` for each. */
const ROUTES = [
  ['GET', at('(?:pages|page|file|history|brief|proposals)')],
  ['PUT', at('page')],
  ['DELETE', at('page')],
  ['POST', at('(?:undo|first-brief|first-brief/arm|proposals/[0-9a-f]{16})')],
];
const QUERY = ['path', 'limit'];

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (projectsService() == null) {
    return res.status(404).json({ error: 'not found' });
  }
  return next();
});

router.use(requireJwtAuth);
router.use(express.json({ limit: MAX_BODY }));

router.use(async (req, res) => {
  if (!ROUTES.some(([method, pattern]) => method === req.method && pattern.test(req.path))) {
    return res.status(404).json({ error: 'not found' });
  }
  const identity = identityHeaders(req.user, { aud: 'projects' });
  if (Object.keys(identity).length === 0) {
    return res.status(403).json({ error: 'this session cannot be identified' });
  }
  const service = projectsService();
  const query = new URLSearchParams();
  for (const name of QUERY) {
    if (typeof req.query[name] === 'string') {
      query.set(name, req.query[name]);
    }
  }
  const hasBody = req.method !== 'GET';
  try {
    const response = await fetch(
      `${service.url}/v1/projects${req.path}${query.size > 0 ? `?${query}` : ''}`,
      {
        method: req.method,
        headers: {
          authorization: `Bearer ${service.token}`,
          ...identity,
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    res.status(response.status);
    for (const header of ['content-type', 'content-disposition', 'x-content-type-options']) {
      const value = response.headers.get(header);
      if (value) {
        res.set(header, value);
      }
    }
    if (!response.body) {
      return res.end();
    }
    return Readable.fromWeb(response.body).pipe(res);
  } catch (error) {
    logger.error(`[tenant/project-pages] the projects service is unreachable: ${error.message}`);
    return res.status(502).json({ error: 'the projects service is not answering' });
  }
});

module.exports = router;
