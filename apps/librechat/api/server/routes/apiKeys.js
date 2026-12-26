const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { generateCheckAccess, createApiKeyHandlers } = require('@librechat/api');
const { PermissionTypes, Permissions } = require('librechat-data-provider');
const {
  getAgentApiKeyById,
  createAgentApiKey,
  deleteAgentApiKey,
  listAgentApiKeys,
  getRoleByName,
} = require('~/models');
const { requireJwtAuth } = require('~/server/middleware');
const programKeys = require('~/server/services/outside/programKeys');
const tenantAccess = require('~/server/services/tenantAccess');

const router = express.Router();

/* TENANT: a program key's end and date of closing (docs/develop/outside-doors.md, "Keys for programs"). */
const handlers = createApiKeyHandlers({
  createAgentApiKey: programKeys.creating(createAgentApiKey),
  listAgentApiKeys: programKeys.listing(listAgentApiKeys),
  deleteAgentApiKey,
  getAgentApiKeyById,
});

const checkRemoteAgentsUse = generateCheckAccess({
  permissionType: PermissionTypes.REMOTE_AGENTS,
  permissions: [Permissions.USE],
  getRoleByName,
});

router.post(
  '/',
  requireJwtAuth,
  checkRemoteAgentsUse,
  programKeys.requireEnd,
  handlers.createApiKey,
);

/* TENANT: listing and deleting one's own keys needs no permission, so one made before it was taken away can always be closed. */
router.get('/', requireJwtAuth, handlers.listApiKeys);

/* TENANT: what turning access from outside on would stop, asked by whoever changes Settings before they do. */
router.get('/closing', requireJwtAuth, async (req, res) => {
  if (!tenantAccess.can(req.user, 'settings.write')) {
    return res.status(403).json({ code: 'NOT_ALLOWED' });
  }
  try {
    return res.json(await programKeys.closing());
  } catch (error) {
    logger.error(`[outside] the program keys could not be counted: ${error?.name}`);
    return res.status(500).json({ code: 'OUTSIDE_UNAVAILABLE' });
  }
});

router.get('/:id', requireJwtAuth, checkRemoteAgentsUse, handlers.getApiKey);

router.delete('/:id', requireJwtAuth, handlers.deleteApiKey);

module.exports = router;
