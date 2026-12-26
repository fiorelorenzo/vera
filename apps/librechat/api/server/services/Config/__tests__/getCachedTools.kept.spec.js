const mongoose = require('mongoose');
const {
  MCP_APPS_CAPABILITY_PROFILE,
  STANDARD_MCP_CAPABILITY_PROFILE,
  MCPServersRegistry,
} = require('@librechat/api');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** The head's models, registered on this connection as the app registers them. */
require('~/db/models');
/** The kept lists as the head builds them, over its real models: a method the object lacks fails here, not at a start. */
const { lastToolLists } = require('../getCachedTools');

const { updateMCPServerTools, getLastMCPServerTools } = require('../mcp');
const { getMCPToolsCacheGeneration } = require('../getCachedTools');

const scope = { serverName: 'srv', configGeneration: 'g1' };
const tools = {
  search_mcp_srv: {
    type: 'function',
    function: { name: 'search_mcp_srv', description: 'd', parameters: { type: 'object' } },
  },
};

let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  MCPServersRegistry.createInstance(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

describe('the kept tool lists of the head', () => {
  it('does everything the prune at start and a turn ask of it, against the database', async () => {
    const person = new mongoose.Types.ObjectId();
    await mongoose.connection
      .collection('users')
      .insertOne({ _id: person, email: 'p@example.test' });
    const userId = String(person);
    const hold = {
      needsSignIn: false,
      failures: 1,
      retryAt: Date.now() + 60_000,
      expireAt: Date.now() + 120_000,
    };

    await lastToolLists.save({ ...scope, userId, tools });
    await lastToolLists.prune([scope]);
    await expect(lastToolLists.holders()).resolves.toEqual([
      expect.objectContaining({ userId, serverNames: ['srv'] }),
    ]);
    await expect(lastToolLists.load({ ...scope, userId })).resolves.toEqual(tools);
    await lastToolLists.invalidate(userId, 'srv');
    await expect(lastToolLists.load({ ...scope, userId })).resolves.toBeNull();

    await lastToolLists.saveHold({ ...scope, userId, hold });
    await expect(lastToolLists.loadHold({ ...scope, userId })).resolves.toEqual(hold);
    await lastToolLists.releaseHold(userId, 'srv');
    /** A server that signs people in, for a person who is not signed in: every method of that path, and nothing kept. */
    await lastToolLists.save({ ...scope, userId, tools, underSignIn: true, signInId: 'none' });
    await expect(lastToolLists.load({ ...scope, userId, underSignIn: true })).resolves.toBeNull();
    await lastToolLists.remove(userId);
    await expect(lastToolLists.holders()).resolves.toEqual([]);
  });

  it('keeps a chat its list when the same server is then read without MCP Apps', async () => {
    const person = new mongoose.Types.ObjectId();
    await mongoose.connection
      .collection('users')
      .insertOne({ _id: person, email: 'q@example.test' });
    const userId = String(person);
    const serverName = 'srv';
    const serverConfig = { type: 'streamable-http', url: 'https://srv.example.test/mcp' };
    const read = async (capabilityProfile, name) =>
      updateMCPServerTools({
        userId,
        serverName,
        serverConfig,
        capabilityProfile,
        tools: [{ name, inputSchema: { type: 'object' } }],
        publicationGeneration: await getMCPToolsCacheGeneration({ userId, serverName }),
      });
    const kept = async (capabilityProfile) =>
      Object.keys(
        (await getLastMCPServerTools(userId, serverName, serverConfig, capabilityProfile)) ?? {},
      );

    await read(MCP_APPS_CAPABILITY_PROFILE, 'chats');
    await read(STANDARD_MCP_CAPABILITY_PROFILE, 'other');

    await expect(kept(MCP_APPS_CAPABILITY_PROFILE)).resolves.toEqual(['chats_mcp_srv']);
    await expect(kept(STANDARD_MCP_CAPABILITY_PROFILE)).resolves.toEqual(['other_mcp_srv']);
  });
});
