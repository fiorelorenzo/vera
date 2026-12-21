/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Guests").
 *
 * Inviting a guest from outside the installation from a share dialog, and seeing and ending one's own. Mounted at `/api/tenant/guests`; every call answers 404
 * unless the tenant layer is on (`TENANT_ACCESS`).
 *
 *   GET    /                    the signed-in person's own active guests (`{ id, email, name, scope, expiresAt }`) and the installation's limits
 *   POST   /  { email, days?, scope? }   `sharing.guests`: makes the guest and answers `{ guest, link, linkExpiresAt, existing }`; the link is shown once, only its hash is
 *                               stored. Asking again for one's own active guest adds to what it was shared and answers `link: null`
 *   DELETE /:id                 ends one of the person's own guests now (an administrator who manages people may end anyone's)
 *
 * Who the guest is, what it may read and when it ends are not inputs of any call but the address and the days: the role is the built-in `GUEST`, the inviter is the verified session.
 * A guest's own session is refused here, like on every route its allowlist does not name (`middleware/guestSession.js`).
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { tenantActive } = require('~/server/services/tenantAccess');
const { defaultGuests } = require('~/server/services/tenantGuests');
const tenantInviteLimiter = require('~/server/middleware/limiters/tenantInviteLimiter');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** The address the link opens on: the install's own (`DOMAIN_CLIENT`), else the one the request came in on. */
function linkBase(req) {
  const configured = (process.env.DOMAIN_CLIENT ?? '').trim().replace(/\/+$/, '');
  return configured || `${req.protocol}://${req.get('host')}`;
}

const reply = (res, result) =>
  res.status(result.status).json({
    code: result.code,
    message: result.code,
    ...(result.maxDays ? { maxDays: result.maxDays } : {}),
    ...(result.limit ? { limit: result.limit } : {}),
  });

/** @param {{ guests?: () => ReturnType<typeof defaultGuests>, limiter?: import('express').RequestHandler }} [options] what a spec replaces */
function createRouter({ guests = defaultGuests, limiter = tenantInviteLimiter } = {}) {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!tenantActive()) {
      return res.status(404).json({ code: 'not_found', message: 'not found' });
    }
    return next();
  });
  router.use(express.json({ limit: '8kb' }));
  router.use(requireJwtAuth);

  router.get('/', async (req, res) => {
    try {
      const { ok: _ok, ...state } = await guests().list(req.user);
      return res.json(state);
    } catch (error) {
      logger.error(`[tenant/guests] the guests could not be listed: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.post('/', limiter, async (req, res) => {
    try {
      const result = await guests().invite({
        actor: req.user,
        email: req.body?.email,
        days: req.body?.days,
        scope: req.body?.scope,
      });
      if (!result.ok) {
        return reply(res, result);
      }
      return res.status(result.existing ? 200 : 201).json({
        guest: result.guest,
        existing: result.existing,
        link: result.token ? `${linkBase(req)}/invite#${result.token}` : null,
        linkExpiresAt: result.linkExpiresAt,
      });
    } catch (error) {
      logger.error(`[tenant/guests] a guest could not be invited: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.delete('/:id', async (req, res) => {
    try {
      if (!OBJECT_ID.test(req.params.id)) {
        return res.status(404).json({ code: 'not_found', message: 'not_found' });
      }
      const result = await guests().end({ actor: req.user, userId: req.params.id });
      return result.ok ? res.json({ ok: true, failures: result.failures }) : reply(res, result);
    } catch (error) {
      logger.error(`[tenant/guests] a guest could not be ended: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  return router;
}

const router = createRouter();
router.createRouter = createRouter;

module.exports = router;
