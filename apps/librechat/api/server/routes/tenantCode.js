/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "In the chat".
 *
 * A signed-in person's delegated cards, asked of Vera Code's service with the head's key in their name (`/head/*`): the run a card in the chat
 * draws live and its stop, the queue's page, the cards filed without asking them, and whether they are told once a day. The person comes from
 * the session.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { can } = require('~/server/services/tenantAccess');
const { listAllMachines } = require('~/server/services/machines');

const TIMEOUT_MS = 10_000;
const CARD = /^[A-Za-z0-9._#-]{1,80}$/;

const router = express.Router();
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
router.use(requireJwtAuth, express.json({ limit: '4kb' }));

/** Whether this person may change the most cards at once, which is a setting of the installation (`code.limits.atOnce`). */
const setsLimit = (user) =>
  Boolean(process.env.TENANT_SETTINGS_URL && process.env.TENANT_SETTINGS_API_KEY) &&
  can(user, 'settings.write');

/** Asks the service `op` for the person of the session; its status and body are answered as they are, with `also` of the head's own. */
const ask = (op, fields, also) => async (req, res) => {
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
    const body = await answer.json();
    return res.status(answer.status).json(answer.ok && also ? { ...body, ...also(req) } : body);
  } catch (error) {
    logger.error(`[tenantCode] the code service could not be asked: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
};

const card = (req) => (CARD.test(req.params.card) ? { card: req.params.card } : null);

/**
 * What Settings, Code shows that is not in the tenant file, for who holds `settings.read`: whether each tracker answers, and the paired
 * machines. A machine is named only to who holds `users.manage`, as everyone's machines are (`tenantMachines.js`); `machines` is null for
 * anyone else.
 */
router.get('/setup', async (req, res) => {
  if (!can(req.user, 'settings.read')) {
    return res.status(403).json({ code: 'FORBIDDEN' });
  }
  const url = (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, '');
  if (url === '') {
    return res.status(404).json({ code: 'CODE_NOT_CONFIGURED' });
  }
  try {
    const answer = await fetch(`${url}/status`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!answer.ok) {
      throw new Error(`status ${answer.status}`);
    }
    const { trackers, runners } = await answer.json();
    return res.json({
      trackers: trackers.map(({ id, ok, problem }) => ({ id, ok, problem })),
      machines: can(req.user, 'users.manage') ? await pairedMachines(runners) : null,
    });
  } catch (error) {
    logger.error(`[tenantCode] the code service's status could not be read: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
});

/** The machines whose runner is switched on, each with what the service last heard of it. A runner is `<user>/<machine>` (`codeRunner.js`). */
async function pairedMachines(runners) {
  const heard = new Map(runners.map((runner) => [runner.id, runner]));
  return (await listAllMachines())
    .filter((machine) => machine.services.code && !machine.revokedAt)
    .map((machine) => {
      const runner = heard.get(`${machine.userId}/${machine.id}`);
      return {
        key: `${machine.userId}/${machine.id}`,
        name: machine.name,
        online: runner?.online === true,
        running: runner?.running ?? 0,
        seenAt: runner?.seenAt ?? null,
        memoryMb: runner?.memoryMb ?? null,
        ceiling: runner && !runner.followsSettings ? runner.capacity || null : null,
        /* Why it takes no card, in the runner's own words: its container engine does not answer. */
        unable: runner?.canRun === false ? (runner.reason ?? '') : null,
      };
    });
}

/** A card as the queue names it (`<installation>:<id>`, which a tracker's own ids shape) or by its identifier. */
const queued = (req) => {
  const named = req.body?.card;
  return typeof named === 'string' && named !== '' && named.length <= 300 ? { card: named } : null;
};

router.get(
  '/queue',
  ask(
    'queue',
    () => ({}),
    (req) => ({ canSetLimit: setsLimit(req.user) }),
  ),
);
router.post(
  '/queue/first',
  ask('first', (req) => {
    const named = queued(req);
    return named && typeof req.body.on === 'boolean' ? { ...named, on: req.body.on } : null;
  }),
);
router.post('/queue/link', ask('link', queued));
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
