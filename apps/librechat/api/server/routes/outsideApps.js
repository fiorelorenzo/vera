/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Who is in".
 *
 * The apps a person let in, behind the head's session (a guest is refused by the guest gate). Closing is for good and takes effect at
 * the app's next call: nothing issued under the access is found again. It is allowed to a person who may no longer let apps in too.
 *
 *   GET    /api/tenant/outside/apps       { apps: [{ id, name, publisher, known, createdAt, expiresAt, lastUsedAt, endedAt, endedReason }] }:
 *                                         those in now and those that ended in the last 30 days
 *   DELETE /api/tenant/outside/apps/:id   closes one; 404 for an id that is not an open access of this person
 *   DELETE /api/tenant/outside/apps       closes every one: { closed }
 *   POST   /api/tenant/outside/apps/:id/memories   { remove }: removes what that access saved into the person's memory, or puts it
 *                                         back: { saved, removed, saving, working? }, 202 while it is still at it. An app that
 *                                         saved something has `memories` in the list above.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { outsideConfig } = require('~/server/services/outside/config');
const { KNOWN } = require('~/server/services/outside/apps');
const access = require('~/server/services/outside/access');
const remembered = require('~/server/services/outside/remembered');

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const recent = () => new Date(Date.now() - RECENT_MS);

const router = express.Router();

router.use((_req, res, next) => (outsideConfig() ? next() : res.status(404).end()));
router.use(requireJwtAuth);

const handled = (handler) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    return await handler(req, res);
  } catch (error) {
    logger.error(`[outside] the person's apps failed: ${error.message}`);
    return res.status(500).json({ code: 'OUTSIDE_UNAVAILABLE' });
  }
};

/** The host that publishes the app's description, or null for an id that is not an address. */
const publisherOf = (clientId) => URL.parse(clientId)?.host ?? null;

router.get(
  '/',
  handled(async (req, res) => {
    const records = await access.recordsOf(req.user.id, recent());
    const saved = await remembered.savedBy(
      req.user,
      records.map((record) => record.grantId),
    );
    return res.json({
      apps: records.map((record) => ({
        id: record.grantId,
        name: record.name,
        publisher: publisherOf(record.clientId),
        known: KNOWN.has(record.clientId),
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        lastUsedAt: record.lastUsedAt,
        endedAt: record.endedAt,
        endedReason: record.endedReason,
        ...(saved.has(record.grantId) ? { memories: saved.get(record.grantId) } : {}),
      })),
    });
  }),
);

router.delete(
  '/',
  handled(async (req, res) => res.json({ closed: await access.endForUser(req.user.id, 'closed') })),
);

router.delete(
  '/:id',
  handled(async (req, res) => {
    const records = await access.recordsOf(req.user.id, new Date());
    if (!records.some(({ grantId, endedAt }) => grantId === req.params.id && endedAt == null)) {
      return res.status(404).json({ code: 'NOT_FOUND' });
    }
    await access.end(req.params.id, 'closed');
    return res.json({ closed: 1 });
  }),
);

router.post(
  '/:id/memories',
  handled(async (req, res) => {
    const { remove } = req.body ?? {};
    if (typeof remove !== 'boolean') {
      return res.status(400).json({ code: 'INVALID_REQUEST' });
    }
    const records = await access.recordsOf(req.user.id, recent());
    if (!records.some(({ grantId }) => grantId === req.params.id)) {
      return res.status(404).json({ code: 'NOT_FOUND' });
    }
    try {
      const { status, body } = await remembered.change(req.user, req.params.id, remove);
      return res.status(status).json(body);
    } catch (error) {
      if (error.paused) {
        return res.status(423).json({ code: 'MEMORY_PAUSED' });
      }
      if (error.busy) {
        return res.status(409).json({ code: 'MEMORY_BUSY' });
      }
      throw error;
    }
  }),
);

module.exports = router;
