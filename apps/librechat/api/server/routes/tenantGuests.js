/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Guests").
 *
 * Inviting a guest from outside the installation from a share dialog, and seeing and ending one's own. Mounted at `/api/tenant/guests`; every call answers 404
 * unless the tenant layer is on (`TENANT_ACCESS`).
 *
 *   GET    /                    the signed-in person's own active guests (`{ id, email, name, scope, expiresAt }`) and the installation's limits
 *   POST   /  { email, days?, scope? }   `sharing.guests`: makes the guest and answers `{ guest, link, linkExpiresAt, existing }`; the link is shown once, only its hash is
 *                               stored. Asking again for one's own active guest adds to what it was shared and answers `link: null`
 *   DELETE /:id                 ends one of the person's own guests now (an administrator who manages people may end anyone's)
 *   GET    /all                 `users.manage`: every active guest, and those that ended or ran out in the last 30 days, with the inviter, what was shared, the dates and how
 *                               many days more each may be given, and the installation's limits
 *   POST   /:id/extend  { days }   `users.manage`: gives an active guest `days` more, never past the longest a guest lasts counted from its invitation (400 `beyond_cap` with `remaining`)
 *
 * Each invitation, extension and ending is told to the Settings service once it is done (`POST /v1/guests/event`), which makes it one entry of History. Telling is not part of
 * the action: when the Settings service does not answer, the guest stays as the head made it and the failure is logged.
 *
 * Who the guest is, what it may read and when it ends are not inputs of any call but the address and the days: the role is the built-in `GUEST`, the inviter is the verified session.
 * A guest's own session is refused here, like on every route its allowlist does not name (`middleware/guestSession.js`).
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { requireJwtAuth } = require('~/server/middleware');
const { tenantActive } = require('~/server/services/tenantAccess');
const { defaultGuests } = require('~/server/services/tenantGuests');
const { defaultMailer, mailOn } = require('~/server/services/tenantMail');
const { defaultAccountMail } = require('~/server/services/tenantAccountMail');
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
    ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
  });

/**
 * Tells the Settings service what was done to a guest, as the person who did it, so History shows it. Best effort: nothing it answers changes the guest.
 * @param {object} user the signed-in person
 * @param {{ action: 'invite' | 'extend' | 'end', email: string, days?: number, scope?: string[], expiresAt?: Date | string, by?: string }} event
 */
async function tellSettings(user, event) {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  if (base === '' || key === '') {
    return;
  }
  try {
    const response = await fetch(`${base}/v1/guests/event`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        ...identityHeaders(user, { aud: 'settings' }),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        ...event,
        expiresAt: event.expiresAt == null ? undefined : new Date(event.expiresAt).toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      logger.warn(
        `[tenant/guests] History was not told of a guest ${event.action}: ${response.status}`,
      );
    }
  } catch (error) {
    logger.warn(
      `[tenant/guests] History was not told of a guest ${event.action}: ${error?.message ?? error}`,
    );
  }
}

/**
 * @param {{ guests?: () => ReturnType<typeof defaultGuests>, limiter?: import('express').RequestHandler, tell?: typeof tellSettings,
 *   mailer?: () => ReturnType<typeof defaultMailer>, accountMail?: () => ReturnType<typeof defaultAccountMail> }} [options] what a spec replaces
 */
function createRouter({
  guests = defaultGuests,
  limiter = tenantInviteLimiter,
  tell = tellSettings,
  mailer = defaultMailer,
  accountMail = defaultAccountMail,
} = {}) {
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

  router.get('/all', async (req, res) => {
    try {
      const result = await guests().listAll({ actor: req.user });
      if (!result.ok) {
        return reply(res, result);
      }
      const { ok: _ok, ...state } = result;
      if (mailOn()) {
        const last = await mailer().lastSends(state.guests.map((guest) => guest.email));
        state.guests = state.guests.map((guest) =>
          last[guest.email] ? { ...guest, mail: last[guest.email] } : guest,
        );
      }
      return res.json(state);
    } catch (error) {
      logger.error(`[tenant/guests] the guests could not be listed: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.post('/:id/extend', async (req, res) => {
    try {
      if (!OBJECT_ID.test(req.params.id)) {
        return res.status(404).json({ code: 'not_found', message: 'not_found' });
      }
      const result = await guests().extend({
        actor: req.user,
        userId: req.params.id,
        days: req.body?.days,
      });
      if (!result.ok) {
        return reply(res, result);
      }
      await tell(req.user, {
        action: 'extend',
        email: result.guest.email,
        days: req.body.days,
        expiresAt: result.guest.expiresAt,
      });
      return res.json({ guest: result.guest });
    } catch (error) {
      logger.error(`[tenant/guests] a guest could not be extended: ${error?.message ?? error}`);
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
      if (!result.existing) {
        await tell(req.user, {
          action: 'invite',
          email: result.guest.email,
          days: result.guest.days,
          scope: result.guest.scope,
          expiresAt: result.guest.expiresAt,
        });
      }
      const mail =
        result.token && mailOn()
          ? await accountMail().link({
              kind: 'guest',
              email: result.guest.email,
              token: result.token,
              expiresAt: result.linkExpiresAt,
              guestUntil: result.guest.expiresAt,
              by: String(req.user.id),
            })
          : undefined;
      return res.status(result.existing ? 200 : 201).json({
        guest: result.guest,
        existing: result.existing,
        link: result.token ? `${linkBase(req)}/invite#${result.token}` : null,
        linkExpiresAt: result.linkExpiresAt,
        ...(mail ? { mail } : {}),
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
      if (!result.ok) {
        return reply(res, result);
      }
      await tell(req.user, { action: 'end', email: result.email, by: result.by });
      /* Told when this press ended it: ending it again tells nobody. */
      if (result.first) {
        void accountMail().ended(result.email, String(req.user.id));
      }
      return res.json({ ok: true, failures: result.failures });
    } catch (error) {
      logger.error(`[tenant/guests] a guest could not be ended: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  return router;
}

const router = createRouter();
router.createRouter = createRouter;
router.tellSettings = tellSettings;

module.exports = router;
