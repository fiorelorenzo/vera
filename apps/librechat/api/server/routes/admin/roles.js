const express = require('express');
const { createAdminRolesHandlers } = require('@librechat/api');
const { SystemCapabilities, installationWork } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { invalidateConfigCaches } = require('~/server/services/Config');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadRoles = requireCapability(SystemCapabilities.READ_ROLES);
const requireManageRoles = requireCapability(SystemCapabilities.MANAGE_ROLES);

/* TENANT-ONLY: an administrator's reads and writes of other people's accounts, behind the capability checks below. */
const administration =
  (method) =>
  (...args) =>
    installationWork('administration', () => method(...args));

const handlers = createAdminRolesHandlers({
  listRoles: db.listRoles,
  countRoles: db.countRoles,
  getRoleByName: db.getPartitionRole,
  createRoleByName: db.createRoleByName,
  updateRoleByName: db.updateRoleByName,
  updateAccessPermissions: db.updateAccessPermissions,
  deleteRoleByName: db.deleteRoleByName,
  findUser: administration(db.findUser),
  updateUser: administration(db.updateUser),
  updateUsersByRole: db.updateUsersByRole,
  findUserIdsByRole: db.findUserIdsByRole,
  updateUsersRoleByIds: db.updateUsersRoleByIds,
  listUsersByRole: administration(db.listUsersByRole),
  countUsersByRole: administration(db.countUsersByRole),
  deleteConfig: db.deleteConfig,
  deleteAclEntries: db.deletePrincipalAclEntries,
  deleteGrantsForPrincipal: db.deleteGrantsForPrincipal,
  restoreConfig: db.restoreConfig,
  findConfigByPrincipal: db.findConfigByPrincipal,
  findGrantsForPrincipal: db.findGrantsForPrincipal,
  renameConfigPrincipal: db.renameConfigPrincipal,
  moveGrantsToPrincipal: db.moveGrantsToPrincipal,
  restoreMovedGrants: db.restoreMovedGrants,
  moveAclEntriesToPrincipal: db.moveAclEntriesToPrincipal,
  invalidateConfigCaches,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: process.env.AUDIT_LOG_FAIL_CLOSED === 'true',
  invalidatePromptGroupAccessContext: db.invalidatePromptGroupAccessContext,
  /* TENANT-ONLY: removing a member takes a role held beside their own, too. */
  setExtraRoles: db.setExtraRoles,
});

router.use(requireJwtAuth, requireAdminAccess);

router.get('/', requireReadRoles, handlers.listRoles);
router.post('/', requireManageRoles, handlers.createRole);
router.get('/:name', requireReadRoles, handlers.getRole);
router.patch('/:name', requireManageRoles, handlers.updateRole);
router.delete('/:name', requireManageRoles, handlers.deleteRole);
router.patch('/:name/permissions', requireManageRoles, handlers.updateRolePermissions);
router.get('/:name/members', requireReadRoles, handlers.getRoleMembers);
router.post('/:name/members', requireManageRoles, handlers.addRoleMember);
router.delete('/:name/members/:userId', requireManageRoles, handlers.removeRoleMember);

module.exports = router;
