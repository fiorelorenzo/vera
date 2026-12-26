const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');

const mockUninstall = jest.fn();
jest.mock('../MCP/oauthCleanup', () => ({
  maybeUninstallOAuthMCP: (...args) => mockUninstall(...args),
}));
jest.mock('../Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  decryptV2: async (value) => value,
}));

const { revokeConnectorTokens } = require('../tenantErasure');

const ADA = 'a'.repeat(24);
let server;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(() => mockUninstall.mockReset());
afterEach(async () => {
  await mongoose.connection.db.dropDatabase();
});

const signedIn = (serverName) =>
  mongoose.models.Token.collection.insertOne({
    userId: new mongoose.Types.ObjectId(ADA),
    type: 'mcp_oauth',
    identifier: `mcp:${serverName}`,
    token: 'opaque',
  });

describe('revoking a person’s connector sign-ins', () => {
  it('asks the provider strictly and keeps a refusal, written down before the local token goes, for a run taken up again', async () => {
    await signedIn('crm');
    const kept = [];
    const keep = async (servers) => kept.push(servers);
    mockUninstall.mockImplementation(async () => {
      expect(kept).toEqual([['crm']]);
      /** The local token is gone whether or not the provider took it. */
      await mongoose.models.Token.deleteMany({});
      throw new Error('503');
    });

    expect(await revokeConnectorTokens(ADA, { keep })).toEqual({ failed: 1, shared: 0 });
    expect(mockUninstall.mock.calls[0][4]).toEqual({ strictRevocation: true });
    expect(await revokeConnectorTokens(ADA, { unrevoked: kept.at(-1), keep })).toEqual({
      failed: 1,
      shared: 0,
    });
  });

  it('keeps nothing of a connector its provider confirmed', async () => {
    await signedIn('crm');
    const kept = [];
    mockUninstall.mockResolvedValue();
    expect(await revokeConnectorTokens(ADA, { keep: async (s) => kept.push(s) })).toEqual({
      failed: 0,
      shared: 0,
    });
    expect(kept.at(-1)).toEqual([]);
  });
});
