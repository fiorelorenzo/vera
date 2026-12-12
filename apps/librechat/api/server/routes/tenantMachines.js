const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { can } = require('~/server/services/tenantAccess');
const { listAllMachines } = require('~/server/services/machines');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/machines.md ("Machines: everyone's, for the administrators", LOR-932).
 *
 * Every person's machines, for the Settings People view. Not `/api/machines`, which is the signed-in person's own and sits behind the
 * `connections` section: this is the administrator's, behind the session and `users.manage` (the capability that lists everyone in
 * People and roles; a machine exposes a person's host name, operating system and agents, which `settings.read` must not).
 *
 *   GET /     { machines: [{ ...machine, owner: { email, name, avatar } }] }   all people, revoked ones included, newest first
 *
 * Read only: nothing here changes a machine, and no key, key hash or ticket is in an answer (`machineView`). 403 `{ code: 'FORBIDDEN' }`
 * without the capability.
 */
const router = express.Router();

router.use(requireJwtAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/', async (req, res) => {
  if (!can(req.user, 'users.manage')) {
    return res.status(403).json({ code: 'FORBIDDEN' });
  }
  try {
    return res.json({ machines: await listAllMachines() });
  } catch (error) {
    logger.error(`[tenant-machines] ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

module.exports = router;
