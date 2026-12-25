import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMCPLastToolListMethods } from '@librechat/data-schemas';
import type { LCAvailableTools } from './types';
import {
  isKeptAcrossRestarts,
  createMCPLastToolLists,
  readMCPSignIn,
  refreshAfterFirstCall,
  startDeferredRefreshes,
} from './lastTools';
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
const people = {
  u1: new mongoose.Types.ObjectId(),
  u2: new mongoose.Types.ObjectId(),
};
const U1 = String(people.u1);
const U2 = String(people.u2);
const scope = { userId: U1, serverName: 'srv.one', configGeneration: 'g1' };
beforeEach(async () => {
  await mongoose.connection.db?.dropDatabase();
  await mongoose.connection
    .collection('users')
    .insertMany(Object.values(people).map((_id) => ({ _id, email: `${_id}@example.test` })));
});

const lists = (release = 'r1') =>
  createMCPLastToolLists(createMCPLastToolListMethods(mongoose), () => release);

describe('kept tool lists', () => {
  it('answers only the person, server, configuration and release that wrote the list', async () => {
    await lists().save({ ...scope, tools: tools('a_mcp_srv') });

    await expect(lists().load(scope)).resolves.toEqual(tools('a_mcp_srv'));
    await expect(lists().load({ ...scope, userId: U2 })).resolves.toBeNull();
    await expect(lists().load({ ...scope, serverName: 'other' })).resolves.toBeNull();
    await expect(lists().load({ ...scope, configGeneration: 'g2' })).resolves.toBeNull();
    await expect(lists('r2').load(scope)).resolves.toBeNull();
  });

  it('removes a person lists by server or all of them', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });
    await kept.save({ ...scope, serverName: 'two', tools: tools('b') });
    await kept.save({ ...scope, userId: U2, tools: tools('c') });

    await kept.remove(U1, ['two']);
    await expect(kept.load({ ...scope, serverName: 'two' })).resolves.toBeNull();
    await expect(kept.load(scope)).resolves.not.toBeNull();

    await kept.remove(U1);
    await expect(kept.load(scope)).resolves.toBeNull();
    await expect(kept.load({ ...scope, userId: U2 })).resolves.not.toBeNull();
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

describe('the note of a server that did not answer', () => {
  const hold = {
    needsSignIn: true,
    failures: 2,
    retryAt: Date.now() + 60_000,
    expireAt: Date.now() + 120_000,
  };
  const count = () => mongoose.connection.collection('mcp_last_tool_lists').countDocuments();

  it('takes the place of the list, and the next list takes its own back', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });

    await kept.saveHold({ ...scope, hold });
    await expect(kept.load(scope)).resolves.toBeNull();
    await expect(kept.loadHold(scope)).resolves.toEqual(hold);

    await kept.save({ ...scope, tools: tools('a') });
    await expect(kept.loadHold(scope)).resolves.toBeNull();
    await kept.releaseHold(scope.userId, scope.serverName);
    await expect(count()).resolves.toBe(1);
  });

  it('asks for the expiry index again after it could not be made', async () => {
    const collection = mongoose.connection.collection('mcp_last_tool_lists');
    const created = jest
      .spyOn(Object.getPrototypeOf(collection), 'createIndex')
      .mockRejectedValueOnce(new Error('not now'));
    const kept = lists();

    await expect(kept.saveHold({ ...scope, hold })).rejects.toThrow('not now');
    await kept.saveHold({ ...scope, hold });

    expect(created).toHaveBeenCalledTimes(2);
    await expect(kept.loadHold(scope)).resolves.toEqual(hold);
    created.mockRestore();
  });

  it('outlives an update, under one configuration, and not past its time', async () => {
    await lists().saveHold({ ...scope, hold });
    await lists('r2').prune([{ serverName: scope.serverName, configGeneration: 'g1' }]);
    await expect(lists('r2').loadHold(scope)).resolves.toEqual(hold);
    await expect(lists().loadHold({ ...scope, configGeneration: 'g2' })).resolves.toBeNull();

    await lists().saveHold({ ...scope, hold: { ...hold, expireAt: Date.now() - 1 } });
    await expect(lists().loadHold(scope)).resolves.toBeNull();
  });

  it('goes with a release, a removal and a prune, and is written for nobody who ended', async () => {
    const kept = lists();
    await kept.saveHold({ ...scope, hold });
    await kept.releaseHold(scope.userId, scope.serverName);
    await kept.saveHold({ ...scope, hold });
    await kept.remove(scope.userId, [scope.serverName]);
    await kept.saveHold({ ...scope, hold });
    await kept.prune([{ serverName: scope.serverName, configGeneration: 'g2' }]);
    await expect(count()).resolves.toBe(0);

    await mongoose.connection
      .collection('users')
      .updateOne({ _id: people.u1 }, { $set: { accessEndedAt: new Date() } });
    await kept.saveHold({ ...scope, hold });
    await expect(count()).resolves.toBe(0);
  });
});

describe('the list of a server that signs the person in', () => {
  const under = { ...scope, underSignIn: true };
  const count = () => mongoose.connection.collection('mcp_last_tool_lists').countDocuments();
  let held: string | null = 'set-1';
  const signedIn = () =>
    createMCPLastToolLists(
      createMCPLastToolListMethods(mongoose),
      () => 'r1',
      async () => held,
    );
  beforeEach(() => {
    held = 'set-1';
  });

  it('is read only under the sign-in that read it', async () => {
    await signedIn().save({ ...under, tools: tools('a') });
    await expect(signedIn().load(under)).resolves.toEqual(tools('a'));

    held = 'set-2';
    await expect(signedIn().load(under)).resolves.toBeNull();
  });

  it('is removed once the sign-in ended, and never written without one', async () => {
    await signedIn().save({ ...under, tools: tools('a') });
    held = null;

    await expect(signedIn().load(under)).resolves.toBeNull();
    await expect(count()).resolves.toBe(0);
    await signedIn().save({ ...under, tools: tools('a') });
    await lists().save({ ...under, tools: tools('a') });
    await expect(count()).resolves.toBe(0);
  });

  it('leaves the note of a refused server when it finds no sign-in', async () => {
    const hold = {
      needsSignIn: true,
      failures: 1,
      retryAt: Date.now(),
      expireAt: Date.now() + 60_000,
    };
    await signedIn().saveHold({ ...scope, hold });
    held = null;

    await signedIn().load(under);

    await expect(signedIn().loadHold(scope)).resolves.toEqual(hold);
  });
});

describe('the sign-in a person holds for a server', () => {
  const token = (expiresAt: number, set?: string) => ({
    expiresAt: new Date(expiresAt),
    metadata: new Map(set ? [['credential_set_id', set]] : []),
  });
  const read = (access: object | null, refresh: object | null) =>
    readMCPSignIn({
      userId: 'u',
      serverName: 'srv',
      findToken: (async ({ type }: { type: string }) =>
        type === 'mcp_oauth' ? access : refresh) as never,
    });

  it('holds while a token, or the one that renews it, has not expired', async () => {
    const later = Date.now() + 60_000;
    const before = Date.now() - 60_000;

    await expect(read(token(later, 'a'), null)).resolves.toBe('a');
    await expect(read(token(before, 'a'), token(later, 'b'))).resolves.toBe('b');
    await expect(read(token(later), null)).resolves.toBe('');
    await expect(read(token(before, 'a'), token(before, 'a'))).resolves.toBeNull();
    await expect(read(null, null)).resolves.toBeNull();
  });
});

describe('who keeps a list', () => {
  it('writes none for a person who is gone or whose access has ended', async () => {
    const kept = lists();
    await mongoose.connection
      .collection('users')
      .updateOne({ _id: people.u1 }, { $set: { accessEndedAt: new Date() } });

    await kept.save({ ...scope, tools: tools('a') });
    await kept.save({ ...scope, userId: String(new mongoose.Types.ObjectId()), tools: tools('a') });

    await expect(
      mongoose.connection.collection('mcp_last_tool_lists').countDocuments(),
    ).resolves.toBe(0);
  });

  it('names each holder with the person, or none once their access ended', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });
    await kept.save({ ...scope, userId: U2, tools: tools('b') });
    await mongoose.connection
      .collection('users')
      .updateOne({ _id: people.u2 }, { $set: { agentTriggerDeletionStartedAt: new Date() } });

    const holders = await kept.holders();

    expect(holders.find(({ userId }) => userId === U1)?.person?.email).toContain(U1);
    expect(holders.find(({ userId }) => userId === U2)?.person).toBeNull();
  });

  it('keeps through a prune the list of a server a person added', async () => {
    const kept = lists();
    await mongoose.connection.collection('mcpservers').insertOne({ serverName: 'mine' });
    await kept.save({ ...scope, serverName: 'mine', tools: tools('a') });

    await kept.prune([{ serverName: 'srv.one', configGeneration: 'g1' }]);

    await expect(kept.load({ ...scope, serverName: 'mine' })).resolves.not.toBeNull();
  });

  it('is no server that acts on behalf of the person', () => {
    const config = { type: 'streamable-http', url: 'https://a.example.test/mcp' };

    expect(isKeptAcrossRestarts(config as ParsedServerConfig)).toBe(true);
    expect(isKeptAcrossRestarts({ ...config, requiresOAuth: true } as ParsedServerConfig)).toBe(
      true,
    );
    expect(
      isKeptAcrossRestarts({ ...config, obo: { scopes: 'x' } } as unknown as ParsedServerConfig),
    ).toBe(false);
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
    await catalog.setCachedToolsIfCurrent(tools('a'), {
      ...scope,
      publicationGeneration,
      keepAcrossRestarts: true,
    });
    await expect(kept.load(scope)).resolves.toEqual(tools('a'));

    await catalog.invalidateCachedTools({ userId: U1, serverName: 'srv.one' });
    await expect(kept.load(scope)).resolves.toBeNull();

    /** A discovery that started before the sign-out publishes under the old generation. */
    await expect(
      catalog.setCachedToolsIfCurrent(tools('late'), {
        ...scope,
        publicationGeneration,
        keepAcrossRestarts: true,
      }),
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

  it('asks for the list of a server that signs the person in under their sign-in', async () => {
    const getLastTools = jest.fn().mockResolvedValue(tools('a'));
    const { getLastMCPServerTools } = service(getLastTools);

    await getLastMCPServerTools('u1', 'srv', { ...config, requiresOAuth: true }, 'apps');

    expect(getLastTools).toHaveBeenCalledWith(expect.objectContaining({ underSignIn: true }));
  });
});

describe('the refresh of a served list', () => {
  afterEach(() => jest.useRealTimers());

  it('stays within the limit across turns and starts processes after dials', async () => {
    const started: string[] = [];
    const finish: Array<() => void> = [];
    const task = (name: string) => () => {
      started.push(name);
      return new Promise<void>((resolve) => finish.push(resolve));
    };
    const turn = {};
    refreshAfterFirstCall(turn, 'process', task('process'), { stdio: true, limit: 2 });
    refreshAfterFirstCall(turn, 'one', task('one'), { limit: 2 });
    refreshAfterFirstCall(turn, 'two', task('two'), { limit: 2 });

    startDeferredRefreshes(turn);
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['one', 'two']);

    finish[0]();
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['one', 'two', 'process']);
    finish.forEach((done) => done());
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('waits for the turn to release it and runs one at a time per key', async () => {
    jest.useFakeTimers();
    const turn = {};
    const refresh = jest.fn().mockResolvedValue(undefined);

    refreshAfterFirstCall(turn, 'k', refresh);
    refreshAfterFirstCall({}, 'k', refresh);
    expect(refresh).not.toHaveBeenCalled();

    startDeferredRefreshes(turn);
    await jest.advanceTimersByTimeAsync(0);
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
