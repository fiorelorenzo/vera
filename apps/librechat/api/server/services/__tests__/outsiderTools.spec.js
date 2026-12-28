/**
 * What the agent of somebody who is only in a team is given and may run, on the real loading code (`loadAgentTools`,
 * `loadToolsForExecution`) and the real permission check: their role holds no permission, `MCP_SERVERS.USE` included, and
 * their own memory is the one server they reach all the same. Only the edges are stand-ins: the MCP registry, its tool
 * lists and the tool instances.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** What each server lists, as the head keys it. */
const mockTools = {};
const mockConfigs = { memory: { title: 'Memory' }, crm: { title: 'Sales CRM' } };
const mockRan = [];

jest.mock('~/models', () => {
  const db = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(db);
  return createMethods(db);
});
jest.mock('~/server/services/MCP', () => {
  const names = () => Object.keys(mockConfigs);
  return {
    createMCPPermissionContext:
      jest.requireActual('~/server/services/MCP').createMCPPermissionContext,
    resolveMcpServerContext: async () => ({
      configServers: mockConfigs,
      serverNames: names(),
      rawServerNames: names(),
    }),
    resolveCollisionAuditNames: async () => ({ names: names(), complete: true }),
  };
});
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: () => undefined,
}));
jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({}));
jest.mock('~/server/services/Schedules/consent', () => ({}));
jest.mock('~/server/controllers/ModelController', () => ({}));
jest.mock('~/server/services/GraphTokenService', () => ({}));
jest.mock('~/server/services/OboTokenService', () => ({}));
jest.mock('~/server/services/OboPolicyService', () => ({}));
jest.mock('~/config', () => ({
  getFlowStateManager: () => ({ getFlowState: async () => null }),
  getMCPServersRegistry: () => ({ getServerConfig: async (name) => mockConfigs[name] }),
}));
jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: async () => ({ agents: { capabilities: ['tools', 'ask_user_question'] } }),
  getAppConfig: jest.fn(),
  getCachedTools: async () => null,
  getMCPServerTools: async (_user, server) => mockTools[server] ?? null,
  getLastMCPServerTools: async () => null,
  lastToolLists: { remove: async () => {}, saveHold: async () => {} },
  getMCPToolsCacheGeneration: async () => 0,
  whileMCPToolsCacheGeneration: async (_scope, work) => work(),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: async () => null }));
jest.mock('~/app/clients/tools/util', () => ({
  loadTools: async ({ tools }) => {
    mockRan.push(...tools);
    return { loadedTools: tools.map((name) => ({ name, mcp: true })) };
  },
}));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: async () => ({}) }));
jest.mock('~/server/services/Tools/search', () => ({ createOnSearchResults: jest.fn() }));
jest.mock('~/server/services/Files/process', () => ({}));
jest.mock('~/app/clients/tools/util/fileSearch', () => ({ primeFiles: jest.fn() }));
jest.mock('~/server/services/Files/Code/process', () => ({ primeFiles: jest.fn() }));
jest.mock('~/server/services/Threads', () => ({ recordUsage: jest.fn() }));
jest.mock('~/server/services/ActionService', () => ({}));
jest.mock('~/cache', () => ({ getLogStores: () => ({ get: async () => undefined }) }));

const { outsiderAgent } = require('../ownAgents');
const { createMCPPermissionContext } = require('../MCP');
const { loadAgentTools, loadToolsForExecution } = require('../ToolService');
const db = require('~/models');

const catalog = (server, tools) =>
  Object.fromEntries(
    tools.map((tool) => [
      `${tool}_mcp_${server}`,
      {
        type: 'function',
        serverToolName: tool,
        function: {
          name: `${tool}_mcp_${server}`,
          description: tool,
          parameters: { type: 'object', properties: {} },
        },
      },
    ]),
  );

const sam = {
  id: String(new mongoose.Types.ObjectId()),
  email: 'sam@outside.test',
  role: 'PERSON',
};
const turn = () => ({
  user: { ...sam },
  headers: {},
  body: {},
  config: { mcpConfig: {}, endpoints: { agents: {} } },
});

let mongo;
const env = { ...process.env };

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await db.seedDefaultRoles();
}, 60000);

afterAll(async () => {
  process.env = env;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  process.env.TENANT_OUTSIDER_BASE = JSON.stringify('PRODUCT BASE');
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [],
    serviceServers: { memory: {} },
    memoryServer: { name: 'memory', identity: 'acme' },
  });
  Object.assign(mockTools, {
    memory: catalog('memory', ['recall', 'retain', 'invalidate_memory']),
    crm: catalog('crm', ['get_record']),
  });
  mockRan.length = 0;
});

/** Their agent, with a tool of another server slipped into it. */
const agentOf = (req) => {
  const agent = outsiderAgent(req, { provider: 'openAI', model: 'gpt-5.6' });
  return { ...agent, tools: [...agent.tools, 'get_record_mcp_crm'] };
};

it('gives their agent the tools of their memory, and none of another server', async () => {
  const req = turn();
  const { toolDefinitions } = await loadAgentTools({
    req,
    res: { writableEnded: false },
    agent: agentOf(req),
    definitionsOnly: true,
  });
  const names = toolDefinitions.map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining([
      'recall_mcp_memory',
      'retain_mcp_memory',
      'invalidate_memory_mcp_memory',
    ]),
  );
  expect(names).not.toContain('get_record_mcp_crm');
});

it('runs a call to their memory and answers no other', async () => {
  const req = turn();
  await loadToolsForExecution({
    req,
    res: { writableEnded: false },
    agent: agentOf(req),
    toolNames: ['retain_mcp_memory', 'get_record_mcp_crm'],
    toolRegistry: new Map(),
  });
  expect(mockRan).toEqual(['retain_mcp_memory']);
});

it('is permitted a call by the server it is for', async () => {
  const { canUseServers } = createMCPPermissionContext(turn());
  expect(await canUseServers(sam, 'memory')).toBe(true);
  expect(await canUseServers(sam, 'crm')).toBe(false);
  expect(await canUseServers({ ...sam, role: 'GUEST' }, 'memory')).toBe(false);
});
