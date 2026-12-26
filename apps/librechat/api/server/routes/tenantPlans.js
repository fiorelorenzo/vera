/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/planning.md in the Vera repo.
 *
 * The plans of the project page and of a chat, server half: a proxy to the host's planning service (`TENANT_PLANNING_URL`,
 * loopback), which decides what a person reaches. The head says who is asking with the signed identity of the session
 * (audience `planning`, no voice: the person's own). Answers 404 unless `TENANT_PLANNING_URL` and `PLANNING_API_KEY` are set.
 * There is no answer route here: a plan's question is answered like any other (`tenantAsks.js`). The proposal's tree is
 * edited, approved and asked to change here, each by the person who started the plan alone, which the service checks.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const TIMEOUT_MS = 10_000;
const ONE = /^\/plan-[0-9a-f]{16}$/;
const ACTION = /^\/plan-[0-9a-f]{16}\/(?:retry|drop|edit|change|keep|approve|seen|undo)$/;

const router = express.Router();

const service = () => {
  const url = (process.env.TENANT_PLANNING_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.PLANNING_API_KEY ?? '').trim();
  return url !== '' && key !== '' ? { url, key } : null;
};

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return service() ? next() : res.status(404).json({ error: 'not found' });
});
router.use(requireJwtAuth);

router.use(async (req, res) => {
  const listing = req.method === 'GET' && req.path === '/';
  const reading = listing || (req.method === 'GET' && ONE.test(req.path));
  if (!reading && !(req.method === 'POST' && ACTION.test(req.path))) {
    return res.status(404).json({ error: 'not found' });
  }
  const identity = identityHeaders(req.user, { aud: 'planning' });
  if (Object.keys(identity).length === 0) {
    return res.status(403).json({ error: 'this session cannot be identified' });
  }
  const query = new URLSearchParams();
  for (const name of ['project', 'conversation']) {
    if (listing && typeof req.query[name] === 'string') {
      query.set(name, req.query[name]);
    }
  }
  const { url, key } = service();
  try {
    const answer = await fetch(
      `${url}/v1/plans${listing ? '' : req.path}${query.size > 0 ? `?${query}` : ''}`,
      {
        method: req.method,
        headers: {
          authorization: `Bearer ${key}`,
          ...identity,
          ...(reading ? {} : { 'content-type': 'application/json' }),
        },
        ...(reading ? {} : { body: JSON.stringify(req.body ?? {}) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    return res.status(answer.status).json(await answer.json());
  } catch (error) {
    logger.error(`[tenant/plans] the planning service is unreachable: ${error.message}`);
    return res.status(502).json({ error: 'the planning service is not answering' });
  }
});

module.exports = router;
