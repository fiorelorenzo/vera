/**
 * A temporary chat marks every tool call it makes (docs/develop/head/mcp-calls.md, "A temporary chat writes nothing to memory"). The tools are the real `createMCPTool`
 * instances called through the real `MCPManager.callTool` and real `MCPConnection`s, against a stub that records each call as it arrives. What the memory gate does
 * with that call is the host's `src/services/memory-gate/temporary-chat.test.mjs`; both read `src/shared/temporary-call.fixture.json`, so the head sends what the gate
 * refuses. `temporary` is what `handleTools` gives the tools of a turn (`isTemporaryChat(req)`, held there by `handleTools.test.js`).
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { randomUUID } = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const mockGetAppConfig = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  getTenantId: jest.fn(),
  decryptV2: jest.fn(async (value) => value),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isMCPDomainAllowed: jest.fn(async () => true),
}));

jest.mock('./Config', () => ({
  loadCustomConfig: jest.fn(),
  get getAppConfig() {
    return mockGetAppConfig;
  },
}));

jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
  getOAuthReconnectionManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));

jest.mock('~/cache', () => ({ getLogStores: jest.fn(() => ({})) }));
jest.mock('~/models', () => ({
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
  getRoleByName: jest.fn(),
}));
jest.mock('./Tools/mcp', () => ({ reinitMCPServer: jest.fn() }));
jest.mock('./GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('./OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('./OboPolicyService', () => ({ createOboTrustChecker: jest.fn(() => jest.fn()) }));

const {
  MCPManager,
  MCPConnection,
  MCPServersRegistry,
  isTemporaryChat,
} = require('@librechat/api');
const { Constants, Permissions, PermissionTypes } = require('librechat-data-provider');
const { createMCPTool } = require('./MCP');
const marked = require('../../../../../src/shared/temporary-call.fixture.json');

const D = Constants.mcp_delimiter;
/** The MCP endpoint of every bank: `retain` answers, and each call is kept with the `_meta` it came with. */
const startStub = async () => {
  const state = { calls: [] };
  const sessions = new Map();
  const server = http.createServer(async (req, res) => {
    const bank = /^\/mcp\/([^/]+)\//.exec(req.url)?.[1];
    let transport = sessions.get(req.headers['mcp-session-id']);
    const created = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'stub-memory', version: '0.0.1' });
      mcp.registerTool(
        marked.name,
        { description: marked.name, inputSchema: { content: z.string() } },
        async (args, { _meta }) => {
          state.calls.push({ bank, name: marked.name, arguments: args, _meta });
          return { content: [{ type: 'text', text: 'retain done' }] };
        },
      );
      await mcp.connect(transport);
    }
    await transport.handleRequest(req, res);
    if (created && transport.sessionId) {
      sessions.set(transport.sessionId, transport);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
};

describe('the mark of a temporary chat, on a real MCP wire', () => {
  const user = { id: 'wire-user', email: 'wire@example.com', role: 'USER' };
  const banks = { memory: 'sam', 'team-memory': 'team-acme' };
  const connections = {};
  const configs = {};
  let stub;
  let dir;

  beforeAll(async () => {
    stub = await startStub();
    for (const [server, bank] of Object.entries(banks)) {
      configs[server] = {
        type: 'streamable-http',
        url: `${stub.url}/mcp/${bank}/`,
        requiresOAuth: false,
      };
    }
  });
  afterAll(async () => {
    await stub?.close();
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-temporary-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    stub.state.calls.length = 0;
    mockGetAppConfig.mockResolvedValue({});
    require('~/models').getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } },
    });
    require('~/config').getFlowStateManager.mockReturnValue({
      createFlowWithHandler: jest.fn(),
      failFlow: jest.fn(),
    });
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      getServerConfig: async (name) => configs[name],
      isHiddenFromPrincipal: async () => false,
      isAppServerConfig: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    });
    for (const server of Object.keys(banks)) {
      MCPConnection.clearCooldown(server);
      connections[server] = new MCPConnection({
        serverName: server,
        serverConfig: configs[server],
      });
      await connections[server].connect();
    }
    const manager = new MCPManager();
    jest
      .spyOn(manager, 'getConnection')
      .mockImplementation(async ({ serverName }) => connections[serverName]);
    require('~/config').getMCPManager.mockReturnValue(manager);
  });

  afterEach(async () => {
    for (const connection of Object.values(connections)) {
      await connection.disconnect();
    }
    delete process.env.MCP_WRITE_RECEIPTS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  /** One call of a turn of `req`, by `agentId`, with a request body that claims the chat is an ordinary one. */
  const call = async (req, server, agentId = 'agent_chat') => {
    const { name } = marked;
    const key = `${name}${D}${server}`;
    const tool = await createMCPTool({
      res: { write: jest.fn(), flush: jest.fn() },
      user,
      agentId,
      temporary: isTemporaryChat(req),
      toolKey: key,
      provider: 'anthropic',
      userMCPAuthMap: {},
      config: configs[server],
      availableTools: {
        [key]: { function: { name: key, description: name, parameters: { type: 'object' } } },
      },
    });
    const output = await tool.invoke(marked.arguments, {
      configurable: {
        user,
        requestBody: {
          conversationId: marked._meta['librechat/conversationId'],
          isTemporary: false,
          temporary: false,
        },
      },
      metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
      toolCall: { id: `toolu_${randomUUID()}` },
    });
    return JSON.stringify(output);
  };

  const temporaryChats = [
    ['its first message', { body: { isTemporary: true }, resolvedConversation: null }],
    [
      'a second message that says it is not temporary',
      { body: { isTemporary: false }, resolvedConversation: { isTemporary: true } },
    ],
    ['a resumed approval', { body: { isTemporary: true } }],
  ];

  it.each(temporaryChats)(
    'marks every call of %s, of the person, the group and a delegated voice',
    async (_name, req) => {
      await call(req, 'memory');
      await call(req, 'memory', 'agent_acme');
      await call(req, 'team-memory');
      expect(stub.state.calls).toEqual([
        { bank: 'sam', ...marked },
        { bank: 'sam', ...marked, _meta: { ...marked._meta, 'vera/agentId': 'agent_acme' } },
        { bank: 'team-acme', ...marked },
      ]);
    },
  );

  it('marks no call of an ordinary chat', async () => {
    const req = { body: { isTemporary: true }, resolvedConversation: { isTemporary: false } };
    expect(await call(req, 'memory')).toContain('retain done');
    expect(stub.state.calls[0]._meta).toEqual({
      'librechat/conversationId': 'conv-1',
      'vera/agentId': 'agent_chat',
    });
  });
});
