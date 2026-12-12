const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { User } = require('~/db/models');
const { requireJwtAuth } = require('~/server/middleware');
const { can } = require('~/server/services/tenantAccess');
const { personOf } = require('~/server/services/tenantAvatars');
const { countMemories, isMemoryBrowserConfigured } = require('~/server/services/memoryBrowser');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/machines.md ("The People view reads", LOR-932).
 *
 * Two reads for the Settings People view, which lists people from the host's configuration and needs what only the head knows about
 * them. Behind the session; `Cache-Control: no-store`; 403 `{ code: 'FORBIDDEN' }` without the capability.
 *
 *   GET /profiles       `settings.read`   { people: { "<lowercase email>": { name: string | null, avatar: string | null } } }
 *                       from the `User` model (500 people at most); `avatar` only when it is an `https://` address or a path of the
 *                       head's own `/images/`, otherwise null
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

/** The people of the head with an address, sorted so the 500 kept are always the same. */
const listUsers = (fields) =>
  User.find({ email: { $type: 'string', $ne: '' } })
    .select(fields)
    .sort({ email: 1 })
    .limit(MAX_PEOPLE)
    .lean();

router.get('/profiles', async (req, res) => {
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

router.get('/memory-counts', async (req, res) => {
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

module.exports = router;
