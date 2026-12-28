const { closeOwnAgents } = require('@librechat/data-schemas');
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
const { isOutsider } = require('~/server/services/guestRole');
const programKeys = require('~/server/services/outside/programKeys');

/**
 * TENANT-ONLY: a person whose access an administrator ended is no active principal, nor is a guest or a person account. The agent API (a key, or the remote-agent door) and every run
 * it admitted ask this, so the key of a person who left stops answering and a run in flight stops being admitted (`tenantEndAccess.js`).
 */
const isPrincipalActive = async (userId) => {
  if (!(await db.isAgentTriggerPrincipalActive(userId))) {
    return false;
  }
  const person = await db.getUserById(String(userId), 'role accessEndedAt guestExpiresAt');
  return !isAccessEnded(person) && !isOutsider(person);
};

const apiKeyMiddleware = createRequireApiKeyAuth({
  authorizeBinding: (...args) =>
    require('~/server/services/ChannelAuthority').authorizeChannelResponseKeyRequest(...args),
  validateAgentApiKey: db.validateAgentApiKey,
  validateBoundAgentApiKey: db.validateBoundAgentApiKey,
  findUser: db.findUser,
  isPrincipalActive: isPrincipalActive,
});

const remoteAgentAuth = createRemoteAgentAuth({
  apiKeyMiddleware,
  findUser: db.findUser,
  getRolesByNames: db.findRolesByNames,
  updateUser: db.updateUser,
  isPrincipalActive: isPrincipalActive,
  getAppConfig,
  recordAuditEntry: db.recordAuditEntry,
});

/** TENANT-ONLY: a program key past the date it closes on answers no more (`programKeys.js`). */
const requireRemoteAgentAuth = (req, res, next) =>
  remoteAgentAuth(req, res, async (error) => {
    if (error) {
      return next(error);
    }
    try {
      if (programKeys.byKey(req) && (await programKeys.isClosed(req.apiKeyId))) {
        return res.status(401).json({
          error: {
            message: 'Invalid API key',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
      }
      return next();
    } catch (failure) {
      return next(failure);
    }
  });

const managementAuth = createAgentManagementAuth({
  findUser: db.findUser,
  isPrincipalActive: isPrincipalActive,
  getAppConfig,
});

/** TENANT-ONLY: a program signs in here, whoever it is bound to: no agent of a person's own is there for it. */
const requireAgentManagementAuth = (req, res, next) =>
  managementAuth(req, res, (error) => {
    closeOwnAgents();
    next(error);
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

/* TENANT: after the head's own check of the agent, a program key is held to the voices its person opened. */
const checkAgentPermission = [
  createCheckRemoteAgentAccess(agentAccessDependencies),
  programKeys.voiceGate,
];
const checkAgentTriggerPermission = [
  createCheckAgentTriggerAccess(agentAccessDependencies),
  programKeys.voiceGate,
];

module.exports = {
  checkAgentPermission,
  checkAgentTriggerPermission,
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  requireAgentManagementAuth,
  checkRemoteAgentsFeature,
};
