/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/mail.md.
 *
 * What the Settings area's Email page asks the head, which alone sends mail. Mounted at `/api/tenant/mail`; every call needs a session
 * and answers 404 unless the tenant layer is on. The settings themselves are saved like every other (`PUT` of the tenant file through
 * the Settings service).
 *
 *   GET  /        `settings.read`: whether mail is on, whether a password is saved, whether the person is the owner and their address
 *   POST /test    the owner: `{ host, port, security, from, user?, password? }` sends a test message to the owner's own address over
 *                 that server, saved or not. Without `password` the saved one is used, and only for the saved host, port, security and user
 *   POST /dns     `settings.read`: `{ from, dkimSelector? }` the records the sender's domain needs and what DNS answers now
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { personLanguage } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { can, isOwner, tenantActive } = require('~/server/services/tenantAccess');
const { defaultMailer, mailSettings, publicUrl } = require('~/server/services/tenantMail');
const { checkDns } = require('~/server/services/tenantMailDns');
const tenantInviteLimiter = require('~/server/middleware/limiters/tenantInviteLimiter');

const HOST = /^[A-Za-z0-9.:_-]{1,253}$/;
const ADDRESS = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,255}$/;
const SECURITY = ['starttls', 'tls', 'none'];
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

const refuse = (res, status, code) => res.status(status).json({ code, message: code });
const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The server a test goes to, from the page's draft; a code where it cannot be used. */
function draftOf(body) {
  const host = text(body?.host);
  const from = text(body?.from).toLowerCase();
  const user = text(body?.user);
  const port = Number(body?.port ?? 587);
  const security = text(body?.security) || 'starttls';
  if (!HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { code: 'bad_server' };
  }
  if (!ADDRESS.test(from)) {
    return { code: 'bad_from' };
  }
  if (!SECURITY.includes(security) || (security === 'none' && user && !LOOPBACK.has(host))) {
    return { code: 'bad_security' };
  }
  const base = { host, port, security, from };
  if (!user) {
    return { settings: base };
  }
  const typed = typeof body.password === 'string' ? body.password : '';
  if (typed) {
    return { settings: { ...base, user, password: typed } };
  }
  /* The saved password goes to the server it was saved for, and nowhere else. */
  const saved = mailSettings();
  const same =
    saved?.host === host &&
    saved.port === port &&
    saved.security === security &&
    saved.user === user;
  return same && saved.password
    ? { settings: { ...base, user, password: saved.password } }
    : { code: 'no_password' };
}

/** @param {{ mailer?: () => ReturnType<typeof defaultMailer>, dns?: typeof checkDns, limiter?: import('express').RequestHandler }} [options] what a spec replaces */
function createRouter({
  mailer = defaultMailer,
  dns = checkDns,
  limiter = tenantInviteLimiter,
} = {}) {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    return tenantActive() ? next() : refuse(res, 404, 'not_found');
  });
  router.use(express.json({ limit: '8kb' }));
  router.use(requireJwtAuth);

  router.get('/', (req, res) => {
    if (!can(req.user, 'settings.read')) {
      return refuse(res, 403, 'forbidden');
    }
    const saved = mailSettings();
    return res.json({
      on: saved !== null && publicUrl() !== null,
      publicAddress: publicUrl() !== null,
      owner: isOwner(req.user),
      email: req.user.email,
      passwordSaved: Boolean(process.env.TENANT_MAIL_PASSWORD_B64),
    });
  });

  router.post('/test', limiter, async (req, res) => {
    if (!isOwner(req.user)) {
      return refuse(res, 403, 'not_owner');
    }
    const draft = draftOf(req.body);
    if (!draft.settings) {
      return refuse(res, 400, draft.code);
    }
    if (publicUrl() === null) {
      return refuse(res, 409, 'no_public_address');
    }
    try {
      const outcome = await mailer().send({
        to: req.user.email,
        kind: 'test',
        language: personLanguage(req.headers),
        draft: draft.settings,
      });
      return res.json({ ...outcome, to: req.user.email });
    } catch (error) {
      logger.error(`[tenant/mail] the test could not be sent: ${error?.message ?? error}`);
      return refuse(res, 500, 'failed');
    }
  });

  router.post('/dns', limiter, async (req, res) => {
    if (!can(req.user, 'settings.read')) {
      return refuse(res, 403, 'forbidden');
    }
    try {
      const result = await dns({
        from: text(req.body?.from),
        dkimSelector: req.body?.dkimSelector,
      });
      return result ? res.json(result) : refuse(res, 400, 'bad_from');
    } catch (error) {
      logger.error(`[tenant/mail] the DNS check failed: ${error?.message ?? error}`);
      return refuse(res, 502, 'failed');
    }
  });

  return router;
}

const router = createRouter();
router.createRouter = createRouter;

module.exports = router;
