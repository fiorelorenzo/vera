/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The signed-in person's own switch for Vera's rounds:
 *
 *   GET /api/tenant/initiative   { available, enabled }: whether the installation has them on (asked now, so an administrator's
 *                                change shows at once) and whether this person does
 *   PUT /api/tenant/initiative   { enabled }: sets this person's switch
 *   GET /api/tenant/initiative/matters   { line, rows, checked }: what the rounds hold for this person (`services/initiative/feed.js`),
 *                                empty while the rounds do not run for them
 *
 * The person is `req.user` of the verified session, never a query or a body.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { fetchInitiative, fetchInitiativeSources } = require('~/server/services/tenantChoices');
const { feedFor } = require('~/server/services/initiative/feed');
const { personWants } = require('~/server/services/initiative');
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
    const [installation, enabled] = await Promise.all([
      fetchInitiative(req.user),
      personWants(req.user.id),
    ]);
    const voices =
      installation?.on === true && enabled ? await fetchInitiativeSources(req.user) : null;
    if (voices == null) {
      return res.json({ line: null, rows: [], checked: [] });
    }
    const { getAppConfig } = require('~/server/services/Config/app');
    const appConfig = await getAppConfig({ baseOnly: true });
    const labels = Object.fromEntries(
      (appConfig?.modelSpecs?.list ?? []).map((spec) => [spec.name, spec.label]),
    );
    return res.json(
      await feedFor({ userId: req.user.id, voices: voices.map((voice) => voice.id), labels }),
    );
  } catch (error) {
    logger.error(`[tenant/initiative] the matters could not be read: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not read the matters' });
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
