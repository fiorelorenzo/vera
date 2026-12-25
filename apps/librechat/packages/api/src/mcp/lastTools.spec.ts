import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMCPLastToolListMethods } from '@librechat/data-schemas';
import type { LCAvailableTools } from './types';
import { createMCPLastToolLists, refreshAfterFirstCall, startDeferredRefreshes } from './lastTools';
import { createMCPCatalogStore } from './catalog/store';
import { createMCPToolCacheService } from './tools';
import type { ParsedServerConfig } from './types';

const tools = (name: string): LCAvailableTools => ({
  [name]: {
    type: 'function',
    function: { name, description: 'd', parameters: { type: 'object', properties: {} } },
  },
});

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db?.dropDatabase();
});

const lists = (release = 'r1') =>
  createMCPLastToolLists(createMCPLastToolListMethods(mongoose), () => release);
const scope = { userId: 'u1', serverName: 'srv.one', configGeneration: 'g1' };

describe('kept tool lists', () => {
  it('answers only the person, server, configuration and release that wrote the list', async () => {
    await lists().save({ ...scope, tools: tools('a_mcp_srv') });

    await expect(lists().load(scope)).resolves.toEqual(tools('a_mcp_srv'));
    await expect(lists().load({ ...scope, userId: 'u2' })).resolves.toBeNull();
    await expect(lists().load({ ...scope, serverName: 'other' })).resolves.toBeNull();
    await expect(lists().load({ ...scope, configGeneration: 'g2' })).resolves.toBeNull();
    await expect(lists('r2').load(scope)).resolves.toBeNull();
  });

  it('removes a person lists by server or all of them', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });
    await kept.save({ ...scope, serverName: 'two', tools: tools('b') });
    await kept.save({ ...scope, userId: 'u2', tools: tools('c') });

    await kept.remove('u1', ['two']);
    await expect(kept.load({ ...scope, serverName: 'two' })).resolves.toBeNull();
    await expect(kept.load(scope)).resolves.not.toBeNull();

    await kept.remove('u1');
    await expect(kept.load(scope)).resolves.toBeNull();
    await expect(kept.load({ ...scope, userId: 'u2' })).resolves.not.toBeNull();
  });

  it('prunes what no configured server under its configuration would read', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });
    await kept.save({ ...scope, serverName: 'gone', tools: tools('b') });
    await kept.save({ ...scope, serverName: 'moved', configGeneration: 'old', tools: tools('c') });

    await kept.prune([
      { serverName: 'srv.one', configGeneration: 'g1' },
      { serverName: 'moved', configGeneration: 'new' },
    ]);

    await expect(
      mongoose.connection.collection('mcp_last_tool_lists').countDocuments(),
    ).resolves.toBe(1);
    await expect(kept.load(scope)).resolves.not.toBeNull();
  });
});

describe('the catalog store and the kept lists', () => {
  function store(kept = lists()) {
    const values = new Map<string, unknown>();
    const catalog = createMCPCatalogStore({
      cacheConfig: {},
      ioredisClient: null,
      keyvRedisClient: null,
      lastToolLists: kept,
      getCache: () => ({
        get: async (key: string) => values.get(key),
        set: async (key: string, value: unknown) => {
          values.set(key, value);
          return true;
        },
        delete: async (key: string) => values.delete(key),
      }),
    });
    return { catalog, kept };
  }

  it('keeps a list the cache accepted and removes it with an invalidation', async () => {
    const { catalog, kept } = store();
    const publicationGeneration = (await catalog.getMCPToolsCacheGeneration(scope)) as string;
    await catalog.setCachedToolsIfCurrent(tools('a'), { ...scope, publicationGeneration });
    await expect(kept.load(scope)).resolves.toEqual(tools('a'));

    await catalog.invalidateCachedTools({ userId: 'u1', serverName: 'srv.one' });
    await expect(kept.load(scope)).resolves.toBeNull();

    /** A discovery that started before the sign-out publishes under the old generation. */
    await expect(
      catalog.setCachedToolsIfCurrent(tools('late'), { ...scope, publicationGeneration }),
    ).resolves.toBe(false);
    await expect(kept.load(scope)).resolves.toBeNull();
  });
});

describe('reading a kept list', () => {
  const config = {
    type: 'streamable-http',
    url: 'https://a.example.test/mcp',
  } as ParsedServerConfig;
  const service = (getLastTools: jest.Mock) =>
    createMCPToolCacheService({
      getCachedTools: jest.fn(),
      setCachedTools: jest.fn(),
      getCachedAppServerTools: jest.fn(),
      setCachedAppServerTools: jest.fn(),
      getServerConfig: jest.fn(),
      getLastTools,
    });

  it('asks under the configuration generation, which moves with the address', async () => {
    const getLastTools = jest.fn().mockResolvedValue(tools('a'));
    const { getLastMCPServerTools } = service(getLastTools);

    await getLastMCPServerTools('u1', 'srv', config, 'apps');
    await getLastMCPServerTools(
      'u1',
      'srv',
      { ...config, url: 'https://b.example.test/mcp' } as ParsedServerConfig,
      'apps',
    );

    const [[first], [second]] = getLastTools.mock.calls;
    expect(first.configGeneration).not.toBe(second.configGeneration);
  });

  it('reads none for a server that signs the person in', async () => {
    const getLastTools = jest.fn().mockResolvedValue(tools('a'));
    const { getLastMCPServerTools } = service(getLastTools);

    await expect(
      getLastMCPServerTools('u1', 'srv', { ...config, requiresOAuth: true }, 'apps'),
    ).resolves.toBeNull();
    expect(getLastTools).not.toHaveBeenCalled();
  });
});

describe('the refresh of a served list', () => {
  afterEach(() => jest.useRealTimers());

  it('waits for the turn to release it and runs one at a time per key', async () => {
    jest.useFakeTimers();
    const turn = {};
    const refresh = jest.fn().mockResolvedValue(undefined);

    refreshAfterFirstCall(turn, 'k', refresh);
    refreshAfterFirstCall({}, 'k', refresh);
    expect(refresh).not.toHaveBeenCalled();

    startDeferredRefreshes(turn);
    expect(refresh).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('runs on its own when the turn reports no model call', async () => {
    jest.useFakeTimers();
    const refresh = jest.fn().mockResolvedValue(undefined);

    refreshAfterFirstCall({}, 'orphan', refresh);
    await jest.advanceTimersByTimeAsync(10_000);

    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
