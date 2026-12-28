/**
 * A file of the calling voice's workspace folder handed to another server's tool, on a real MCP wire. A stub Streamable HTTP server stands in for
 * workspace-mcp (`create_drive_file` as 1.28 advertises it: `base64_content`, `content_mime_type`, `base64_sha256`) and keeps what it receives; a
 * second stub stands in for the workspace service's `/v1/file` and keeps who asked. The tool is the real `createMCPTool` instance called through the
 * real `MCPManager.callTool` and a real `MCPConnection`.
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  getTenantId: jest.fn(),
  decryptV2: jest.fn(async (value) => value),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isMCPDomainAllowed: jest.fn(async () => true),
  countTokens: jest.fn(async (text) => Math.ceil(text.length / 4)),
}));

const mockGetAppConfig = jest.fn(async () => ({}));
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
const { rememberApprovedFiles } = require('./approvalLedger');
const { IDENTITY_ENV } = require('../../test/identity');

const D = Constants.mcp_delimiter;
const SERVER = 'gws-personal';
const DRIVE = 'create_drive_file';
const BEARER = 'workspace-bearer';
const MIB = 1024 * 1024;
/** A 300 KB document with every byte value in it, so a text round trip or a truncation shows. */
const PDF = Buffer.concat([
  Buffer.from('%PDF-1.7\n'),
  crypto.randomBytes(300 * 1024),
  Buffer.from('\n%%EOF\n'),
]);
const md5 = (buffer) => crypto.createHash('md5').update(buffer).digest('hex');
const claimsOf = (header) =>
  JSON.parse(Buffer.from(String(header).split('.')[1], 'base64url').toString('utf8'));

const FILE_REF = {
  tool: DRIVE,
  argument: 'base64_content',
  shape: 'base64',
  sha256: 'base64_sha256',
  mimeType: 'content_mime_type',
};

/** What workspace-mcp's `create_drive_file` keeps: the arguments it was called with. */
const startDriveStub = async () => {
  const state = { calls: [] };
  const sessions = new Map();
  const server = http.createServer(async (req, res) => {
    let transport = req.headers['mcp-session-id']
      ? sessions.get(req.headers['mcp-session-id'])
      : null;
    const created = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
      });
      const mcp = new McpServer({ name: 'stub-gws', version: '0.0.1' });
      mcp.registerTool(
        DRIVE,
        {
          description: 'create a file in Drive',
          inputSchema: {
            file_name: z.string(),
            base64_content: z.string().optional(),
            content_mime_type: z.string().optional(),
            base64_sha256: z.string().optional(),
          },
        },
        async (args) => {
          state.calls.push(args);
          return { content: [{ type: 'text', text: 'Created file 1abc' }] };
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

/** The workspace service's `/v1/file` as far as the head can tell: a status, the bytes and who asked. */
const startWorkspaceStub = async () => {
  const state = { requests: [], files: new Map(), failWith: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    state.requests.push({
      route: url.pathname,
      path: url.searchParams.get('path'),
      authorization: req.headers.authorization,
      identity: req.headers['x-vera-identity'],
    });
    if (state.failWith) {
      res.writeHead(state.failWith.status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: state.failWith.error }));
    }
    const file = state.files.get(url.searchParams.get('path'));
    if (!file) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    if (url.pathname === '/v1/file/stat') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          path: url.searchParams.get('path'),
          name: file.name,
          type: file.type,
          size: file.body.length,
          modifiedAt: '2026-12-15T10:00:00.000Z',
          sha256: crypto.createHash('sha256').update(file.body).digest('hex'),
        }),
      );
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

describe('a workspace file handed to another server tool, on a real MCP wire', () => {
  const user = { id: 'wire-user', email: 'wire@example.com', role: 'USER', tenantId: 'tenant-a' };
  let drive;
  let workspace;
  let connection;
  let dir;
  let tool;
  const saved = {};

  beforeAll(async () => {
    drive = await startDriveStub();
    workspace = await startWorkspaceStub();
  });
  afterAll(async () => {
    await drive.close();
    await workspace.close();
  });

  const buildTool = async (config, agentId = 'agent_elia') => {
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
    const key = `${DRIVE}${D}${SERVER}`;
    return createMCPTool({
      res: { write: jest.fn(), flush: jest.fn() },
      user,
      agentId,
      toolKey: key,
      provider: 'anthropic',
      userMCPAuthMap: {},
      config,
      availableTools: {
        [key]: { function: { name: key, description: DRIVE, parameters: { type: 'object' } } },
      },
    });
  };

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
    process.env.TENANT_WORKSPACE_URL = workspace.url;
    process.env.WORKSPACE_API_KEY = BEARER;
    Object.assign(process.env, IDENTITY_ENV);
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_elia: 'elia', agent_lucia: 'lucia' });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-workspacefiles-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    drive.state.calls.length = 0;
    workspace.state.requests.length = 0;
    workspace.state.files.clear();
    workspace.state.failWith = null;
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

  const call = (args) =>
    tool.invoke(args, {
      configurable: { user, requestBody: { conversationId: 'conv-1' } },
      metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
      toolCall: { id: 'toolu_1' },
    });

  const declared = () => ({
    type: 'streamable-http',
    url: drive.url,
    timeout: 5000,
    fileRefs: [FILE_REF],
  });

  it('puts the file in as base64 whose bytes equal the workspace file, with the checksum and the type, and leaves the model its path', async () => {
    workspace.state.files.set('invoices/2026-11/Fattura Wix.pdf', {
      name: 'Fattura Wix.pdf',
      type: 'application/pdf',
      body: PDF,
    });
    tool = await buildTool(declared());
    const written = {
      file_name: 'Fattura Wix.pdf',
      base64_content: { workspace_path: 'invoices/2026-11/Fattura Wix.pdf' },
    };
    const snapshot = JSON.parse(JSON.stringify(written));
    const message = await call(written);

    expect(message.content).toContain('Created file 1abc');
    expect(drive.state.calls).toHaveLength(1);
    const [received] = drive.state.calls;
    expect(md5(Buffer.from(received.base64_content, 'base64'))).toBe(md5(PDF));
    expect(received.base64_sha256).toBe(crypto.createHash('sha256').update(PDF).digest('hex'));
    expect(received.content_mime_type).toBe('application/pdf');
    expect(received.file_name).toBe('Fattura Wix.pdf');
    /** What the model wrote, which the stored message, the card and the receipt read, still carries the path and no bytes. */
    expect(written).toEqual(snapshot);
    expect(JSON.stringify(written)).not.toContain(PDF.subarray(20, 40).toString('base64'));
    expect(JSON.stringify(message.content)).not.toContain(received.base64_content.slice(0, 64));
  });

  it('reads the file as the person and the voice whose tool makes the call, with the workspace bearer, never from an argument', async () => {
    workspace.state.files.set('a.pdf', { name: 'a.pdf', type: 'application/pdf', body: PDF });
    tool = await buildTool(declared(), 'agent_lucia');
    await call({ file_name: 'a.pdf', base64_content: { workspace_path: 'a.pdf' } });

    /** The digest the receipt is keyed on, then the bytes. */
    expect(workspace.state.requests.map((r) => r.route)).toEqual(['/v1/file/stat', '/v1/file']);
    for (const seen of workspace.state.requests) {
      expect(seen).toMatchObject({ path: 'a.pdf', authorization: `Bearer ${BEARER}` });
      expect(claimsOf(seen.identity)).toMatchObject({
        uid: 'wire-user',
        email: 'wire@example.com',
        aud: 'workspace',
        voice: 'lucia',
      });
    }
  });

  it('keeps a media type or a plain string the model wrote, and fetches nothing for a call with no reference', async () => {
    workspace.state.files.set('a.bin', {
      name: 'a.bin',
      type: 'application/octet-stream',
      body: Buffer.from('xyz'),
    });
    tool = await buildTool(declared());
    await call({
      file_name: 'a.bin',
      content_mime_type: 'application/x-custom',
      base64_content: { workspace_path: 'a.bin' },
    });
    await call({ file_name: 'b.txt', base64_content: Buffer.from('hello').toString('base64') });

    expect(drive.state.calls[0].content_mime_type).toBe('application/x-custom');
    expect(drive.state.calls[1]).toEqual({
      file_name: 'b.txt',
      base64_content: Buffer.from('hello').toString('base64'),
    });
    expect(workspace.state.requests.filter((r) => r.route === '/v1/file')).toHaveLength(1);
  });

  it.each([
    [
      'a path the voice has no file at',
      { status: 404, error: 'not found' },
      /"..\/lucia\/x.pdf" is not in your workspace folder/,
    ],
    [
      'a path that leaves the folder',
      { status: 400, error: 'path must stay inside your folder' },
      /could not be read \(path must stay inside your folder\)/,
    ],
    [
      'a file over the cap',
      {
        status: 413,
        error:
          'that file is 30000000 bytes, over the 26214400 bytes a file can be handed to another tool',
      },
      /over the 26214400 bytes/,
    ],
    ['a refusal of the head', { status: 403, error: 'denied' }, /did not allow/],
  ])('refuses the call before it reaches the server for %s', async (_name, failure, message) => {
    workspace.state.failWith = failure;
    tool = await buildTool(declared());
    await expect(
      call({ file_name: 'x.pdf', base64_content: { workspace_path: '../lucia/x.pdf' } }),
    ).rejects.toThrow(message);
    expect(drive.state.calls).toEqual([]);
  });

  it('refuses a reference with anything beside the path, with an empty path, and from an agent that is no voice', async () => {
    tool = await buildTool(declared());
    await expect(
      call({ file_name: 'x', base64_content: { workspace_path: 'a.pdf', extra: 1 } }),
    ).rejects.toThrow(/takes only/);
    await expect(call({ file_name: 'x', base64_content: { workspace_path: ' ' } })).rejects.toThrow(
      /must be the path of a file/,
    );
    await connection.disconnect();
    tool = await buildTool(declared(), 'agent_not_a_voice');
    await expect(
      call({ file_name: 'x', base64_content: { workspace_path: 'a.pdf' } }),
    ).rejects.toThrow(/not made by an agent/);
    expect(workspace.state.requests).toEqual([]);
    expect(drive.state.calls).toEqual([]);
  });

  it('refuses when the installation has no workspace, and when the files of one call pass 25 MiB', async () => {
    tool = await buildTool(declared());
    delete process.env.TENANT_WORKSPACE_URL;
    await expect(
      call({ file_name: 'x', base64_content: { workspace_path: 'a.pdf' } }),
    ).rejects.toThrow(/no workspace to read a file from/);
    process.env.TENANT_WORKSPACE_URL = workspace.url;
    workspace.state.files.set('big.bin', {
      name: 'big.bin',
      type: 'application/octet-stream',
      body: Buffer.alloc(13 * MIB),
    });
    const twice = await buildTool({
      ...declared(),
      fileRefs: [FILE_REF, { ...FILE_REF, argument: 'second_content' }],
    });
    tool = twice;
    await expect(
      call({
        file_name: 'x',
        base64_content: { workspace_path: 'big.bin' },
        second_content: { workspace_path: 'big.bin' },
      }),
    ).rejects.toThrow(/past 25\.0 MB/);
    expect(drive.state.calls).toEqual([]);
  });

  describe('what was approved is the bytes that leave', () => {
    const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
    const gated = {
      endpoints: {
        agents: { toolApproval: { enabled: true, ask: [`${DRIVE}${D}${SERVER}`] } },
      },
    };
    const send = () => call({ file_name: 'a.pdf', base64_content: { workspace_path: 'a.pdf' } });
    const put = (body) =>
      workspace.state.files.set('a.pdf', { name: 'a.pdf', type: 'application/pdf', body });
    const changed = Buffer.from(PDF);
    changed[500] ^= 0xff;

    beforeEach(() => {
      mockGetAppConfig.mockResolvedValue(gated);
    });
    afterEach(() => {
      mockGetAppConfig.mockResolvedValue({});
    });

    it('refuses a file that changed after the card showed it, before the server sees the call', async () => {
      put(changed);
      tool = await buildTool(declared());
      rememberApprovedFiles({
        userId: user.id,
        conversationId: 'conv-1',
        toolCallId: 'toolu_1',
        files: [{ argument: 'base64_content', path: 'a.pdf', sha256: sha(PDF) }],
      });
      await expect(send()).rejects.toThrow(
        new RegExp(`changed after the approval card showed it.*${sha(PDF).slice(0, 12)}`),
      );
      expect(drive.state.calls).toEqual([]);
    });

    it('sends the file when it still has the digest the card showed', async () => {
      put(PDF);
      tool = await buildTool(declared());
      rememberApprovedFiles({
        userId: user.id,
        conversationId: 'conv-1',
        toolCallId: 'toolu_1',
        files: [{ argument: 'base64_content', path: 'a.pdf', sha256: sha(PDF) }],
      });
      await send();
      expect(md5(Buffer.from(drive.state.calls[0].base64_content, 'base64'))).toBe(md5(PDF));
    });

    it('does not drop a changed file at the same path as a replay of the first send', async () => {
      put(PDF);
      tool = await buildTool(declared());
      await send();
      put(changed);
      await send();
      expect(drive.state.calls).toHaveLength(2);
      expect(md5(Buffer.from(drive.state.calls[1].base64_content, 'base64'))).toBe(md5(changed));
    });

    it('still treats the same call with the same bytes as a replay', async () => {
      put(PDF);
      tool = await buildTool(declared());
      await send();
      const again = await send();
      expect(drive.state.calls).toHaveLength(1);
      expect(JSON.stringify(again.content)).toMatch(/replay/i);
    });
  });

  it('a server that declares no fileRefs gets the reference as the model wrote it', async () => {
    tool = await buildTool({ type: 'streamable-http', url: drive.url, timeout: 5000 });
    await call({ file_name: 'x', base64_content: 'QUJD' });
    expect(drive.state.calls).toEqual([{ file_name: 'x', base64_content: 'QUJD' }]);
    expect(workspace.state.requests).toEqual([]);
  });
});
