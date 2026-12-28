/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/settings.md ("Invite and reset links").
 *
 * Adding a person with a link, and resetting a lost password the same way (`docs/administer/multi-user.md`). Mounted at
 * `/api/tenant/invites`; every call answers 404 unless the tenant layer is on (`TENANT_ACCESS`).
 *
 *   POST   /                { email, kind: 'invite' | 'reset' }   `users.manage`: makes a link, answers `{ link, ... }` once; the
 *                           token is not stored, only its hash, so the link cannot be shown again. Where mail is configured the link is
 *                           mailed too and `mail` says what became of that (`tenantMail.js`). An invite of an address that holds a
 *                           person account answers no `link`: it goes to their mailbox alone. No reset is made for one.
 *   GET    /                `users.manage`: the links still pending, which listed people have an account and, with mail, what became of
 *                           the last mail to each
 *   DELETE /?email=&kind=    `users.manage`: stops a pending link
 *   POST   /inspect         { token }   no session: who the link is for, so the page can say it; one 404 for any link that does not work
 *   POST   /redeem          { token, password?, name? }   uses the link. An invite signs the person in (the refresh cookie the
 *                           login sets) and a reset does not. A person account is taken in by an invite with no password, signed
 *                           in as itself (`sign_in_to_accept` otherwise), and nobody is signed in by it (`kind: 'join'`)
 *
 * Who may make a link for whom is `mayManagePerson` (`tenantAccess.js`), checked from the verified session, never from the body.
 * The role is not in any request: it is read from the tenant file by the address. Nothing here logs a token.
 */
const express = require('express');
const { logger, installationWork } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const { tenantActive } = require('~/server/services/tenantAccess');
const { defaultInvites } = require('~/server/services/tenantInvites');
const { defaultMailer, mailOn } = require('~/server/services/tenantMail');
const { defaultAccountMail } = require('~/server/services/tenantAccountMail');
const tenantInviteLimiter = require('~/server/middleware/limiters/tenantInviteLimiter');

const MAX_BODY = '8kb';

/** The address the link opens on: the install's own (`DOMAIN_CLIENT`), else the one the request came in on. */
function linkBase(req) {
  const configured = (process.env.DOMAIN_CLIENT ?? '').trim().replace(/\/+$/, '');
  return configured || `${req.protocol}://${req.get('host')}`;
}

const reply = (res, result) =>
  res.status(result.status).json({
    code: result.code,
    message: result.code,
    /* The teams to leave first, told to their own member alone (`sign_in_to_accept` comes before). */
    ...(result.teams ? { teams: result.teams } : {}),
  });

/**
 * @param {{ invites?: () => ReturnType<typeof defaultInvites>, signIn?: (userId: unknown, res: object, req: object) => Promise<unknown>, limiter?: import('express').RequestHandler,
 *   mailer?: () => ReturnType<typeof defaultMailer>, accountMail?: () => ReturnType<typeof defaultAccountMail> }} [options]
 *   what a spec replaces: the invites service, the head's sign-in, the rate limit and the mail.
 */
function createRouter({
  invites = defaultInvites,
  signIn = (userId, res, req) =>
    require('~/server/services/AuthService').setAuthTokens(userId, res, null, req),
  limiter = tenantInviteLimiter,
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
  router.use(express.json({ limit: MAX_BODY }));

  // ---- no session: the page behind a link ----------------------------------------------------------------------------

  router.post('/inspect', limiter, async (req, res) => {
    try {
      const result = await invites().inspect(req.body?.token);
      if (!result.ok) {
        return reply(res, result);
      }
      const { kind, email, role, passwords, expiresAt, guestUntil, teamName, fromName } = result;
      return res.json({
        kind,
        email,
        passwords,
        expiresAt,
        ...(guestUntil ? { guestUntil } : {}),
        ...(kind === 'invite' && result.hasAccount
          ? { hasAccount: true, ended: result.ended, team: result.team }
          : {}),
        ...(kind === 'team'
          ? {
              teamName,
              fromName,
              people: result.people,
              roles: result.roles,
              hasAccount: result.hasAccount,
              guest: result.guest,
            }
          : { role }),
      });
    } catch (error) {
      logger.error(`[tenant/invites] a link could not be read: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.post('/redeem', limiter, optionalJwtAuth, async (req, res) => {
    try {
      /* TENANT-ONLY: whoever holds the link is signing in: it names the account, which may not exist yet. */
      const result = await installationWork('sign-in', () =>
        invites().redeem({
          token: req.body?.token,
          password: req.body?.password,
          name: req.body?.name,
          signedInAs: req.user?.id,
        }),
      );
      if (!result.ok) {
        return reply(res, result);
      }
      let signedIn = false;
      if (['invite', 'guest', 'team'].includes(result.kind)) {
        try {
          await installationWork('sign-in', () => signIn(result.userId, res, req));
          signedIn = true;
        } catch (error) {
          // The account exists and the password works: the person signs in by hand.
          logger.error(
            `[tenant/invites] the new account was not signed in: ${error?.message ?? error}`,
          );
        }
      }
      return res.json({ kind: result.kind, email: result.email, signedIn });
    } catch (error) {
      logger.error(`[tenant/invites] a link could not be used: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  // ---- an administrator ------------------------------------------------------------------------------------------------

  router.use(requireJwtAuth);

  router.get('/', async (req, res) => {
    try {
      const result = await invites().list(req.user);
      if (!result.ok) {
        return reply(res, result);
      }
      const { ok: _ok, ...state } = result;
      if (mailOn()) {
        const addresses = [...state.accounts, ...state.pending.map((link) => link.email)];
        state.mail = { last: await mailer().lastSends(addresses) };
      }
      return res.json(state);
    } catch (error) {
      logger.error(`[tenant/invites] the links could not be listed: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.post('/', async (req, res) => {
    try {
      const result = await invites().mint({
        actor: req.user,
        email: req.body?.email,
        kind: req.body?.kind,
      });
      if (!result.ok) {
        return reply(res, result);
      }
      const mail = mailOn() ? await accountMail().link(result) : undefined;
      return res.status(201).json({
        ...(result.mailOnly ? {} : { link: `${linkBase(req)}/invite#${result.token}` }),
        kind: result.kind,
        email: result.email,
        role: result.role,
        expiresAt: result.expiresAt,
        ...(mail ? { mail } : {}),
      });
    } catch (error) {
      logger.error(`[tenant/invites] a link could not be made: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  router.delete('/', async (req, res) => {
    try {
      const result = await invites().revoke({
        actor: req.user,
        email: req.query?.email,
        kind: req.query?.kind,
      });
      return result.ok ? res.json({ ok: true }) : reply(res, result);
    } catch (error) {
      logger.error(`[tenant/invites] a link could not be stopped: ${error?.message ?? error}`);
      return res.status(500).json({ code: 'failed', message: 'failed' });
    }
  });

  return router;
}

const router = createRouter();
router.createRouter = createRouter;

module.exports = router;
