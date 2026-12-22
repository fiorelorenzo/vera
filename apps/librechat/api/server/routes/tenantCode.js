/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/code.md, "In the chat".
 *
 * A signed-in person's delegated cards, asked of Vera Code's service with the head's key in their name (`/head/*`): the run a card in the chat
 * draws live and its stop, the cards filed without asking them, and whether they are told once a day. The person comes from the session.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');

const TIMEOUT_MS = 10_000;
const CARD = /^[A-Za-z0-9._#-]{1,80}$/;

const router = express.Router();
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
router.use(requireJwtAuth, express.json({ limit: '4kb' }));

/** Asks the service `op` for the person of the session; its status and body are answered as they are. */
const ask = (op, fields) => async (req, res) => {
  const url = (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.CODE_SERVICE_KEY ?? '').trim();
  if (url === '' || key === '') {
    return res.status(404).json({ code: 'CODE_NOT_CONFIGURED' });
  }
  const given = fields(req);
  if (given === null) {
    return res.status(400).json({ code: 'INVALID' });
  }
  try {
    const answer = await fetch(`${url}/head/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...given, email: req.user.email }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.status(answer.status).json(await answer.json());
  } catch (error) {
    logger.error(`[tenantCode] the code service could not be asked: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
};

const card = (req) => (CARD.test(req.params.card) ? { card: req.params.card } : null);

router.get('/runs/:card', ask('run', card));
router.post(
  '/runs/:card/stop',
  ask('stop', (req) => {
    const named = card(req);
    return named && typeof req.body?.run === 'string' ? { ...named, run: req.body.run } : null;
  }),
);
router.get(
  '/filed',
  ask('filed', () => ({})),
);
router.post(
  '/filed/:card/dismiss',
  ask('dismiss', (req) => (CARD.test(req.params.card) ? { id: req.params.card } : null)),
);
router.post(
  '/digest',
  ask('digest', (req) => {
    const { on, zone } = req.body ?? {};
    return typeof on === 'boolean'
      ? { on, ...(typeof zone === 'string' ? { zone: zone.slice(0, 64) } : {}) }
      : null;
  }),
);

module.exports = router;
