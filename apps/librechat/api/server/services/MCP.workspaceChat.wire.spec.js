/**
 * Files between the chat and the workspace, on a real MCP wire (docs/develop/head/tool-files.md, "Files between the chat and the workspace"). A stub Streamable HTTP
 * server stands in for the workspace service's MCP endpoint and counts the calls it gets (the head carries both tools out itself, so it must get none); a
 * second stub stands in for its `/v1/put` and `/v1/file` routes. The tools are the real `createMCPTool` instances called through the real
 * `MCPManager.callTool` and a real `MCPConnection`. The scenario is the card's: the person uploads a CSV, the voice saves it into its folder, changes it, and
 * hands it back as a download.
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
const mockSaved = [];
const mockCreateFile = jest.fn(async (data) => ({ ...data }));
/** The database's files are what `createFile` wrote, found the way `getFiles` filters. */
const mockGetFiles = jest.fn(async (filter) =>
  mockCreateFile.mock.calls
    .map(([data]) => data)
    .filter((data) => data.file_id === filter.file_id && data.user === filter.user),
);

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  getTenantId: jest.fn(),
  decryptV2: jest.fn(async (value) => value),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isMCPDomainAllowed: jest.fn(async () => true),
  /** The real counter loads its encoder through a dynamic import jest cannot run; a head runs it as is. */
  countTokens: jest.fn(async (text) => Math.ceil(text.length / 4)),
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
  get createFile() {
    return mockCreateFile;
  },
  get getFiles() {
    return mockGetFiles;
  },
  /** No message of the conversation lists the person's other files. */
  getMessages: jest.fn(async () => []),
}));
jest.mock('./Tools/mcp', () => ({ reinitMCPServer: jest.fn() }));
jest.mock('./GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('./OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('./OboPolicyService', () => ({ createOboTrustChecker: jest.fn(() => jest.fn()) }));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    saveBuffer: async ({ userId, fileName, buffer }) => {
      mockSaved.push({ userId, fileName, buffer });
      return `/uploads/${userId}/${fileName}`;
    },
    getDownloadStream: async (_req, filepath) => {
      const { Readable } = require('stream');
      const saved = mockSaved.find(
        ({ userId, fileName }) => `/uploads/${userId}/${fileName}` === filepath,
      );
      return Readable.from([saved.buffer]);
    },
    deleteFile: jest.fn(),
  })),
}));
jest.mock('~/server/services/Files/retention', () => ({
  getRetentionExpiry: jest.fn(async () => ({})),
}));
jest.mock('~/server/utils', () => ({
  ...jest.requireActual('~/server/utils'),
  determineFileType: jest.fn(async (buffer) =>
    buffer.subarray(0, 4).toString('hex') === '89504e47' ? { mime: 'image/png' } : undefined,
  ),
}));

const { MCPManager, MCPConnection, MCPServersRegistry } = require('@librechat/api');
const { Constants, Permissions, PermissionTypes } = require('librechat-data-provider');
const { createMCPTool } = require('./MCP');
const { FILE_LINKS_ARTIFACT } = require('./mcpFileLinks');
const { IDENTITY_ENV } = require('../../test/identity');

const D = Constants.mcp_delimiter;
const SERVER = 'workspace';
const SAVE = 'workspace_save_attachment';
const SEND = 'workspace_send_to_chat';
const BEARER = 'workspace-bearer';
const CSV = Buffer.from('item;qty\r\nCaffè;2\r\nTè;1\r\n', 'utf8');
const claimsOf = (header) =>
  JSON.parse(Buffer.from(String(header).split('.')[1], 'base64url').toString('utf8'));

/** The workspace's MCP endpoint: both tools exist so the model sees them, and neither may be called here. */
const startMcpStub = async () => {
  const state = { calls: [] };
  const sessions = new Map();
  const server = http.createServer(async (req, res) => {
    let transport = req.headers['mcp-session-id']
      ? sessions.get(req.headers['mcp-session-id'])
      : null;
    const created = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'stub-workspace', version: '0.0.1' });
      for (const name of [SAVE, SEND]) {
        mcp.registerTool(
          name,
          {
            description: name,
            inputSchema: { file_id: z.string().optional(), path: z.string().optional() },
          },
          async (args) => {
            state.calls.push({ name, args });
            return { content: [{ type: 'text', text: 'carried out by the head' }], isError: true };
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
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}/`,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

/** The workspace service's file routes: a voice's folder as a map, and who asked. */
const startFilesStub = async () => {
  const state = { requests: [], folder: new Map() };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const entry = {
      method: req.method,
      route: url.pathname,
      path: url.searchParams.get('path'),
      identity: req.headers['x-vera-identity'],
    };
    state.requests.push(entry);
    if (url.pathname === '/v1/put') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        state.folder.set(entry.path, { type: 'text/csv', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ ok: true, path: entry.path, size: body.length, type: 'text/csv' }),
        );
      });
      return;
    }
    const file = state.folder.get(entry.path);
    if (!file) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    res.writeHead(200, { 'content-type': file.type, 'content-length': String(file.body.length) });
    return res.end(file.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

describe('files between the chat and the workspace, on a real MCP wire', () => {
  const user = { id: 'wire-user', email: 'wire@example.com', role: 'USER', tenantId: 'tenant-a' };
  const saved = {};
  let mcp;
  let files;
  let connection;
  let dir;
  let tools;

  beforeAll(async () => {
    mcp = await startMcpStub();
    files = await startFilesStub();
  });
  afterAll(async () => {
    await mcp.close();
    await files.close();
  });

  beforeEach(() => {
    for (const name of [
      'TENANT_WORKSPACE_URL',
      'WORKSPACE_API_KEY',
      'VERA_IDENTITY_SIGNING_KEY_FILE',
      'VERA_TENANT_ID',
      'TENANT_VOICE_AGENTS',
    ]) {
      saved[name] = process.env[name];
    }
    process.env.TENANT_WORKSPACE_URL = files.url;
    process.env.WORKSPACE_API_KEY = BEARER;
    Object.assign(process.env, IDENTITY_ENV);
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_elia: 'elia' });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-workspacechat-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    mcp.state.calls.length = 0;
    files.state.requests.length = 0;
    files.state.folder.clear();
    mockSaved.length = 0;
    mockCreateFile.mockClear();
    mockGetAppConfig.mockResolvedValue({});
    require('~/models').getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } },
    });
    require('~/config').getFlowStateManager.mockReturnValue({
      createFlowWithHandler: jest.fn(),
      failFlow: jest.fn(),
    });
  });

  afterEach(async () => {
    await connection?.disconnect();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    delete process.env.MCP_WRITE_RECEIPTS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const buildTools = async (config) => {
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      getServerConfig: async () => config,
      isHiddenFromPrincipal: async () => false,
      isAppServerConfig: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    });
    MCPConnection.clearCooldown(SERVER);
    connection = new MCPConnection({ serverName: SERVER, serverConfig: config });
    await connection.connect();
    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    require('~/config').getMCPManager.mockReturnValue(manager);
    const built = {};
    for (const name of [SAVE, SEND]) {
      const key = `${name}${D}${SERVER}`;
      built[name] = await createMCPTool({
        res: { write: jest.fn(), flush: jest.fn() },
        user,
        agentId: 'agent_elia',
        toolKey: key,
        provider: 'anthropic',
        userMCPAuthMap: {},
        config,
        availableTools: {
          [key]: { function: { name: key, description: name, parameters: { type: 'object' } } },
        },
      });
    }
    return built;
  };

  const call = (tool, args, requestBody = { conversationId: 'conv-1' }) =>
    tool.invoke(args, {
      configurable: { user, requestBody },
      metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
      toolCall: { id: `toolu_${Math.random()}` },
    });

  /** The person's upload, as the upload route leaves it: stored bytes and a record of the conversation. */
  const uploaded = (file_id, owner = 'wire-user', conversationId = 'conv-1') => {
    const fileName = `${file_id}__sales.csv`;
    mockSaved.push({ userId: owner, fileName, buffer: CSV });
    return mockCreateFile({
      file_id,
      user: owner,
      tenantId: 'tenant-a',
      conversationId,
      filename: 'sales.csv',
      type: 'text/csv',
      source: 'local',
      filepath: `/uploads/${owner}/${fileName}`,
      bytes: CSV.length,
    });
  };

  const declared = () => ({
    type: 'streamable-http',
    url: mcp.url,
    timeout: 5000,
    workspaceChatFiles: true,
  });

  it('saves the upload into the voice’s folder byte for byte, the voice edits it, and hands it back as a download of the person’s', async () => {
    await uploaded('f-up');
    tools = await buildTools(declared());

    const savedMessage = await call(tools[SAVE], { file_id: 'f-up', path: 'data/sales.csv' });
    expect(savedMessage.content).toContain('data/sales.csv');
    expect(files.state.folder.get('data/sales.csv').body.equals(CSV)).toBe(true);
    const put = files.state.requests.find((r) => r.route === '/v1/put');
    expect(claimsOf(put.identity)).toMatchObject({
      uid: 'wire-user',
      aud: 'workspace',
      voice: 'elia',
    });

    /** What `workspace_edit` or a run does to the file in the folder. */
    const edited = Buffer.from(CSV.toString('utf8').replace('Tè;1', 'Tè;3'), 'utf8');
    files.state.folder.set('data/sales.csv', { type: 'text/csv', body: edited });

    const sent = await call(tools[SEND], { path: 'data/sales.csv' });
    const [stored] = sent.artifact[FILE_LINKS_ARTIFACT];
    expect(stored).toMatchObject({
      user: 'wire-user',
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      filename: 'sales.csv',
      type: 'text/csv',
      bytes: edited.length,
    });
    const keptBytes = mockSaved.find(
      (s) => `/uploads/${s.userId}/${s.fileName}` === stored.filepath,
    );
    expect(keptBytes.userId).toBe('wire-user');
    expect(keptBytes.buffer.equals(edited)).toBe(true);
    expect(sent.content).toContain(`file_id "${stored.file_id}"`);
    expect(sent.content).not.toContain('Caffè');
    /** The workspace's MCP endpoint never saw either call. */
    expect(mcp.state.calls).toEqual([]);
  });

  it('refuses the file of another person and the person’s own file of another conversation, writing nothing', async () => {
    await uploaded('f-theirs', 'someone-else');
    await uploaded('f-old', 'wire-user', 'conv-9');
    tools = await buildTools(declared());

    await expect(call(tools[SAVE], { file_id: 'f-theirs' })).rejects.toThrow(
      /no file of this conversation has the id "f-theirs"/,
    );
    await expect(call(tools[SAVE], { file_id: 'f-old' })).rejects.toThrow(
      /no file of this conversation has the id "f-old"/,
    );
    expect(files.state.requests).toEqual([]);
    expect(mcp.state.calls).toEqual([]);
  });

  it('a server that does not declare workspaceChatFiles gets the call as any other tool call', async () => {
    tools = await buildTools({ type: 'streamable-http', url: mcp.url, timeout: 5000 });
    await call(tools[SAVE], { file_id: 'f-up', path: 'a.csv' }).catch(() => {});
    expect(mcp.state.calls).toHaveLength(1);
    expect(files.state.requests).toEqual([]);
  });
});
