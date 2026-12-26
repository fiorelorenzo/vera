/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The signed-in person's own switch for Vera's rounds:
 *
 *   GET /api/tenant/initiative   { available, enabled }: whether the installation has them on (asked now, so an administrator's
 *                                change shows at once) and whether this person does
 *   PUT /api/tenant/initiative   { enabled }: sets this person's switch
 *   GET /api/tenant/initiative/matters   { line, rows, checked }: what the rounds hold for this person (`services/initiative/feed.js`),
 *                                empty while the rounds do not run for them
 *   POST /api/tenant/initiative/matters/:id   { action: 'done' | 'put_off' | 'not_interested' }: what the person says of one of
 *                                their matters, recorded on it; put off returns the next morning
 *
 * The person is `req.user` of the verified session, never a query or a body.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { fetchInitiative, fetchInitiativeSources } = require('~/server/services/tenantChoices');
const { feedFor } = require('~/server/services/initiative/feed');
const { askedRefs } = require('~/server/services/initiative/asked');
const { initiativeOn, personWants } = require('~/server/services/initiative');
const { MORNING_HOUR, localTime, zoneOf } = require('~/server/services/initiative/timezone');
const { answerMatter } = require('~/server/services/matters');
const { updateUser } = require('~/models');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return next();
});

router.use(requireJwtAuth);

router.get('/', async (req, res) => {
  try {
    const [installation, enabled] = await Promise.all([
      fetchInitiative(req.user),
      personWants(req.user.id),
    ]);
    return res.json({ available: installation?.on === true, enabled });
  } catch (error) {
    logger.error(`[tenant/initiative] could not be read: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not read the setting' });
  }
});

router.get('/matters', async (req, res) => {
  try {
    const voices = (await initiativeOn(req.user)) ? await fetchInitiativeSources(req.user) : null;
    if (voices == null) {
      return res.json({ line: null, rows: [], checked: [] });
    }
    const { getAppConfig } = require('~/server/services/Config/app');
    const appConfig = await getAppConfig({ baseOnly: true });
    const labels = Object.fromEntries(
      (appConfig?.modelSpecs?.list ?? []).map((spec) => [spec.name, spec.label]),
    );
    return res.json(
      await feedFor({
        userId: req.user.id,
        voices: voices.map((voice) => voice.id),
        labels,
        asked: await askedRefs(req.user),
        zone: await zoneOf(req.user),
      }),
    );
  } catch (error) {
    logger.error(`[tenant/initiative] the matters could not be read: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not read the matters' });
  }
});

/** The state each thing the person says of a matter puts it in. */
const ACTIONS = { done: 'used', put_off: 'put_off', not_interested: 'refused' };

/** The next morning in the person's time zone: when a matter put off comes back. */
async function nextMorning(person, now) {
  const { hour, minute } = localTime(await zoneOf(person), now);
  return new Date(now + ((24 - hour + MORNING_HOUR) * 60 - minute) * 60_000);
}

router.post('/matters/:id', express.json({ limit: '1kb' }), async (req, res) => {
  const { action } = req.body ?? {};
  if (!Object.hasOwn(ACTIONS, action) || !/^[0-9a-f]{64}$/.test(req.params.id)) {
    return res.status(400).json({ error: 'action must be done, put_off or not_interested' });
  }
  try {
    const returnAt = action === 'put_off' ? await nextMorning(req.user, Date.now()) : undefined;
    /** Only a matter of this person is found: the store carries the person in every query. */
    const moved = await answerMatter(req.user.id, req.params.id, ACTIONS[action], { returnAt });
    return moved ? res.json({ ok: true }) : res.status(404).json({ error: 'no such matter' });
  } catch (error) {
    logger.error(`[tenant/initiative] a matter could not be moved: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not record that' });
  }
});

router.put('/', express.json({ limit: '1kb' }), async (req, res) => {
  const { enabled } = req.body ?? {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be true or false' });
  }
  try {
    await updateUser(req.user.id, { 'personalization.initiative': enabled });
    return res.json({ enabled });
  } catch (error) {
    logger.error(`[tenant/initiative] could not be saved: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not save the setting' });
  }
});

module.exports = router;
