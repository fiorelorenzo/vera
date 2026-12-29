/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * `/api/admin/extra-roles`: a person's other head roles, which the role sync keeps to the tenant file (packages/api `tenant/extraRoles.ts`).
 * Asked as the role members' routes are.
 */
const express = require('express');
const { createExtraRolesHandlers } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const asAdministration = require('~/server/middleware/asAdministration');
const db = require('~/models');

const router = express.Router();

const handlers = createExtraRolesHandlers({
  findUser: db.findUser,
  getRoleByName: db.getPartitionRole,
  findExtraRoleHolders: db.findExtraRoleHolders,
  setExtraRoles: db.setExtraRoles,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: process.env.AUDIT_LOG_FAIL_CLOSED === 'true',
});

router.use(requireJwtAuth, requireCapability(SystemCapabilities.ACCESS_ADMIN), asAdministration);

router.get('/', requireCapability(SystemCapabilities.READ_ROLES), handlers.list);
router.put('/:userId', requireCapability(SystemCapabilities.MANAGE_ROLES), handlers.set);

module.exports = router;
