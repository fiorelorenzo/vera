/**
 * A temporary chat writes nothing to memory, from the head's tool call to the memory gate (docs/develop/head/mcp-calls.md, "A temporary chat writes nothing to
 * memory"). The tools are the real `createMCPTool` instances called through the real `MCPManager.callTool` and real `MCPConnection`s; the gate is the product's own
 * (`src/services/memory-gate/gate.mjs`, in a process of its own); Hindsight is a stub that records what reaches it. `temporary` is what `handleTools` gives the tools
 * of a turn (`isTemporaryChat(req)`, held there by `handleTools.test.js`).
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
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

const D = Constants.mcp_delimiter;
const HEAD_KEY = 'h'.repeat(40);
const GATE = pathToFileURL(
  path.resolve(__dirname, '../../../../../src/services/memory-gate/gate.mjs'),
).href;

/** Hindsight's MCP endpoint of every bank, and the little of its REST API the gate reads before a write. */
const startHindsight = async () => {
  const state = { calls: [] };
  const sessions = new Map();
  const server = http.createServer(async (req, res) => {
    const bank = /^\/mcp\/([^/]+)\//.exec(req.url)?.[1];
    if (!bank) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify(
          req.url.endsWith('/config')
            ? { config: { memory_defense: { enabled: true } } }
            : { banks: [] },
        ),
      );
    }
    let transport = sessions.get(req.headers['mcp-session-id']);
    const created = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'stub-hindsight', version: '0.0.1' });
      for (const name of ['retain', 'recall']) {
        mcp.registerTool(
          name,
          {
            description: name,
            inputSchema: { content: z.string().optional(), query: z.string().optional() },
          },
          async (args) => {
            state.calls.push({ bank, name, content: args.content });
            return { content: [{ type: 'text', text: `${name} done` }] };
          },
        );
      }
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

const startGate = (hindsightUrl) =>
  new Promise((resolve, reject) => {
    const script = `
      const { startGate } = await import(${JSON.stringify(GATE)});
      const gate = await startGate({ port: 0, hindsightUrl: ${JSON.stringify(hindsightUrl)}, hindsightKey: 'real-key', headKey: '${HEAD_KEY}',
        voices: (agent) => (agent === 'agent_acme' ? ['client:acme'] : []) });
      console.log(gate.port);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the gate ended with ${code}`)));
    child.stdout.once('data', (line) =>
      resolve({ url: `http://127.0.0.1:${Number(line)}`, stop: () => child.kill() }),
    );
  });

describe('a temporary chat and the memory, from the head to the gate', () => {
  const user = { id: 'wire-user', email: 'wire@example.com', role: 'USER' };
  const banks = { memory: 'sam', 'team-memory': 'team-acme' };
  const connections = {};
  const configs = {};
  let hindsight;
  let gate;
  let dir;

  beforeAll(async () => {
    hindsight = await startHindsight();
    gate = await startGate(hindsight.url);
    for (const [server, bank] of Object.entries(banks)) {
      configs[server] = {
        type: 'streamable-http',
        url: `${gate.url}/mcp/${bank}/`,
        headers: { Authorization: `Bearer ${HEAD_KEY}` },
        requiresOAuth: false,
      };
    }
  });
  afterAll(async () => {
    gate?.stop();
    await hindsight?.close();
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-temporary-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    hindsight.state.calls.length = 0;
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
  const call = async (req, server, name, args, agentId = 'agent_chat') => {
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
    const output = await tool.invoke(args, {
      configurable: {
        user,
        requestBody: { conversationId: 'conv-1', isTemporary: false, temporary: false },
      },
      metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
      toolCall: { id: `toolu_${randomUUID()}` },
    });
    return JSON.stringify(output);
  };

  const REFUSED = /This is a temporary chat, so nothing from it is kept/;
  const temporaryChats = [
    ['its first message', { body: { isTemporary: true }, resolvedConversation: null }],
    [
      'a second message that says it is not temporary',
      { body: { isTemporary: false }, resolvedConversation: { isTemporary: true } },
    ],
    ['a resumed approval', { body: { isTemporary: true } }],
  ];

  it.each(temporaryChats)(
    'refuses every write on %s, of the person, the group and a delegated voice, and still reads',
    async (_name, req) => {
      for (const [server, agent] of [
        ['memory', 'agent_chat'],
        ['memory', 'agent_acme'],
        ['team-memory', 'agent_chat'],
      ]) {
        expect(await call(req, server, 'retain', { content: 'secret' }, agent)).toMatch(REFUSED);
      }
      expect(hindsight.state.calls).toEqual([]);

      expect(await call(req, 'memory', 'recall', { query: 'posting day' })).toContain(
        'recall done',
      );
      expect(hindsight.state.calls).toEqual([{ bank: 'sam', name: 'recall' }]);
    },
  );

  it('writes an ordinary chat as before', async () => {
    const req = { body: { isTemporary: true }, resolvedConversation: { isTemporary: false } };
    expect(await call(req, 'memory', 'retain', { content: 'mine' })).toContain('retain done');
    expect(await call(req, 'team-memory', 'retain', { content: 'ours' })).toContain('retain done');
    expect(hindsight.state.calls).toEqual([
      { bank: 'sam', name: 'retain', content: 'mine' },
      { bank: 'team-acme', name: 'retain', content: 'ours' },
    ]);
  });
});
