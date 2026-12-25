const { CacheKeys } = require('librechat-data-provider');
const {
  cacheConfig,
  evalKeyvRedisScript,
  ioredisClient,
  keyvRedisClient,
  waitForKeyvRedisClient,
  mcpConfig,
  ToolCacheKeys,
  createMCPCatalogStore,
  createMCPLastToolLists,
  readMCPSignIn,
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

/** TENANT-ONLY (LOR-1704): the lists a restart does not lose. The models are asked for when used: they load through this file. */
const db = () => require('~/models');
const lastToolLists = createMCPLastToolLists(
  {
    findMCPLastToolList: (...args) => db().findMCPLastToolList(...args),
    saveMCPLastToolList: (...args) => db().saveMCPLastToolList(...args),
    deleteMCPLastToolLists: (...args) => db().deleteMCPLastToolLists(...args),
    pruneMCPLastToolLists: (...args) => db().pruneMCPLastToolLists(...args),
    findMCPServerHold: (...args) => db().findMCPServerHold(...args),
    saveMCPServerHold: (...args) => db().saveMCPServerHold(...args),
    deleteMCPServerHold: (...args) => db().deleteMCPServerHold(...args),
    deleteMCPKeptList: (...args) => db().deleteMCPKeptList(...args),
    deleteMCPListUnlessUnder: (...args) => db().deleteMCPListUnlessUnder(...args),
  },
  undefined,
  (userId, serverName) =>
    readMCPSignIn({ userId, serverName, findToken: (...args) => db().findToken(...args) }),
);

const store = createMCPCatalogStore({
  lastToolLists,
  cacheConfig,
  ioredisClient,
  keyvRedisClient: keyvRedisClient ? { eval: evalKeyvRedisScript } : null,
  waitForRedis: waitForKeyvRedisClient,
  userConnectionIdleTimeout: mcpConfig.USER_CONNECTION_IDLE_TIMEOUT,
  getCache: () => getLogStores(CacheKeys.TOOL_CACHE),
});

module.exports = { ToolCacheKeys, lastToolLists, ...store };
