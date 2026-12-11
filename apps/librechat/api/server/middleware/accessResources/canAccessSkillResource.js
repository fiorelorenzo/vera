const { ResourceType, PermissionBits } = require('librechat-data-provider');
const { canAccessResource } = require('./canAccessResource');
const { getSkillById } = require('~/models');
const { userKeyOf } = require('~/server/services/tenantBank');
const { getDeploymentSkillById } = require('@librechat/api');
const {
  tenantActive,
  canUseLearnedSkills,
  ownsPersonalSkill,
} = require('~/server/services/tenantAccess');

/**
 * Skill-specific middleware factory that checks skill access permissions.
 * Wraps the generic `canAccessResource` with the SKILL resource type and
 * `getSkillById` as the ID resolver.
 *
 * @param {Object} options
 * @param {number} options.requiredPermission - Permission bit required (1=view, 2=edit, 4=delete, 8=share)
 * @param {string} [options.resourceIdParam='id'] - Route parameter name holding the skill id
 * @returns {Function} Express middleware
 */
const canAccessSkillResource = (options) => {
  const { requiredPermission, resourceIdParam = 'id' } = options || {};

  if (!requiredPermission || typeof requiredPermission !== 'number') {
    throw new Error('canAccessSkillResource: requiredPermission is required and must be a number');
  }

  const aclMiddleware = canAccessResource({
    resourceType: ResourceType.SKILL,
    requiredPermission,
    resourceIdParam,
    idResolver: getSkillById,
  });

  return (req, res, next) => {
    const rawResourceId = req.params[resourceIdParam];
    const deploymentSkill = rawResourceId ? getDeploymentSkillById(rawResourceId) : null;
    if (!deploymentSkill) {
      // LOR-708: a database skill is personal. The ACL above says whether the person MAY be given it; the head's
      // rule is that only its author is, so a skill shared with someone, or made public, still answers not found to them.
      return aclMiddleware(req, res, async (error) => {
        if (error) {
          return next(error);
        }
        try {
          // The ACL returns early for an administrator without resolving the skill, so the author is read here from the
          // document itself: an administrator reads and deletes their own skill and gets not found on anyone else's.
          let skill = req.resourceAccess?.resourceInfo;
          if (!skill && tenantActive()) {
            skill = await getSkillById(rawResourceId);
          }
          if (!ownsPersonalSkill(req.user, skill)) {
            return res.status(404).json({ error: 'Skill not found' });
          }
          return next();
        } catch (err) {
          return next(err);
        }
      });
    }
    // LOR-920: another person's library skill does not exist for this person, whatever they ask and whatever their role.
    const person = deploymentSkill.sourceMetadata?.person;
    if (person !== undefined && person !== userKeyOf(req.user)) {
      return res.status(404).json({ error: 'Skill not found' });
    }
    if (deploymentSkill.sourceMetadata?.ownerOnly === true && !canUseLearnedSkills(req.user)) {
      return res.status(404).json({ error: 'Skill not found' });
    }
    if (requiredPermission !== PermissionBits.VIEW) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Deployment skills are read-only',
      });
    }
    req.resourceAccess = {
      resourceType: ResourceType.SKILL,
      resourceId: deploymentSkill._id,
      customResourceId: rawResourceId,
      permission: requiredPermission,
      userId: req.user?.id,
      resourceInfo: deploymentSkill,
    };
    return next();
  };
};

module.exports = {
  canAccessSkillResource,
};
