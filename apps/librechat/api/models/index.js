const mongoose = require('mongoose');
const {
  runAsSystem,
  createMethods,
  createToolFavoriteMethods,
  createPostgresFavoriteBackend,
  setTeamsSwitch,
} = require('@librechat/data-schemas');
const {
  matchModelName,
  findMatchingPattern,
  isDeploymentSkillId,
  createMessageBudgetReader,
  createFavoriteRuntime,
  getPersistenceConfig,
  createChannelStorageConfigReader,
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

const messageBudget = createMessageBudgetReader();
const channelStorageConfig = createChannelStorageConfigReader();

const favorites = createFavoriteRuntime(
  createToolFavoriteMethods(mongoose),
  process.env,
  createPostgresFavoriteBackend,
);

/* TENANT-ONLY: whether a tenant has teams, by the access it has now, which the database is the source of for some (data-schemas `tenant/teamsHeld.ts`). */
setTeamsSwitch((tenantId) => {
  if (!process.env.TENANT_ACCESS) {
    return false;
  }
  return require('~/server/services/tenantAccess').tenantAccess(tenantId)?.teams !== undefined;
});

const methods = createMethods(mongoose, {
  toolFavorites: favorites.methods,
  matchModelName,
  findMatchingPattern,
  isExternalSkillId: isDeploymentSkillId,
  getCache: getLogStores,
  getChannelStorageConfig: channelStorageConfig.getConfig,
  getMCPAppMessageBudget: messageBudget.getBudget,
});

const seedDatabase = async () => {
  await methods.initializeRoles();
  await methods.seedDefaultRoles();
  await methods.ensureDefaultCategories();
  /* TENANT-ONLY: the ADMIN role's grants are the platform's, whichever tenant the seed runs in (`config/tenant-stamp.js`). */
  await runAsSystem(methods.seedSystemGrants);
  /* TENANT-ONLY: the installation's own team, one record (data-schemas `models/team.ts`). */
  if (process.env.TENANT_ACCESS) {
    await methods.ensureHomeTeam();
  }
};

module.exports = {
  ...methods,
  initializeFavorites: (config) => favorites.initialize(getPersistenceConfig(config)),
  closeFavorites: favorites.close,
  initializeMessageBudget: messageBudget.initialize,
  initializeChannelStorageConfig: channelStorageConfig.initialize,
  seedDatabase,
  /** TENANT-ONLY (docs/develop/outside-doors.md): what the sign-in for apps keeps about a person goes with their account. */
  eraseOutsideUser: (userId) => require('~/server/services/outside/access').eraseUser(userId),
};
