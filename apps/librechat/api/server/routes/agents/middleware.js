const { PermissionTypes, Permissions } = require('librechat-data-provider');
const {
  generateCheckAccess,
  preAuthTenantMiddleware,
  createRequireApiKeyAuth,
  createRemoteAgentAuth,
  createAgentManagementAuth,
  createCheckAgentTriggerAccess,
  createCheckRemoteAgentAccess,
} = require('@librechat/api');
const { getEffectivePermissions } = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');
const { isAccessEnded } = require('~/server/services/accessEnded');

/**
 * TENANT-ONLY: a person whose access an administrator ended is no active principal. The agent API (a key, or the remote-agent door) and every run
 * it admitted ask this, so the key of a person who left stops answering and a run in flight stops being admitted (`tenantEndAccess.js`).
 */
const isPrincipalActive = async (userId) =>
  (await db.isAgentTriggerPrincipalActive(userId)) &&
  !isAccessEnded(await db.getUserById(String(userId), 'accessEndedAt guestExpiresAt'));

const apiKeyMiddleware = createRequireApiKeyAuth({
  authorizeBinding: (...args) =>
    require('~/server/services/ChannelAuthority').authorizeChannelResponseKeyRequest(...args),
  validateAgentApiKey: db.validateAgentApiKey,
  validateBoundAgentApiKey: db.validateBoundAgentApiKey,
  findUser: db.findUser,
  isPrincipalActive: isPrincipalActive,
});

const requireRemoteAgentAuth = createRemoteAgentAuth({
  apiKeyMiddleware,
  findUser: db.findUser,
  getRolesByNames: db.findRolesByNames,
  updateUser: db.updateUser,
  isPrincipalActive: isPrincipalActive,
  getAppConfig,
  recordAuditEntry: db.recordAuditEntry,
});

const requireAgentManagementAuth = createAgentManagementAuth({
  findUser: db.findUser,
  isPrincipalActive: isPrincipalActive,
  getAppConfig,
});

const checkRemoteAgentsFeature = generateCheckAccess({
  permissionType: PermissionTypes.REMOTE_AGENTS,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});

const agentAccessDependencies = {
  getAgent: db.getAgent,
  getEffectivePermissions,
};

const checkAgentPermission = createCheckRemoteAgentAccess(agentAccessDependencies);
const checkAgentTriggerPermission = createCheckAgentTriggerAccess(agentAccessDependencies);

module.exports = {
  checkAgentPermission,
  checkAgentTriggerPermission,
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  requireAgentManagementAuth,
  checkRemoteAgentsFeature,
};
