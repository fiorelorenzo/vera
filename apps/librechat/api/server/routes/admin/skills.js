const express = require('express');
const { createAdminSkillsSyncAccess, createAdminSkillsSyncHandlers } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { hasCapability, requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const {
  upsertSkillSyncCredential,
  deleteSkillSyncCredential,
  recordAuditEntry,
} = require('~/models');
const { getGitHubSkillSyncRunnerForRequest } = require('~/server/services/Skills/sync');
const { getAppConfig } = require('~/server/services/Config');
const configMiddleware = require('~/server/middleware/config/app');
const { tenantActive } = require('~/server/services/tenantAccess');

const router = express.Router();
const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);

const syncAccess = createAdminSkillsSyncAccess({
  getAppConfig,
  hasCapability,
});

const handlers = createAdminSkillsSyncHandlers({
  getRunner: getGitHubSkillSyncRunnerForRequest,
  upsertCredential: upsertSkillSyncCredential,
  deleteCredential: deleteSkillSyncCredential,
  recordAuditEntry,
});

router.use(
  requireJwtAuth,
  requireAdminAccess,
  configMiddleware,
  syncAccess.attachBaseSkillSyncConfig,
);

// TENANT-ONLY (LOR-920): the GitHub skill sync is off with the tenant layer (`services/Skills/sync.js`), its admin routes too.
router.use((_req, res, next) =>
  tenantActive()
    ? res.status(404).json({ error: 'The GitHub skill sync is off on this deployment' })
    : next(),
);

router.get(
  '/sync/status',
  syncAccess.requireReadSkills,
  syncAccess.attachCredentialReadAccess,
  handlers.getSyncStatus,
);
router.post('/sync/run', syncAccess.requireSyncRunCapability, handlers.runSync);
router.put(
  '/sync/credentials/:credentialKey',
  syncAccess.requirePlatformManageSkills,
  handlers.setCredential,
);
router.delete(
  '/sync/credentials/:credentialKey',
  syncAccess.requirePlatformManageSkills,
  handlers.deleteCredential,
);

module.exports = router;
