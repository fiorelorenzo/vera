const { findSharedLinkById } = require('~/models');
const express = require('express');
const mongoose = require('mongoose');
const { logger, detachUnsharedChats } = require('@librechat/data-schemas');
const { rememberShared } = require('~/server/services/tenantErasureRecords');
const {
  AccessRoleIds,
  PrincipalType,
  ResourceType,
  PermissionBits,
} = require('librechat-data-provider');
const { createAgentAdminPermissionAccess, isAgentPermissionsAdmin } = require('@librechat/api');
const {
  getUserEffectivePermissions,
  getAllEffectivePermissions,
  updateResourcePermissions,
  getResourcePermissions,
  getResourceRoles,
  searchPrincipals,
} = require('~/server/controllers/PermissionsController');
const {
  checkShareAccess,
  checkSharePublicAccess,
} = require('~/server/middleware/checkSharePublicAccess');
const {
  requireJwtAuth,
  checkBan,
  uaParser,
  canAccessResource,
  configMiddleware,
} = require('~/server/middleware');
const { checkPeoplePickerAccess } = require('~/server/middleware/checkPeoplePickerAccess');
const { tenantActive, requireSharing } = require('~/server/services/tenantAccess');
const { ownAgentPermissions } = require('~/server/services/ownAgentDoors');
const { syncOnly } = require('~/server/services/tenantBuilder');
const { guardSharedLinkAccess, isProjectRevocation } = require('~/server/services/tenantChatShare');
const { takeBackFromTeams, takeableTeams } = require('~/server/services/tenantTeamShares');
const db = require('~/models');
const { findMCPServerByObjectId, getSkillById } = db;

const router = express.Router();

// Apply common middleware
router.use(requireJwtAuth);
router.use(checkBan);
router.use(uaParser);

/**
 * Generic routes for resource permissions
 * Pattern: /api/permissions/{resourceType}/{resourceId}
 */

/**
 * GET /api/permissions/search-principals
 * Search for users and groups to grant permissions
 */
router.get('/search-principals', requireSharing, checkPeoplePickerAccess, searchPrincipals);

/**
 * GET /api/permissions/{resourceType}/roles
 * Get available roles for a resource type
 */
router.get('/:resourceType/roles', getResourceRoles);

/** TENANT-ONLY: where there is one builder only the agent sync says who has an agent of the old one. */
const forAgents = (gate) => (req, res, next) =>
  req.params.resourceType === ResourceType.AGENT ? gate(req, res, next) : next();
/* The configuration first: it names the voices the sync is told by. */
const oneBuilderSharing = [forAgents(configMiddleware), forAgents(syncOnly)];

/** TENANT-ONLY: who reads a project is its owner's choice alone; anyone else's ask is about a project that does not exist. */
const ownsProject = async (req, res, next) => {
  const project = await db.getChatProject(req.user.id, req.params.resourceId);
  if (!project || project.access) {
    return res.status(404).json({ error: 'Not Found', message: 'Project not found' });
  }
  return next();
};

/** TENANT-ONLY: once the new grants are stored, the chats of whoever lost the project leave it. */
const detachChatsAfterwards = (req, res, next) => {
  const { resourceType, resourceId } = req.params;
  if (resourceType === ResourceType.PROJECT) {
    res.once('finish', () => {
      /** A project ever shared passes on when its owner is erased, so a grant is noted while it is there. */
      mongoose.models.AclEntry.exists({ resourceType, resourceId })
        .then((granted) => (granted ? rememberShared([resourceId]) : undefined))
        .catch((error) =>
          logger.error(`[permissions] a shared project not noted: ${error.message}`),
        );
      detachUnsharedChats(mongoose, resourceId).catch((error) =>
        logger.error(`[permissions] chats of a project not detached: ${error.message}`),
      );
    });
  }
  return next();
};

/**
 * Middleware factory to check resource access for permission-related operations.
 * SECURITY: Users must have SHARE permission to view or modify resource permissions.
 * @param {string} requiredPermission - The permission bit required (e.g., SHARE)
 * @returns Express middleware function
 */
const checkResourcePermissionAccess = (requiredPermission) =>
  createAgentAdminPermissionAccess({
    getAgent: db.getAgent,
    fallback: (req, res, next) => {
      const { resourceType } = req.params;
      let middleware;

      if (resourceType === ResourceType.AGENT) {
        middleware = canAccessResource({
          resourceType: ResourceType.AGENT,
          requiredPermission,
          resourceIdParam: 'resourceId',
        });
      } else if (resourceType === ResourceType.REMOTE_AGENT) {
        middleware = canAccessResource({
          resourceType: ResourceType.REMOTE_AGENT,
          requiredPermission,
          resourceIdParam: 'resourceId',
        });
      } else if (resourceType === ResourceType.PROMPTGROUP) {
        middleware = canAccessResource({
          resourceType: ResourceType.PROMPTGROUP,
          requiredPermission,
          resourceIdParam: 'resourceId',
        });
      } else if (resourceType === ResourceType.MCPSERVER) {
        middleware = canAccessResource({
          resourceType: ResourceType.MCPSERVER,
          requiredPermission,
          resourceIdParam: 'resourceId',
          idResolver: findMCPServerByObjectId,
        });
      } else if (resourceType === ResourceType.SKILL) {
        middleware = canAccessResource({
          resourceType: ResourceType.SKILL,
          requiredPermission,
          resourceIdParam: 'resourceId',
          idResolver: getSkillById,
        });
      } else if (resourceType === ResourceType.CODE_ENVIRONMENT) {
        middleware = canAccessResource({
          resourceType: ResourceType.CODE_ENVIRONMENT,
          requiredPermission,
          resourceIdParam: 'resourceId',
        });
      } else if (resourceType === ResourceType.PROJECT) {
        middleware = ownsProject;
      } else if (resourceType === ResourceType.SHARED_LINK) {
        middleware = canAccessResource({
          resourceType: ResourceType.SHARED_LINK,
          requiredPermission,
          resourceIdParam: 'resourceId',
        });
      } else {
        return res.status(400).json({
          error: 'Bad Request',
          message: `Unsupported resource type: ${resourceType}`,
        });
      }

      // Execute the middleware
      middleware(req, res, next);
    },
  });

const checkShareAccessUnlessAgentAdmin = (req, res, next) => {
  /** TENANT-ONLY: taking a project back needs no sharing grant; who may is checked above (its owner). */
  if (isAgentPermissionsAdmin(req) || isProjectRevocation(req)) {
    return next();
  }
  return checkShareAccess(req, res, next);
};

/**
 * TENANT-ONLY: with the tenant layer active a skill is personal, its author's alone (`ownsPersonalSkill` in `tenantAccess.js`),
 * so it is not shared with a person, a group or the public: a grant would give nothing and promise something.
 */
const refusePersonalSkillSharing = (req, res, next) => {
  if (req.params.resourceType === ResourceType.SKILL && tenantActive()) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'A personal skill belongs to its author alone and cannot be shared',
    });
  }
  return next();
};

const rejectSharedLinkOwnerPermissionChanges = async (req, res, next) => {
  if (req.params.resourceType !== ResourceType.SHARED_LINK) {
    return next();
  }

  const updated = Array.isArray(req.body?.updated) ? req.body.updated : [];
  const removed = Array.isArray(req.body?.removed) ? req.body.removed : [];
  const grantsOwner = updated.some(
    (principal) => principal?.accessRoleId === AccessRoleIds.SHARED_LINK_OWNER,
  );
  const grantsPublicOwner = req.body?.publicAccessRoleId === AccessRoleIds.SHARED_LINK_OWNER;

  if (grantsOwner || grantsPublicOwner) {
    return res.status(400).json({
      error: 'Bad Request',
      message: 'Shared link owner permissions cannot be changed',
    });
  }

  const userMutations = [...updated, ...removed].filter(
    (principal) => principal?.type === PrincipalType.USER && principal?.id,
  );

  if (userMutations.length === 0) {
    return next();
  }

  try {
    const link = await findSharedLinkById(req.params.resourceId);
    const ownerId = link?.user?.toString();
    const touchesOwner = ownerId
      ? userMutations.some((principal) => principal.id?.toString() === ownerId)
      : false;

    if (touchesOwner) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Shared link owner permissions cannot be changed',
      });
    }
  } catch (_error) {
    return res.status(500).json({
      error: 'Internal Server Error',
      message: 'Failed to validate shared link owner permissions',
    });
  }

  return next();
};

/**
 * GET /api/permissions/{resourceType}/{resourceId}
 * Get all permissions for a specific resource
 * SECURITY: Requires SHARE permission to view resource permissions
 */
router.get(
  '/:resourceType/:resourceId',
  ownAgentPermissions,
  checkResourcePermissionAccess(PermissionBits.SHARE),
  getResourcePermissions,
);

/* TENANT-ONLY: for a member, who may not read who else has a thing: which of their own teams hold it and let them take it out. */
router.get('/:resourceType/:resourceId/teams', takeableTeams);

/**
 * PUT /api/permissions/{resourceType}/{resourceId}
 * Bulk update permissions for a specific resource
 * SECURITY: Requires resource ACL SHARE and role SHARE to modify resource permissions
 * SECURITY: Requires SHARE_PUBLIC permission to enable public sharing
 */
router.put(
  '/:resourceType/:resourceId',
  /* TENANT-ONLY: taking a thing back from a team asks its writer alone, so a member who may take things out passes no owner's gate. */
  takeBackFromTeams(detachChatsAfterwards),
  refusePersonalSkillSharing,
  ownAgentPermissions,
  oneBuilderSharing,
  checkResourcePermissionAccess(PermissionBits.SHARE),
  checkShareAccessUnlessAgentAdmin,
  checkSharePublicAccess,
  rejectSharedLinkOwnerPermissionChanges,
  guardSharedLinkAccess,
  detachChatsAfterwards,
  configMiddleware,
  updateResourcePermissions,
);

/**
 * GET /api/permissions/{resourceType}/effective/all
 * Get user's effective permissions for all accessible resources of a type
 */
router.get('/:resourceType/effective/all', getAllEffectivePermissions);

/**
 * GET /api/permissions/{resourceType}/{resourceId}/effective
 * Get user's effective permissions for a specific resource
 */
router.get('/:resourceType/:resourceId/effective', getUserEffectivePermissions);

module.exports = router;
