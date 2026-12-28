/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * Who may ask for a person to be erased (`services/tenantErasure.js` does it):
 *
 *   the person themselves   `DELETE /api/user/delete` with `{ confirm: <their address> }` and their second factor when they have one.
 *                           `GET /api/user/delete` says whether they may: `{ erases, allowed, reason }`.
 *   an administrator        under `/api/tenant/people`, `users.manage`:
 *                           `POST /erase { email, confirm }`, `GET /erasures`, `POST /erasures/:ref/retry`,
 *                           `POST /erasures/:ref/cancel` (only while nothing was sent to any service; one a person asked for
 *                           themselves is an administrator's to cancel, any other whoever may manage that person),
 *                           `POST /erasures/:ref/release` (an administrator gives the address back once the account is erased).
 *
 * Without a Settings service an erasure could not finish, so it is refused before anything is locked.
 *
 * Never the installation's owner, never the account the host signs in with, and no administrator through this door for themselves.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');
const {
  can,
  accessOf,
  isOwner,
  mayManagePerson,
  rosterRoleOf,
  tenantActive,
} = require('~/server/services/tenantAccess');
const { isGuest, isPerson } = require('~/server/services/guestRole');
const asAdministration = require('~/server/middleware/asAdministration');
const { defaultErasures, targetsFromEnv } = require('~/server/services/tenantErasure');

/** How long a request waits for the job: what is left then goes on by itself, and its record says how it went. */
const ANSWER_WITHIN_MS = 90_000;

const normalize = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

/** Why this account is never erased, or null. */
function protectedAccount(account) {
  if (isOwner(account)) {
    return 'owner';
  }
  /** An administrator of the head that no role lists is the account the host's own jobs sign in with. */
  if (account.role === SystemRoles.ADMIN && rosterRoleOf(account.email) === null) {
    return 'sync_account';
  }
  return null;
}

/** Runs the job and answers how far it got, without keeping the request past `ANSWER_WITHIN_MS`. */
async function runFor(ref, erasures = defaultErasures()) {
  let timer;
  const later = new Promise((resolve) => {
    timer = setTimeout(resolve, ANSWER_WITHIN_MS);
    timer.unref?.();
  });
  const running = erasures.run(ref).catch((error) => {
    logger.error(`[tenant/erasure] ${ref}: ${error?.message ?? error}`);
  });
  const view = await Promise.race([running, later]);
  clearTimeout(timer);
  return view ?? (await erasures.get(ref));
}

/** Whether an erasure can finish here: everything it removes can be removed only with the Settings service on. */
const canErase = () => Boolean(targetsFromEnv()?.services.settings);

/** `GET /api/user/delete`: what deleting one's own account does here. */
function selfStatus(req, res) {
  if (!tenantActive() || isGuest(req.user) || !targetsFromEnv()) {
    return res.json({ erases: false, allowed: !(tenantActive() && isOwner(req.user)) });
  }
  const reason = protectedAccount(req.user) ?? (canErase() ? null : 'needs_settings');
  return res.json({ erases: true, allowed: reason === null, ...(reason ? { reason } : {}) });
}

/**
 * `DELETE /api/user/delete`, before upstream's controller: in a tenant, a person's own deletion is the erasure job. A guest, who has
 * nothing outside the head, and a head with no tenant keep upstream's.
 */
async function selfErase(req, res, next) {
  if (!tenantActive() || isGuest(req.user)) {
    return next();
  }
  try {
    const reason = protectedAccount(req.user);
    if (reason) {
      return res.status(403).json({ code: reason, message: 'This account cannot be erased.' });
    }
    if (!targetsFromEnv()) {
      return next();
    }
    if (!canErase()) {
      return res
        .status(409)
        .json({ code: 'needs_settings', message: 'This account cannot be erased here yet.' });
    }
    if (normalize(req.body?.confirm) !== normalize(req.user.email)) {
      return res.status(400).json({ code: 'confirm', message: 'Type your address to confirm.' });
    }
    const { checkDeletionFactor } = require('~/server/controllers/UserController');
    const factor = await checkDeletionFactor(req.user.id, req.body);
    if (!factor.ok) {
      return res.status(factor.status).json({ message: factor.message });
    }
    const asked = await defaultErasures().request({
      userId: String(req.user.id),
      email: req.user.email,
      ...(isPerson(req.user) ? { outside: true } : {}),
      by: 'self',
    });
    if (!asked.ok) {
      return res.status(asked.status).json({ code: asked.code });
    }
    const erasure = await runFor(asked.ref);
    require('@librechat/api').clearSessionHintCookie(res);
    return res.json({ message: 'User deleted', erasure });
  } catch (error) {
    logger.error(`[tenant/erasure] a person's own deletion: ${error?.message ?? error}`);
    return res.status(500).json({ message: 'Something went wrong.' });
  }
}

/** The administrator's routes, mounted inside `routes/tenantPeople.js`, which signs the request in and forbids caching. */
const members = express.Router();

/** The installation's owner and whoever the tenant file makes an administrator. */
const isAdministrator = (user) => isOwner(user) || accessOf(user).kind === 'admin';

const managesPeople = (req, res, next) =>
  tenantActive() && can(req.user, 'users.manage')
    ? next()
    : res.status(403).json({ code: 'forbidden' });
/* The check, and then what it lets through: other people's accounts and records, read for that reason. */
const administers = [managesPeople, asAdministration];

members.post('/erase', express.json({ limit: '2kb' }), administers, async (req, res) => {
  try {
    const email = normalize(req.body?.email);
    const allowed = mayManagePerson(req.user, email);
    if (!allowed.ok) {
      return res.status(403).json({ code: allowed.reason });
    }
    if (email === normalize(req.user.email)) {
      return res.status(403).json({ code: 'self' });
    }
    if (normalize(req.body?.confirm) !== email) {
      return res.status(400).json({ code: 'confirm' });
    }
    const { User } = require('~/db/models');
    const account = await User.findOne({ email }, '_id email role').lean();
    if (!account) {
      return res.status(409).json({ code: 'no_account' });
    }
    const reason = protectedAccount({ ...account, id: String(account._id) });
    if (reason) {
      return res.status(403).json({ code: reason });
    }
    const asked = await defaultErasures().request({
      userId: String(account._id),
      email,
      by: 'member',
      ...(isPerson(account) ? { outside: true } : {}),
      requestedBy: String(req.user.id),
    });
    if (!asked.ok) {
      return res.status(asked.status).json({ code: asked.code });
    }
    return res.json({ erasure: await runFor(asked.ref) });
  } catch (error) {
    logger.error(`[tenant/erasure] erase: ${error?.message ?? error}`);
    return res.status(500).json({ code: 'failed' });
  }
});

/** `{ erasures, ended }`: the records, which name nobody, and the accounts whose access is ended and that can still be erased. */
members.get('/erasures', administers, async (req, res) => {
  try {
    const { User } = require('~/db/models');
    const ended = await User.find(
      { accessEndedAt: { $ne: null } },
      '_id email name role accessEndedAt',
    )
      .sort({ accessEndedAt: -1 })
      .limit(200)
      .lean();
    return res.json({
      available: canErase(),
      erasures: await defaultErasures().list(),
      ended: ended
        .filter(
          (account) =>
            mayManagePerson(req.user, account.email).ok &&
            protectedAccount({ ...account, id: String(account._id) }) === null,
        )
        .map(({ email, name, accessEndedAt }) => ({ email, name, endedAt: accessEndedAt })),
    });
  } catch (error) {
    logger.error(`[tenant/erasure] list: ${error?.message ?? error}`);
    return res.status(500).json({ code: 'failed' });
  }
});

members.post('/erasures/:ref/retry', administers, async (req, res) => {
  try {
    const erasure = await defaultErasures().retry(String(req.params.ref));
    return erasure ? res.json({ erasure }) : res.status(404).json({ code: 'not_found' });
  } catch (error) {
    logger.error(`[tenant/erasure] retry: ${error?.message ?? error}`);
    return res.status(500).json({ code: 'failed' });
  }
});

members.post('/erasures/:ref/cancel', administers, async (req, res) => {
  try {
    /** A person who asked to be erased cannot ask again once locked out: taking that back is an administrator's decision. */
    const may = (job) =>
      job.by === 'self' ? isAdministrator(req.user) : mayManagePerson(req.user, job.email).ok;
    const cancelled = await defaultErasures().cancel(
      String(req.params.ref),
      String(req.user.id),
      may,
    );
    return cancelled.ok
      ? res.json({ erasure: cancelled.erasure })
      : res.status(cancelled.status).json({ code: cancelled.code });
  } catch (error) {
    logger.error(`[tenant/erasure] cancel: ${error?.message ?? error}`);
    return res.status(500).json({ code: 'failed' });
  }
});

members.post('/erasures/:ref/release', administers, async (req, res) => {
  if (!isAdministrator(req.user)) {
    return res.status(403).json({ code: 'forbidden' });
  }
  try {
    const erasures = defaultErasures();
    const released = await erasures.release(String(req.params.ref));
    return released.ok
      ? res.json({ erasure: await runFor(released.erasure.ref, erasures) })
      : res.status(released.status).json({ code: released.code });
  } catch (error) {
    logger.error(`[tenant/erasure] release: ${error?.message ?? error}`);
    return res.status(500).json({ code: 'failed' });
  }
});

module.exports = { selfStatus, selfErase, members, protectedAccount };
