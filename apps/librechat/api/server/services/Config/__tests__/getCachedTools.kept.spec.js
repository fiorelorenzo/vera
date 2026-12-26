const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** The head's models, registered on this connection as the app registers them. */
require('~/db/models');
/** The kept lists as the head builds them, over its real models: a method the object lacks fails here, not at a start. */
const { lastToolLists } = require('../getCachedTools');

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
});
