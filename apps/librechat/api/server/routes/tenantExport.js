/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's own export").
 *
 * A person's own data (`services/tenantExport.js` prepares it), mounted under `/api/user`, for the signed-in person and nobody else:
 *
 *   GET  /export          where theirs stands: `{ available, state, requestedAt, readyAt?, expiresAt?, bytes?, skipped?, next?, proof, twoFactor }`.
 *   POST /export          asks for it. One being prepared or waiting is the answer; `429 too_soon` with `next` while another may not be asked.
 *   POST /export/ticket   a fresh proof of who they are, `{ password?, token?, backupCode? }`, answered with the archive's address and a key in a
 *                         cookie only this browser holds, good for a few minutes. An account with a password gives it, and its second factor
 *                         when it has one; an account without one (company sign-in) must have signed in within `RECENT_MS`.
 *   GET  /export/file     the archive, to whoever holds that cookie. A download is a navigation, which carries no session; nothing secret is in
 *                         the address, so it is worth nothing in a history or a log.
 */
const cookies = require('cookie');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { comparePassword, compareSecret, shouldUseSecureCookie } = require('@librechat/api');
const { requireJwtAuth, passkeyStepUpLimiter } = require('~/server/middleware');
const { tenantActive } = require('~/server/services/tenantAccess');
const { isGuest } = require('~/server/services/guestRole');
const { TICKET_MS, defaultExports, targetsFromEnv } = require('~/server/services/tenantExport');
const { COOKIE, COOKIE_PATH } = require('~/server/services/tenantExportCookie');

/** How recent a sign-in stands for a proof, where there is no password to ask. */
const RECENT_MS = 10 * 60_000;

const router = express.Router();

const offered = (user) => tenantActive() && !isGuest(user) && targetsFromEnv() != null;

/** Whoever may not export is told the same as where there is none. */
const mayExport = (req, res, next) =>
  offered(req.user) ? next() : res.status(404).json({ code: 'not_found' });

const failed = (res, what, error) => {
  logger.error(`[tenant/export] ${what}: ${error?.message ?? error}`);
  return res.status(500).json({ code: 'failed' });
};

/** The account with what a proof is checked against. */
const account = (userId) =>
  require('~/models').getUserById(userId, '+password _id twoFactorEnabled');

async function statusOf(userId) {
  const [status, user] = await Promise.all([defaultExports().view(userId), account(userId)]);
  return {
    available: true,
    ...status,
    proof: user?.password ? 'password' : 'recent',
    twoFactor: user?.twoFactorEnabled === true,
  };
}

/** When the session behind the refresh cookie began: the session's id says, and a refresh keeps the same one. */
async function signedInAt(req) {
  const refreshToken = req.headers.cookie
    ? cookies.parse(req.headers.cookie).refreshToken
    : undefined;
  if (!refreshToken) {
    return null;
  }
  const session = await require('~/models').findSession({ userId: req.user.id, refreshToken });
  return session ? session._id.getTimestamp() : null;
}

/** Why this request does not prove who asks, or null. */
async function unproven(req) {
  const user = await account(req.user.id);
  const { password } = req.body ?? {};
  if (user?.password) {
    if (typeof password !== 'string' || password === '') {
      return { status: 400, code: 'password' };
    }
    if (!(await comparePassword(user, password, { compare: compareSecret }))) {
      return { status: 403, code: 'password' };
    }
  } else {
    const since = await signedInAt(req);
    if (!since || Date.now() - since.getTime() > RECENT_MS) {
      return { status: 403, code: 'sign_in_again' };
    }
  }
  const { checkDeletionFactor } = require('~/server/controllers/UserController');
  const factor = await checkDeletionFactor(req.user.id, req.body);
  return factor.ok ? null : { status: factor.status, code: 'second_factor' };
}

router.get('/', requireJwtAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!offered(req.user)) {
    return res.json({ available: false });
  }
  try {
    return res.json(await statusOf(req.user.id));
  } catch (error) {
    return failed(res, 'status', error);
  }
});

router.post('/', requireJwtAuth, mayExport, async (req, res) => {
  try {
    const exports_ = defaultExports();
    const asked = await exports_.request(String(req.user.id));
    if (!asked.ok) {
      return res.status(asked.status).json({ code: asked.code, next: asked.next });
    }
    /** Started now; the runner takes it up again if this process does not finish it. */
    exports_.run(asked.ref).catch((error) => logger.error(`[tenant/export] ${error?.message}`));
    return res.json(await statusOf(req.user.id));
  } catch (error) {
    return failed(res, 'request', error);
  }
});

router.post('/ticket', requireJwtAuth, mayExport, passkeyStepUpLimiter, async (req, res) => {
  try {
    const refused = await unproven(req);
    if (refused) {
      return res.status(refused.status).json({ code: refused.code });
    }
    const ticket = await defaultExports().ticket(String(req.user.id));
    if (!ticket) {
      return res.status(404).json({ code: 'not_found' });
    }
    res.cookie(COOKIE, ticket, {
      httpOnly: true,
      secure: shouldUseSecureCookie(),
      sameSite: 'strict',
      maxAge: TICKET_MS,
      path: COOKIE_PATH,
    });
    return res.json({ url: '/api/user/export/file' });
  } catch (error) {
    return failed(res, 'ticket', error);
  }
});

router.get('/file', async (req, res) => {
  try {
    const ticket = req.headers.cookie ? cookies.parse(req.headers.cookie)[COOKIE] : undefined;
    const archive = targetsFromEnv() ? await defaultExports().open(ticket) : null;
    if (!archive) {
      return res.status(404).json({ code: 'not_found' });
    }
    res.set('Cache-Control', 'no-store');
    /** The path is the job's own; a folder of the installation that starts with a dot must not hide the archive. */
    return res.download(archive.file, archive.name, { dotfiles: 'allow' }, (error) => {
      /** A download the person broke off is theirs to resume. */
      if (error && !res.headersSent) {
        failed(res, 'download', error);
      }
    });
  } catch (error) {
    return failed(res, 'download', error);
  }
});

module.exports = router;
