/**
 * TENANT-ONLY. Never goes upstream.
 *
 * `POST /api/tenant/config/reload`: the host asks the running head to take the configuration it just rendered
 * (`services/tenantConfigReload.js`). No session: the bearer is the key the head shares with the Settings service
 * (`TENANT_SETTINGS_API_KEY`), and without one the route does not exist.
 */
const express = require('express');
const { timingSafeEqual, createHash } = require('node:crypto');
const { logger } = require('@librechat/data-schemas');
const { reload } = require('~/server/services/tenantConfigReload');

const router = express.Router();
const digest = (value) => createHash('sha256').update(value).digest();

router.post('/reload', async (req, res, next) => {
  const key = process.env.TENANT_SETTINGS_API_KEY;
  if (!key) {
    return next();
  }
  if (!timingSafeEqual(digest(req.get('authorization') ?? ''), digest(`Bearer ${key}`))) {
    return res.status(401).json({ ok: false });
  }
  try {
    const answer = await reload(String(req.get('x-vera-config-sha256') ?? ''));
    logger.info(
      answer.applied
        ? `[tenantConfig] configuration taken with no restart${answer.added.length ? `, connectors added: ${answer.added.join(', ')}` : ''}`
        : `[tenantConfig] configuration not taken: ${answer.reason}`,
    );
    return res.json(answer);
  } catch (error) {
    logger.error('[tenantConfig] the configuration could not be taken', error);
    return res.json({ applied: false, reason: 'the head failed while taking it' });
  }
});

module.exports = router;
