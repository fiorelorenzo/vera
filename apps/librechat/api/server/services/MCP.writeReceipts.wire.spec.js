/**
 * The receipt on a real MCP wire. A stub Streamable HTTP server (the SDK's own `McpServer`, on a
 * loopback ephemeral port) stands in for gws and counts how many times `send_gmail_message`
 * really ran; the tool is the real `createMCPTool` instance, called through the real
 * `MCPManager.callTool` and a real `MCPConnection`. Nothing here is mocked between the tool call
 * and the socket, so a tool-reported `isError` and a request timeout are the SDK's real ones.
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

const { MCPManager, MCPConnection, MCPServersRegistry } = require('@librechat/api');
const { Constants, Permissions, PermissionTypes } = require('librechat-data-provider');
const { createMCPTool } = require('./MCP');

const D = Constants.mcp_delimiter;
const SERVER = 'gws-personal';
const TOOL = 'send_gmail_message';

/** A gws stand-in. `executions` is the number of times a send really ran, whatever the client saw. */
const startStubServer = async () => {
  const state = { executions: 0 };
  const sessions = new Map();
  const httpServer = http.createServer(async (req, res) => {
    let transport = req.headers['mcp-session-id']
      ? sessions.get(req.headers['mcp-session-id'])
      : null;
    const created = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'stub-gws', version: '0.0.1' });
      mcp.registerTool(
        TOOL,
        { description: 'send a mail', inputSchema: { to: z.string(), body: z.string() } },
        async ({ body }) => {
          state.executions += 1;
          if (body.startsWith('lost-response')) {
            /** The send happened; the answer comes after the client has given up. */
            await new Promise((resolve) => setTimeout(resolve, 1500).unref());
          }
          if (body.startsWith('quota') && state.executions === 1) {
            return { isError: true, content: [{ type: 'text', text: 'Gmail quota exceeded' }] };
          }
          return {
            content: [{ type: 'text', text: `Email sent! Message ID: m${state.executions}` }],
          };
        },
      );
      await mcp.connect(transport);
    }
    await transport.handleRequest(req, res);
    if (created && transport.sessionId) {
      sessions.set(transport.sessionId, transport);
    }
  });
  const sockets = new Set();
  httpServer.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${httpServer.address().port}/`,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
};

describe('a gated send on a real MCP wire (patch 31)', () => {
  const user = { id: 'wire-user', role: 'USER' };
  let stub;
  let connection;
  let dir;
  let tool;

  beforeAll(async () => {
    stub = await startStubServer();
  });
  afterAll(async () => {
    await stub.close();
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-receipts-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    stub.state.executions = 0;
    mockGetAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          toolApproval: { enabled: true, mode: 'bypass', ask: [`${TOOL}${D}${SERVER}`] },
        },
      },
    });
    require('~/models').getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } },
    });
    require('~/config').getFlowStateManager.mockReturnValue({
      createFlowWithHandler: jest.fn(),
      failFlow: jest.fn(),
    });
    const serverConfig = { type: 'streamable-http', url: stub.url, timeout: 400 };
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      getServerConfig: async () => serverConfig,
      isHiddenFromPrincipal: async () => false,
      isAppServerConfig: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    });
    connection = new MCPConnection({ serverName: SERVER, serverConfig });
    await connection.connect();
    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    require('~/config').getMCPManager.mockReturnValue(manager);

    const key = `${TOOL}${D}${SERVER}`;
    tool = await createMCPTool({
      res: { write: jest.fn(), flush: jest.fn() },
      user,
      toolKey: key,
      provider: 'anthropic',
      userMCPAuthMap: {},
      config: serverConfig,
      availableTools: {
        [key]: { function: { name: key, description: 'send', parameters: { type: 'object' } } },
      },
    });
  });

  afterEach(async () => {
    await connection.disconnect();
    delete process.env.MCP_WRITE_RECEIPTS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const send = async (body, toolCallId) =>
    (
      await tool.invoke(
        { to: 'someone@example.com', body },
        {
          configurable: { user, requestBody: { conversationId: 'conv-1' } },
          metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
          toolCall: { id: toolCallId },
        },
      )
    ).content;

  it('a retried approved send does not send a second time', async () => {
    const first = await send('hello', 'toolu_1');
    const retry = await send('hello', 'toolu_2');

    expect(first).toBe('Email sent! Message ID: m1');
    expect(retry).toContain('[replay, not executed]');
    expect(retry).toContain('Message ID: m1');
    expect(stub.state.executions).toBe(1);
  });

  it('a different message is a different send', async () => {
    await send('hello', 'toolu_1');
    await send('hello again', 'toolu_2');

    expect(stub.state.executions).toBe(2);
  });

  it('a send the server reported as failed is allowed to run again', async () => {
    const failed = await send('quota', 'toolu_1');
    const retry = await send('quota', 'toolu_2');

    expect(failed).toBe('Gmail quota exceeded');
    expect(retry).toBe('Email sent! Message ID: m2');
    expect(stub.state.executions).toBe(2);
  });

  it('a send whose response was lost is not repeated, and the model is told it may have gone through', async () => {
    await expect(send('lost-response', 'toolu_1')).rejects.toThrow(/timed out|timeout/i);
    /** The server did run it, after the client gave up. */
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stub.state.executions).toBe(1);

    await expect(send('lost-response', 'toolu_2')).rejects.toThrow(
      /may or may not have gone through/,
    );
    expect(stub.state.executions).toBe(1);
  });
});
