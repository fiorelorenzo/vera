const express = require('express');
const { SystemRoles } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');
const { User, Passkey } = require('~/db/models');
const { requireJwtAuth } = require('~/server/middleware');
const asAdministration = require('~/server/middleware/asAdministration');
const { can } = require('~/server/services/tenantAccess');
const { personOf } = require('~/server/services/tenantAvatars');
const { countMemories, isMemoryBrowserConfigured } = require('~/server/services/memoryBrowser');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("The People view reads").
 *
 * Two reads for the Settings People view, which lists people from the host's configuration and needs what only the head knows about
 * them. Behind the session; `Cache-Control: no-store`; 403 `{ code: 'FORBIDDEN' }` without the capability.
 *
 *   GET /profiles       `settings.read`   { people: { "<lowercase email>": { name: string | null, avatar: string | null } } }
 *                       from the `User` model (500 people at most); `avatar` only when it is an `https://` address or a path of the
 *                       head's own `/images/`, otherwise null
 *   GET /passkeys       an administrator  { count: number }
 *                       how many passkeys are stored, for the host's refusal to change the domain under them
 *                       (`src/install/passkey-domain.mjs`)
 *   GET /memory-counts  `users.manage`    { available: boolean, counts: { "<lowercase email>": number | null } }
 *                       how many memories are in each person's own bank, never any content: one `limit=0` read of each bank, four at
 *                       a time and 8 seconds in all; a person whose count did not arrive is null, `available: false` when this
 *                       deployment has no memory to ask (then every count is null). A person's memory count is people-management
 *                       data, so it takes the capability that lists everyone, not `settings.read`.
 */
const router = express.Router();

const MAX_PEOPLE = 500;
const COUNT_CONCURRENCY = 4;
const COUNT_DEADLINE_MS = 8000;

router.use(requireJwtAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const forbidden = (res) => res.status(403).json({ code: 'FORBIDDEN' });

/* The permission first, and only who has it reads other people's records; each handler still answers who does not. */
const forThose = (may) => (req, res, next) =>
  may(req.user) ? asAdministration(req, res, next) : next();
const managesPeople = forThose((user) => can(user, 'users.manage'));
const readsProfiles = forThose((user) => can(user, 'settings.read'));
/* The host asks as its sync account, an administrator of the head that no role of the tenant file lists. */
const readsPasskeys = forThose(
  (user) => user.role === SystemRoles.ADMIN || can(user, 'users.manage'),
);

/** The people of the head with an address, sorted so the 500 kept are always the same. */
const listUsers = (fields) =>
  User.find({ email: { $type: 'string', $ne: '' } })
    .select(fields)
    .sort({ email: 1 })
    .limit(MAX_PEOPLE)
    .lean();

router.get('/passkeys', readsPasskeys, async (req, res) => {
  if (req.user.role !== SystemRoles.ADMIN && !can(req.user, 'users.manage')) {
    return forbidden(res);
  }
  try {
    return res.json({ count: await Passkey.countDocuments({}) });
  } catch (error) {
    logger.error(`[tenant-people] passkeys: ${error.message}`);
    return res.status(500).json({ code: 'PEOPLE_UNAVAILABLE' });
  }
});

router.get('/profiles', readsProfiles, async (req, res) => {
  if (!can(req.user, 'settings.read')) {
    return forbidden(res);
  }
  try {
    const people = {};
    for (const user of await listUsers('email name avatar')) {
      const { name, avatar } = personOf(user);
      people[user.email.toLowerCase()] = { name, avatar };
    }
    return res.json({ people });
  } catch (error) {
    logger.error(`[tenant-people] profiles: ${error.message}`);
    return res.status(500).json({ code: 'PEOPLE_UNAVAILABLE' });
  }
});

router.get('/memory-counts', managesPeople, async (req, res) => {
  if (!can(req.user, 'users.manage')) {
    return forbidden(res);
  }
  try {
    const users = await listUsers('email');
    const counts = {};
    for (const user of users) {
      counts[user.email.toLowerCase()] = null;
    }
    const available = isMemoryBrowserConfigured('mine');
    if (available) {
      const deadline = AbortSignal.timeout(COUNT_DEADLINE_MS);
      let next = 0;
      const worker = async () => {
        while (next < users.length && !deadline.aborted) {
          const user = users[next];
          next += 1;
          counts[user.email.toLowerCase()] = await countMemories(
            { id: String(user._id), email: user.email },
            deadline,
          );
        }
      };
      await Promise.all(Array.from({ length: COUNT_CONCURRENCY }, worker));
    }
    return res.json({ available, counts });
  } catch (error) {
    logger.error(`[tenant-people] memory counts: ${error.message}`);
    return res.status(500).json({ code: 'PEOPLE_UNAVAILABLE' });
  }
});

const SETTINGS_AUDIENCE = 'settings';
const SETTINGS_TIMEOUT_MS = 60_000;

/** Read per request, as `tenantSettings.js` does: the deployment's env, and a test flips it. */
function settingsUpstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/**
 * POST /end-access   `users.manage`, never the owner, never oneself   { email }
 *
 * Ends a person's access completely (`docs/administer/multi-user.md`, "Ending a person's access"): the head's half first (`tenantEndAccess.js`: the
 * account is marked, every session, passkey and machine key retired, their links dropped), so the person is refused from the next request
 * on; then the Settings service takes the address out of the rosters and the inbox senders as a change of its own, which is what History
 * shows (who, when, what). Answers `{ ended: true, email, settings: { unchanged, job } }`. When the second half fails the person is
 * already locked out: the answer is that status with `ended: true`, and asking again finishes the file (every step is idempotent).
 */
/**
 * The guests a person invited go with their access (`docs/administer/multi-user.md`, "Guests"): each is ended the way an ending is, and History is told of each. Never stops the
 * ending of the person, but says when one was left over: the answer is then `incomplete` and the page offers Finish removing, which asks again (a guest already ended is
 * not asked twice, and the sweep ends one whose steps failed). The guests are found by the account id of the person, which an address change does not move.
 * @returns {Promise<boolean>} whether every guest is ended
 */
async function endGuestsOf(actor, inviterId) {
  try {
    const { defaultGuests } = require('~/server/services/tenantGuests');
    const { tellSettings } = require('./tenantGuests');
    const { ended, failed } = await defaultGuests().endAllBy({
      inviterId,
      by: String(actor?.id ?? actor?._id ?? 'administrator'),
    });
    for (const guest of ended) {
      await tellSettings(actor, { action: 'end', email: guest, by: 'departure' });
    }
    if (failed.length > 0) {
      logger.error(
        `[tenant-people] ${failed.length} guest(s) of a person whose access ended were not ended`,
      );
    }
    return failed.length === 0;
  } catch (error) {
    logger.error(`[tenant-people] the guests of a person whose access ended: ${error.message}`);
    return false;
  }
}

router.post('/end-access', express.json({ limit: '2kb' }), managesPeople, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email : '';
  const upstream = settingsUpstream();
  if (upstream == null) {
    return res.status(404).json({ code: 'not_found' });
  }
  try {
    const { defaultEndAccess } = require('~/server/services/tenantEndAccess');
    const done = await defaultEndAccess().end({ actor: req.user, email });
    if (!done.ok) {
      return res.status(done.status).json({ code: done.code });
    }
    const guestsEnded = done.userId == null || (await endGuestsOf(req.user, done.userId));
    const failures = guestsEnded ? (done.failures ?? []) : [...(done.failures ?? []), 'guests'];
    const { identityHeaders } = require('~/server/services/tenantIdentity');
    let response;
    try {
      response = await fetch(`${upstream.base}/v1/people/end-access`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.key}`,
          ...identityHeaders(req.user, { aud: SETTINGS_AUDIENCE }),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: done.email }),
        signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
      });
    } catch (error) {
      logger.error(
        `[tenant-people] end-access: the Settings service did not answer: ${error.message}`,
      );
      return res.status(502).json({ code: 'settings_unreachable', ended: true, email: done.email });
    }
    const settings = await response.json().catch(() => null);
    if (!response.ok) {
      return res
        .status(response.status)
        .json({ code: settings?.code ?? 'settings_failed', ended: true, email: done.email });
    }
    if (failures.length > 0) {
      // Locked out, but a step after the mark failed: the page offers Finish removing, which repeats every step.
      return res.status(500).json({
        code: 'incomplete',
        ended: true,
        email: done.email,
        failures,
        settings,
      });
    }
    return res.json({ ended: true, email: done.email, machines: done.machines, settings });
  } catch (error) {
    logger.error(`[tenant-people] end-access: ${error.message}`);
    return res.status(500).json({ code: 'failed' });
  }
});

/**
 * POST /change-address   `users.manage`   { email, newEmail, confirmAccount?, dryRun? }
 *
 * Changes a person's address (`docs/administer/multi-user.md`, "A person's address changes"): the Settings service rewrites every slot of the tenant file that holds the old address as one
 * audited change, then the head gives the person's account the new one (`tenantChangeAddress.js`). Answers `{ changed: true, email, from, renamed, settings: { unchanged, job } }`. A refusal
 * is its status with a `code` (`taken`, `not_listed`, `forbidden`, `owner`, `beyond`, `sync_account`, `same_address`, `bad_email`, `settings_unreachable`); `account_not_renamed` and
 * `account_not_restored` (500, 502) mean the account and the file disagree on the address, and asking again settles it.
 */
router.post('/change-address', express.json({ limit: '2kb' }), managesPeople, async (req, res) => {
  const upstream = settingsUpstream();
  if (upstream == null) {
    return res.status(404).json({ code: 'not_found' });
  }
  const askSettings = async ({ email, newEmail, dryRun, vouched }) => {
    const { identityHeaders } = require('~/server/services/tenantIdentity');
    let response;
    try {
      response = await fetch(`${upstream.base}/v1/people/change-address`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.key}`,
          ...identityHeaders(req.user, { aud: SETTINGS_AUDIENCE }),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email,
          newEmail,
          ...(dryRun ? { dryRun: true } : {}),
          ...(vouched ? { vouched: true } : {}),
        }),
        signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
      });
    } catch (error) {
      logger.error(
        `[tenant-people] change-address: the Settings service did not answer: ${error.message}`,
      );
      return { ok: false, status: 502, code: 'settings_unreachable' };
    }
    const data = await response.json().catch(() => null);
    return response.ok
      ? { ok: true, data: data ?? {} }
      : { ok: false, status: response.status, code: data?.code ?? 'settings_failed' };
  };
  try {
    const { defaultChangeAddress } = require('~/server/services/tenantChangeAddress');
    const done = await defaultChangeAddress(askSettings).change({
      actor: req.user,
      email: typeof req.body?.email === 'string' ? req.body.email : '',
      newEmail: typeof req.body?.newEmail === 'string' ? req.body.newEmail : '',
      confirmAccount:
        typeof req.body?.confirmAccount === 'string' ? req.body.confirmAccount : undefined,
      ...(req.body?.dryRun === true ? { dryRun: true } : {}),
    });
    if (!done.ok) {
      return res
        .status(done.status)
        .json({ code: done.code, ...(done.account ? { account: done.account } : {}) });
    }
    if (done.dryRun) {
      return res.json({ dryRun: true, email: done.email, from: done.from });
    }
    return res.json({
      changed: true,
      email: done.email,
      from: done.from,
      renamed: done.renamed,
      settings: { unchanged: done.settings.unchanged === true, job: done.settings.job },
    });
  } catch (error) {
    logger.error(`[tenant-people] change-address: ${error.message}`);
    return res.status(500).json({ code: 'failed' });
  }
});

/** `POST /erase`, `GET /erasures`, `POST /erasures/:ref/retry`: erasing a person (`routes/tenantErasure.js`). */
router.use(require('./tenantErasure').members);

module.exports = router;
