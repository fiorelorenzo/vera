/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The screens a new account walks before its first chat. The person is `req.user` of the verified session, never a query or a
 * body, and a guest has none. An account is in them while its record holds the screen it is at
 * (`personalization.firstMinutes`, written as the account is made); nothing here ever opens them again.
 *
 *   GET    /api/tenant/first-minutes   { step, ready, admin }: the screen they are at (null once over, and on an older
 *                                      account), whether a model can answer them, and whether choosing the models is theirs
 *   PUT    /api/tenant/first-minutes   { step }: the screen they are at now; 409 when they are not in them
 *   DELETE /api/tenant/first-minutes   finished or left: they are over
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { isGuest, isPerson } = require('~/server/services/guestRole');
const { can } = require('~/server/services/tenantAccess');
const { STEPS, canAnswer } = require('~/server/services/firstMinutes');
const { setUserFirstMinutes } = require('~/models');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return next();
});

router.use(requireJwtAuth, (req, res, next) =>
  isGuest(req.user) ? res.status(404).json({ error: 'not found' }) : next(),
);

router.get('/', configMiddleware, async (req, res) => {
  const step = req.user.personalization?.firstMinutes ?? null;
  /* Somebody only in a team brings their own key, which the chat asks them for: nothing to wait on. */
  if (step === null || isPerson(req.user)) {
    return res.json({ step, ready: true, admin: false });
  }
  try {
    const ready = await canAnswer(req);
    return res.json({ step, ready, admin: can(req.user, 'settings.write') });
  } catch (error) {
    logger.error(`[tenant/first-minutes] could not be read: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not read the first minutes' });
  }
});

/** Writes the screen, or `null` for over; 500 when the record cannot be written. */
const write = async (req, res, step) => {
  try {
    const updated = await setUserFirstMinutes(req.user.id, step);
    if (step !== null && updated === null) {
      return res.status(409).json({ error: 'you are not in the first minutes' });
    }
    return res.status(204).end();
  } catch (error) {
    logger.error(`[tenant/first-minutes] could not be saved: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not save that' });
  }
};

router.put('/', express.json({ limit: '1kb' }), (req, res) => {
  const { step } = req.body ?? {};
  if (!STEPS.includes(step)) {
    return res.status(400).json({ error: `step must be one of ${STEPS.join(', ')}` });
  }
  return write(req, res, step);
});

router.delete('/', (req, res) => write(req, res, null));

module.exports = router;
