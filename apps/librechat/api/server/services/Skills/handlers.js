const { createSkillsHandlers, mergeDeploymentSkillIds } = require('@librechat/api');
const { isValidObjectIdString } = require('@librechat/data-schemas');
const { PermissionBits } = require('librechat-data-provider');
const { createSkill, updateSkill, deleteSkillFile, getUserById } = require('~/models');
const { canUseLearnedSkills, tenantActive } = require('~/server/services/tenantAccess');
const {
  refuseDeploymentName,
  refuseDeploymentRename,
} = require('~/server/services/Skills/personal');
const {
  findAccessibleResources,
  findPubliclyAccessibleResources,
  hasPublicPermission,
  grantPermission,
} = require('~/server/services/PermissionService');
const {
  getSkillDbMethods,
  withDeploymentSkillIds,
  getSkillStrategyFunctions,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { deleteSkillById, deleteSkillForLegacy } = require('./deletion');

function getSkillsHandlers() {
  const skillDbMethods = getSkillDbMethods();
  return createSkillsHandlers({
    createSkill: refuseDeploymentName(createSkill),
    getSkillById: skillDbMethods.getSkillById,
    listSkillsByAccess: skillDbMethods.listSkillsByAccess,
    updateSkill: refuseDeploymentRename(updateSkill),
    deleteSkill: deleteSkillForLegacy,
    deleteSkillById,
    listSkillFiles: skillDbMethods.listSkillFiles,
    deleteSkillFile,
    getSkillFileByPath: skillDbMethods.getSkillFileByPath,
    updateSkillFileContent: skillDbMethods.updateSkillFileContent,
    getStrategyFunctions: getSkillStrategyFunctions,
    canUseLearnedSkills,
    // LOR-708: with the tenant layer active a personal skill is its author's alone: no sharing, no public list, no tenant-wide listing.
    personalSkillsOnly: tenantActive,
    findAccessibleResources: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? withDeploymentSkillIds(
            await findAccessibleResources(params),
            await getUserById(params.userId, 'email'),
          )
        : findAccessibleResources(params),
    // The public lists carry no person: the owner's learned skills stay out of them, an owner or administrator
    // reaches those through `findAccessibleResources` above. With the tenant layer active no database skill is public (a personal
    // skill is its author's alone), only the deployment ones are.
    findPubliclyAccessibleResources: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? mergeDeploymentSkillIds(
            tenantActive() ? [] : await findPubliclyAccessibleResources(params),
            {
              includeOwnerOnly: false,
            },
          )
        : findPubliclyAccessibleResources(params),
    hasPublicPermission: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? mergeDeploymentSkillIds([], { includeOwnerOnly: false }).some(
            (id) => id.toString() === params.resourceId.toString(),
          ) ||
          (!tenantActive() && hasPublicPermission(params))
        : hasPublicPermission(params),
    grantPermission,
    isValidObjectIdString,
  });
}
module.exports = { getSkillsHandlers };
