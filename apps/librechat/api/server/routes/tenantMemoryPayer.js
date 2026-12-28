/**
 * TENANT-ONLY: whose a memory archive is, as an address, for the memory gate, which names the person a call on their archive is paid by
 * (`src/services/memory-gate/payer.mjs`, docs/develop/servers/hindsight.md, "Who pays for memory work"). No session: the gate presents the key the head
 * already holds for it (`MEMORY_GATE_KEY`). Answers `{ person: { userId, email } }`, one person and nothing else of theirs, never a list;
 * `{ person: null }` for an account that is gone, a guest's or a person account (for whom nothing of the installation's is spent); a person account's
 * answer also says `outside: true` and `account: { userId, address }`, so the gate pays its work with their own key or waits. `person` stays null for
 * them, since a gate of before reads a `person` as somebody of the installation. Never a 404, so that a gate asking a head that has no
 * such route yet (an update in progress) does not read its answer as "gone". Must never reach a pr/* branch.
 */
const { createHash, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { logger, installationWork } = require('@librechat/data-schemas');
const { isOutsiderRole } = require('librechat-data-provider');
const { spendsOwnKeyOnly } = require('@librechat/api');
const db = require('~/models');

const router = express.Router();

const OBJECT_ID = /^[0-9a-f]{24}$/;
const digest = (value) => createHash('sha256').update(value).digest();

/** Whether the request presents the memory gate's key. */
function holdsGateKey(req) {
  const presented = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  const key = process.env.MEMORY_GATE_KEY;
  return presented != null && !!key && timingSafeEqual(digest(key), digest(presented));
}

router.get('/person', async (req, res) => {
  if (!holdsGateKey(req)) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const { id, email } = req.query;
  const byId = typeof id === 'string' && OBJECT_ID.test(id);
  const byEmail = typeof email === 'string' && email.includes('@') && email.length <= 320;
  if (byId === byEmail) {
    return res.status(400).json({ message: 'Name one person, by `id` or by `email`' });
  }
  try {
    /* TENANT-ONLY: the memory service asks who pays for a person's bank. */
    const user = await installationWork('installation-record', () =>
      db.findUser(byId ? { _id: id } : { email: email.toLowerCase() }, 'email role'),
    );
    if (!user?.email || isOutsiderRole(user.role)) {
      const account = spendsOwnKeyOnly(user) && { userId: String(user._id), address: user.email };
      return res.json({ person: null, ...(account && { outside: true, account }) });
    }
    return res.json({ person: { userId: String(user._id), email: user.email } });
  } catch (error) {
    logger.error('[tenant/memory-payer] could not read a person', error);
    return res.status(500).json({ message: 'Could not read the person' });
  }
});

module.exports = router;
