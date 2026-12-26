import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { logger } from '@librechat/data-schemas';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, createMCPLastToolListMethods } from '@librechat/data-schemas';
import type { LCAvailableTools } from './types';
import {
  isKeptAcrossRestarts,
  isOfAnotherService,
  keptListServers,
  LIST_FORM,
  createMCPLastToolLists,
  readMCPSignIn,
  refreshAfterFirstCall,
  startDeferredRefreshes,
} from './lastTools';
import { MCP_APPS_CAPABILITY_PROFILE, STANDARD_MCP_CAPABILITY_PROFILE } from './capabilities';
import { createMCPCatalogStore } from './catalog/store';
import { MCPTokenStorage } from './oauth/tokens';
import { createMCPToolCacheService, formatMCPServerTools } from './tools';
import type { ParsedServerConfig } from './types';

/** The token records hold their secrets encrypted with the installation's key, which no spec has. */
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: async (value: string) => value,
  decryptV2: async (value: string) => value,
}));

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

describe('the list of a service somebody else runs', () => {
  const remote = { ...scope, anyRelease: true };

  it('outlives an update, through its prune, where the installation own does not', async () => {
    await lists().save({ ...remote, tools: tools('a') });
    await lists().save({ ...scope, serverName: 'own', tools: tools('b') });

    await lists('r2').prune([scope, { ...scope, serverName: 'own' }]);

    await expect(lists('r2').load(remote)).resolves.toEqual(tools('a'));
    await expect(lists('r2').load({ ...scope, serverName: 'own' })).resolves.toBeNull();
    await expect(lists('r2').load({ ...remote, configGeneration: 'g2' })).resolves.toBeNull();
  });

  it('is read only in the form this program gives a list', () => {
    const formatted = formatMCPServerTools(
      'srv.one',
      [
        {
          name: 'srv.one_search',
          description: 'Search',
          inputSchema: {
            type: 'object',
            $defs: { q: { type: 'string', const: 'x' } },
            properties: {
              query: { $ref: '#/$defs/q' },
              either: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              file: { type: 'string' },
            },
          },
        },
        { name: 'bare' },
        { name: 'shown_to_the_app_only', _meta: { ui: { visibility: ['app'] } } },
      ],
      [{ tool: 'srv.one_search', argument: 'file', shape: 'base64' }],
    );

    /** Changed the formatting? Put this digest in `LIST_FORM`: the lists written in the old form are then not read. */
    expect(createHash('sha256').update(JSON.stringify(formatted)).digest('hex')).toBe(LIST_FORM);
  });

  it('is one reached over https', () => {
    const at = (url: string) => ({ type: 'streamable-http', url }) as ParsedServerConfig;

    expect(isOfAnotherService(at('https://mcp.example.com/mcp'))).toBe(true);
    expect(isOfAnotherService(at('http://127.0.0.1:8333/mcp'))).toBe(false);
    expect(isOfAnotherService({ command: 'node' } as unknown as ParsedServerConfig)).toBe(false);
  });
});

describe('a person and a server, asked under both capability profiles', () => {
  const chats = {
    ...scope,
    configGeneration: 'apps-gen',
    capabilityProfile: MCP_APPS_CAPABILITY_PROFILE,
  };
  const other = {
    ...scope,
    configGeneration: 'standard-gen',
    capabilityProfile: STANDARD_MCP_CAPABILITY_PROFILE,
  };

  it('keeps the chats list when a connection without MCP Apps writes its own or a note', async () => {
    const kept = lists();
    await kept.save({ ...chats, tools: tools('a') });

    await kept.save({ ...other, tools: tools('b') });
    await expect(kept.load(chats)).resolves.toEqual(tools('a'));
    await expect(kept.load(other)).resolves.toEqual(tools('b'));

    await kept.saveHold({
      ...other,
      hold: { needsSignIn: false, failures: 1, retryAt: 0, expireAt: Date.now() + 60_000 },
    });
    await expect(kept.load(chats)).resolves.toEqual(tools('a'));
  });

  it('removes both with the person', async () => {
    const kept = lists();
    await kept.save({ ...chats, tools: tools('a') });
    await kept.save({ ...other, tools: tools('b') });
    await expect(kept.holders()).resolves.toEqual([
      expect.objectContaining({ serverNames: [scope.serverName] }),
    ]);

    await kept.remove(scope.userId, [scope.serverName]);

    await expect(kept.load(chats)).resolves.toBeNull();
    await expect(kept.load(other)).resolves.toBeNull();
  });
});

describe('a list that is not found says why', () => {
  const why = () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
    return async (load: Promise<unknown>) => {
      await load;
      const said = info.mock.calls.map(([line]) => String(line)).join(' | ');
      info.mockRestore();
      return said;
    };
  };

  it('nothing kept, a note in its place, another configuration or another sign-in', async () => {
    const kept = lists();
    await expect(why()(kept.load(scope))).resolves.toContain('srv.one: none is kept');

    await kept.saveHold({
      ...scope,
      hold: { needsSignIn: false, failures: 1, retryAt: 0, expireAt: Date.now() + 60_000 },
    });
    await expect(why()(kept.load(scope))).resolves.toContain('a note that it did not answer');

    await kept.save({ ...scope, tools: tools('a') });
    await expect(why()(kept.load({ ...scope, configGeneration: 'g2' }))).resolves.toMatch(
      /kept under key [0-9a-f]{8}, looked for under [0-9a-f]{8}/,
    );
    await expect(why()(kept.load(scope))).resolves.toBe('');

    const signed = createMCPLastToolLists(
      createMCPLastToolListMethods(mongoose),
      () => 'r1',
      async () => null,
    );
    await expect(why()(signed.load({ ...scope, underSignIn: true }))).resolves.toContain(
      'no sign-in that holds',
    );
  });
});

describe('a list met under a configuration that did not write it', () => {
  it('is what a failed inspection leaves: no configuration to judge its lists by', () => {
    const inspected = { type: 'streamable-http', url: 'https://a.example.com/mcp' };
    const failed = { ...inspected, inspectionFailed: true };

    const servers = keptListServers({
      known: inspected as ParsedServerConfig,
      unknown: failed as ParsedServerConfig,
    });

    expect(servers.filter(({ serverName }) => serverName === 'known')).toEqual([
      { serverName: 'known', configGeneration: expect.any(String) },
      { serverName: 'known', configGeneration: expect.any(String) },
    ]);
    expect(servers.filter(({ serverName }) => serverName === 'unknown')).toEqual([
      { serverName: 'unknown' },
    ]);
  });

  it('survives a prune that could not tell the configuration of its server', async () => {
    const kept = lists();
    await kept.save({ ...scope, tools: tools('a') });

    await kept.prune([{ serverName: scope.serverName }]);

    await expect(kept.load(scope)).resolves.toEqual(tools('a'));
  });

  it('survives a read under a signed-in server configuration that did not write it', async () => {
    const signed = createMCPLastToolLists(
      createMCPLastToolListMethods(mongoose),
      () => 'r1',
      async () => 'sign-in',
    );
    const under = { ...scope, underSignIn: true };
    await signed.save({ ...under, tools: tools('a'), signInId: 'sign-in' });

    await expect(signed.load({ ...under, configGeneration: 'a-stub' })).resolves.toBeNull();

    await expect(signed.load(under)).resolves.toEqual(tools('a'));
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
  const identifier = `mcp:${scope.serverName}`;
  let methods: ReturnType<typeof createMethods>;
  beforeAll(() => {
    createModels(mongoose);
    methods = createMethods(mongoose);
  });

  /** What a sign-in, or a refresh of `set`, leaves in the token records. */
  const store = async (expectedCredentialSetId?: string, expires_in = 3600) =>
    MCPTokenStorage.storeTokens({
      userId: scope.userId,
      serverName: scope.serverName,
      tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', expires_in },
      createToken: methods.createToken,
      updateToken: methods.updateToken,
      findToken: methods.findToken,
      deleteTokens: methods.deleteTokens,
      clientInfo: { client_id: 'c' },
      expectedCredentialSetId,
    });
  /** A new process: nothing of the last one but what the database holds. */
  const restarted = () =>
    createMCPLastToolLists(
      createMCPLastToolListMethods(mongoose),
      () => 'r2',
      (userId, serverName) => readMCPSignIn({ userId, serverName, findToken: methods.findToken }),
    );
  const listed = async () => {
    const signedIn = await store();
    await restarted().save({ ...under, tools: tools('a'), signInId: signedIn.sign_in_id });
    return signedIn;
  };

  it('outlives a token refresh and a restart, so the next message connects nothing', async () => {
    const signedIn = await listed();

    /** As a refresh does it: the cached list is invalidated, then the new tokens are stored. */
    await restarted().invalidate(scope.userId, scope.serverName);
    const refreshed = await store(signedIn.credential_set_id);

    expect(refreshed.credential_set_id).not.toBe(signedIn.credential_set_id);
    expect(refreshed.sign_in_id).toBe(signedIn.sign_in_id);
    await expect(restarted().load(under)).resolves.toEqual(tools('a'));
  });

  it("is nobody else's after another interactive sign-in", async () => {
    await listed();
    await store();

    await expect(restarted().load(under)).resolves.toBeNull();
    await expect(count()).resolves.toBe(0);
  });

  it('is written only by a connection that used the sign-in the person holds', async () => {
    const before = await store();
    await store();

    await restarted().save({ ...under, tools: tools('a'), signInId: before.sign_in_id });
    await restarted().save({ ...under, tools: tools('a') });

    await expect(count()).resolves.toBe(0);
  });

  it('is offered no more once the refresh was refused, the credential rejected or it expired', async () => {
    for (const field of ['refused_refresh_set_id', 'rejected_credential_set_id'] as const) {
      const signedIn = await listed();
      await MCPTokenStorage.markAuthorizationRejected({
        userId: scope.userId,
        serverName: scope.serverName,
        credentialSetId: signedIn.credential_set_id as string,
        findToken: methods.findToken,
        updateToken: methods.updateToken,
        field,
      });
      await expect(restarted().load(under)).resolves.toBeNull();
      await expect(count()).resolves.toBe(0);
    }
    await listed();
    await methods.deleteTokens({ userId: scope.userId, identifier });
    await methods.deleteTokens({ userId: scope.userId, identifier: `${identifier}:refresh` });
    await expect(restarted().load(under)).resolves.toBeNull();
    await expect(count()).resolves.toBe(0);
  });

  it('is kept for a sign-in older than the identity from its first refresh on', async () => {
    const signedIn = await store();
    await mongoose.connection
      .collection('tokens')
      .updateMany({}, { $unset: { 'metadata.sign_in_id': '' } });
    await expect(restarted().load(under)).resolves.toBeNull();

    const refreshed = await store(signedIn.credential_set_id);
    await restarted().save({ ...under, tools: tools('a'), signInId: refreshed.sign_in_id });

    expect(refreshed.sign_in_id).toEqual(expect.any(String));
    await expect(restarted().load(under)).resolves.toEqual(tools('a'));
  });

  it('leaves the note of a refused server when it finds no sign-in', async () => {
    const hold = {
      needsSignIn: true,
      failures: 1,
      retryAt: Date.now(),
      expireAt: Date.now() + 60_000,
    };
    await restarted().saveHold({ ...scope, hold });

    await restarted().load(under);

    await expect(restarted().loadHold(scope)).resolves.toEqual(hold);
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
