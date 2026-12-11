/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md ("Quick prompts").
 *
 * The quick prompts of the signed-in person (LOR-762, `docs/design/brief-quick-prompts.md`):
 *
 *   GET    /api/tenant/quick-prompts    { prompts: [{ text, source }], origin }: the set the job wrote for this person, or the tenant's
 *                                       fixed prompts for a person with no conversation yet. One document read; no model is called.
 *   DELETE /api/tenant/quick-prompts    "Clear suggestions": deletes this person's set and stops the job for them. Their own data, the
 *                                       one write this feature adds.
 *
 * Both answer 404 unless `features.quickPrompts` rendered `TENANT_QUICK_PROMPTS`, and both are for the signed-in person only: the
 * person is `req.user` of the verified session, never a query or a body.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { isQuickPromptsEnabled } = require('~/server/services/quickPrompts/config');
const { readPrompts, clearSet } = require('~/server/services/quickPrompts');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!isQuickPromptsEnabled()) {
    return res.status(404).json({ error: 'not found' });
  }
  return next();
});

router.use(requireJwtAuth);

router.get('/', async (req, res) => {
  try {
    return res.json(await readPrompts(req.user));
  } catch (error) {
    // The screen is the same as before the feature: a read that fails draws nothing.
    logger.warn(`[tenant/quick-prompts] the set could not be read: ${error?.message ?? error}`);
    return res.json({ prompts: [], origin: 'person' });
  }
});

router.delete('/', async (req, res) => {
  try {
    await clearSet(String(req.user.id ?? req.user._id));
    return res.json({ ok: true });
  } catch (error) {
    logger.error(`[tenant/quick-prompts] the set could not be cleared: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not clear the suggestions' });
  }
});

module.exports = router;
