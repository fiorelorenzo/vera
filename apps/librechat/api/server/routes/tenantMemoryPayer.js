/**
 * TENANT-ONLY: whose a memory archive is, as an address, for the memory gate, which names the person a call on their archive is paid by
 * (`src/services/memory-gate/payer.mjs`, docs/servers/hindsight.md, "Who pays for memory work"). No session: the gate presents the key the head
 * already holds for it (`MEMORY_GATE_KEY`). Answers one person's id and address, never a list and nothing else of theirs; an account that is gone,
 * or a guest's (for whom nothing is spent), is a 404. Must never reach a pr/* branch.
 */
const { createHash, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');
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
    const user = await db.findUser(
      byId ? { _id: id } : { email: email.toLowerCase() },
      'email role',
    );
    if (!user?.email || user.role === SystemRoles.GUEST) {
      return res.status(404).json({ message: 'No such person' });
    }
    return res.json({ userId: String(user._id), email: user.email });
  } catch (error) {
    logger.error('[tenant/memory-payer] could not read a person', error);
    return res.status(500).json({ message: 'Could not read the person' });
  }
});

module.exports = router;
