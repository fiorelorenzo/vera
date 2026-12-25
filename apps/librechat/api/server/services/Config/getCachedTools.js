const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const { createMCPLastToolListMethods } = require('@librechat/data-schemas');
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
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

/** TENANT-ONLY (LOR-1704): the lists a restart does not lose. */
const lastToolLists = createMCPLastToolLists(createMCPLastToolListMethods(mongoose));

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
