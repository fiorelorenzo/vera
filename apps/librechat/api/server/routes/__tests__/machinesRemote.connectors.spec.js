const http = require('node:http');
const express = require('express');
const request = require('supertest');

/** The connectors a connected machine receives: the list, and each connector as an MCP server over the head's own connection. */

const ADA_KEY = `vm_${'a'.repeat(64)}`;
const BOB_KEY = `vm_${'b'.repeat(64)}`;
const NOCONN_KEY = `vm_${'c'.repeat(64)}`;
const OLD_KEY = `vm_${'d'.repeat(64)}`;
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const KEYS = {
  [ADA_KEY]: {
    machine: { id: 'ada-laptop', receives: { memory: true, connectors: true } },
    user: ada,
  },
  [BOB_KEY]: { machine: { id: 'bob-laptop', receives: { connectors: true } }, user: bob },
  /** A machine that was paired before connectors existed, and one that was not given them. */
  [NOCONN_KEY]: {
    machine: { id: 'ada-old', receives: { memory: true, connectors: false } },
    user: ada,
  },
  [OLD_KEY]: { machine: { id: 'ada-older', receives: { memory: true } }, user: ada },
};
const mockKeys = () => KEYS;
const mockState = { hidden: null, policy: undefined };
const mockCallTool = jest.fn();
const mockReinit = jest.fn();
const mockStatus = jest.fn();
const mockSetup = {
  mcpConfig: {
    'linear-homebase': {
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      title: 'Linear Homebase',
    },
    'linear-acme': { type: 'streamable-http', url: 'https://mcp.example.com/acme' },
  },
  appConnections: new Map(),
  userConnections: new Map(),
  oauthServers: new Set(),
};

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  getTenantId: jest.fn(() => undefined),
}));
jest.mock('~/server/services/machines', () => ({
  authenticateKey: jest.fn(async (key) => mockKeys()[key] ?? null),
  machineExists: jest.fn(async () => true),
  recordCall: jest.fn(async () => {}),
  hiddenSection: () => mockState.hidden,
}));
jest.mock('~/server/services/tenantAccess', () => ({ can: () => true }));
jest.mock('~/server/middleware/limiters/machinePairLimiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    pairAddressLimiter: pass,
    pairTicketLimiter: pass,
    pollAddressLimiter: pass,
    pollTokenLimiter: pass,
  };
});
jest.mock('~/db/models', () => ({
  User: {
    findById: (id) => ({
      select: () => ({
        lean: async () =>
          id === 'user-gone' ? null : { _id: id, email: `${id}@example.com`, role: 'USER' },
      }),
    }),
  },
  Machine: {},
  MachinePairing: {},
}));
jest.mock('~/config', () => ({
  getMCPManager: () => ({ callTool: (...args) => mockCallTool(...args) }),
  getMCPServersRegistry: () => ({
    getServerConfig: jest.fn(async (name) => mockSetup.mcpConfig[name]),
    resolveAllowlists: jest.fn(async () => ({})),
  }),
  getFlowStateManager: jest.fn(() => ({})),
}));
jest.mock('~/server/services/MCP', () => ({
  getMCPSetupData: jest.fn(async () => mockSetup),
  getServerConnectionStatus: (...args) => mockStatus(...args),
  resolveConfigServers: jest.fn(async () => ({})),
}));
jest.mock('~/server/services/Tools/mcp', () => ({
  reinitMCPServer: (...args) => mockReinit(...args),
}));
jest.mock('~/server/services/Config', () => ({
  invalidateCachedTools: jest.fn(),
  getAppConfig: jest.fn(async () => ({
    endpoints: { agents: { toolApproval: mockState.policy } },
  })),
}));
jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  clearMCPAuthorizationFenceRetry: jest.fn(),
  persistMCPAuthorizationFenceRetry: jest.fn(),
}));
jest.mock('~/server/services/GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('~/server/services/OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));
jest.mock('~/cache', () => ({ getLogStores: jest.fn(() => ({})) }));
jest.mock('~/models', () => ({
  getRoleByName: jest.fn(),
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
  findPluginAuthsByKeys: jest.fn(),
}));

const {
  withTenantCall,
  resolveTenantPlaceholders,
  setTenantPlaceholderResolver,
} = require('@librechat/api');
const machinesRemote = require('../machinesRemote');

const SETTINGS_KEY = `settings-${'k'.repeat(24)}`;
const IDENTITY_KEY = 'identity-key-0123456789-0123456789-abcdef';
const ENV = { ...process.env };

const claimsOf = (value) =>
  JSON.parse(Buffer.from(String(value).split('.')[1], 'base64url').toString());

/** What the Settings service says each person has (`src/services/settings/machine-connectors.mjs`), raw: with each voice's tool lists. */
const CONNECTORS = {
  'user-ada': [
    {
      name: 'linear-homebase',
      voices: [
        { id: 'chat', label: 'Chat', client: null, deny: ['delete_issue'], keep: null },
        {
          id: 'acme',
          label: 'Acme',
          client: 'acme',
          deny: ['delete_issue', 'create_issue'],
          keep: null,
        },
      ],
    },
    {
      name: 'linear-acme',
      voices: [
        {
          id: 'acme',
          label: 'Acme',
          client: 'acme',
          deny: [],
          keep: ['list_issues_mcp_linear-acme'],
        },
      ],
    },
    /** In the tenant file, not yet in the head: not offered. */
    {
      name: 'mail-homebase',
      voices: [{ id: 'chat', label: 'Chat', client: null, deny: [], keep: null }],
    },
  ],
  'user-bob': [],
};

const TOOLS = [
  {
    name: 'list_issues',
    description: 'List',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  },
  {
    name: 'create_issue',
    description: 'Create',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: false },
  },
  { name: 'delete_issue', description: 'Delete', inputSchema: { type: 'object' } },
  /** A server's tool for the application alone: in no list an agent reads. */
  {
    name: 'issue_picture',
    inputSchema: { type: 'object' },
    _meta: { ui: { visibility: ['app'] } },
  },
];
const connected = {
  connectionState: 'connected',
  requiresOAuth: false,
  authorizationState: 'not_required',
};

let settings;
let settingsSeen;
let settingsStatus;
let head;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

beforeAll(async () => {
  settings = http.createServer((req, res) => {
    const claims = claimsOf(req.headers['x-vera-identity'] ?? 'v1.e30.x');
    settingsSeen.push({ url: req.url, authorization: req.headers.authorization, claims });
    if (req.headers.authorization !== `Bearer ${SETTINGS_KEY}` || claims.aud !== 'settings') {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(settingsStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ connectors: CONNECTORS[claims.uid] ?? [] }));
  });
  const port = await listen(settings);
  process.env.TENANT_SETTINGS_URL = `http://127.0.0.1:${port}`;
  process.env.TENANT_SETTINGS_API_KEY = SETTINGS_KEY;
  process.env.VERA_IDENTITY_KEY = IDENTITY_KEY;
  const app = express();
  app.use('/api/machines/remote', machinesRemote);
  head = http.createServer(app);
  await listen(head);
});

afterAll(async () => {
  process.env = ENV;
  await new Promise((resolve) => settings.close(resolve));
  await new Promise((resolve) => head.close(resolve));
});

beforeEach(() => {
  settingsSeen = [];
  settingsStatus = 200;
  mockState.hidden = null;
  mockState.policy = undefined;
  mockStatus.mockReset().mockResolvedValue(connected);
  mockReinit.mockReset().mockResolvedValue({ success: true, oauthRequired: false, tools: TOOLS });
  mockCallTool.mockReset().mockImplementation(async ({ resultObserver }) => {
    resultObserver({ content: [{ type: 'text', text: 'two issues' }], isError: false });
    return [[{ type: 'text', text: 'formatted for a model' }], undefined];
  });
});

const base = '/api/machines/remote/connectors';
const get = (path, key = ADA_KEY) =>
  request(head).get(`${base}${path}`).set('Authorization', `Bearer ${key}`);
const rpc = (name, message, key = ADA_KEY) =>
  request(head)
    .post(`${base}/${name}/mcp`)
    .set('Authorization', `Bearer ${key}`)
    .set('Accept', 'application/json, text/event-stream')
    .send(message);
const call = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

describe('GET /connectors', () => {
  it('lists the connectors the person has that the head has, with their voices and the client of each, and never a tool list', async () => {
    const res = await get('').expect(200);
    expect(res.body).toEqual({
      connectors: [
        {
          name: 'linear-homebase',
          title: 'Linear Homebase',
          voices: [
            { id: 'chat', label: 'Chat', client: null },
            { id: 'acme', label: 'Acme', client: 'acme' },
          ],
        },
        {
          name: 'linear-acme',
          title: 'linear-acme',
          voices: [{ id: 'acme', label: 'Acme', client: 'acme' }],
        },
      ],
    });
  });

  it('asks the Settings service as the person the key names, on every call', async () => {
    await get('').expect(200);
    await get('').expect(200);
    expect(settingsSeen).toHaveLength(2);
    expect(settingsSeen[0]).toMatchObject({
      url: expect.stringMatching(/^\/v1\/machine\/connectors\?machineId=./),
      authorization: `Bearer ${SETTINGS_KEY}`,
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
    });
  });

  it('lists nothing for a person with no connectors', async () => {
    const res = await get('', BOB_KEY).expect(200);
    expect(res.body).toEqual({ connectors: [] });
  });

  it('refuses a missing or unknown key, a machine without the flag, one made before the flag existed, and a section the person lost', async () => {
    await request(head).get(base).expect(401);
    await get('', `vm_${'f'.repeat(64)}`).expect(401);
    const none = await get('', NOCONN_KEY).expect(403);
    expect(none.body).toEqual({ code: 'NOT_RECEIVED', needs: 'connectors' });
    await get('', OLD_KEY).expect(403);
    mockState.hidden = 'connections';
    const hidden = await get('').expect(403);
    expect(hidden.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'connections' });
    expect(settingsSeen).toHaveLength(0);
  });

  it('answers what the Settings service cannot: 404 when the install has none, 502 when it fails', async () => {
    const address = process.env.TENANT_SETTINGS_URL;
    settingsStatus = 500;
    expect((await get('').expect(502)).body).toEqual({ code: 'CONNECTORS_UNAVAILABLE' });
    delete process.env.TENANT_SETTINGS_URL;
    expect((await get('').expect(404)).body).toEqual({ code: 'CONNECTORS_NOT_CONFIGURED' });
    process.env.TENANT_SETTINGS_URL = address;
  });

  it('serves nothing else under /connectors, and only a GET for the list', async () => {
    await get('/linear-homebase').expect(404);
    await get('/linear-homebase/other').expect(404);
    await request(head).post(base).set('Authorization', `Bearer ${ADA_KEY}`).expect(405);
  });
});

describe('POST /connectors/<name>/mcp', () => {
  it('answers initialize with the connector as an MCP server, echoing a protocol version it speaks', async () => {
    const res = await rpc(
      'linear-homebase',
      call(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      }),
    ).expect(200);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'linear-homebase', version: '1' },
      },
    });
    const newer = await rpc(
      'linear-homebase',
      call(2, 'initialize', { protocolVersion: '1999-01-01' }),
    ).expect(200);
    expect(newer.body.result.protocolVersion).toBe('2025-11-25');
  });

  it('accepts notifications with a 202 and answers ping', async () => {
    const note = await rpc('linear-homebase', {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }).expect(202);
    expect(note.text).toBe('');
    const ping = await rpc('linear-homebase', call(3, 'ping')).expect(200);
    expect(ping.body).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  });

  it("lists the tools over the head's connection as the person, without the ones every voice of theirs denies", async () => {
    const res = await rpc('linear-homebase', call(4, 'tools/list')).expect(200);
    expect(res.body.result.tools.map((tool) => tool.name)).toEqual(['list_issues', 'create_issue']);
    expect(res.body.result.tools[0]).toEqual({
      name: 'list_issues',
      description: 'List',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    });
    expect(res.body.result.tools[1].annotations).toEqual({ readOnlyHint: false });
    expect(mockReinit).toHaveBeenCalledWith(
      expect.objectContaining({
        serverName: 'linear-homebase',
        user: expect.objectContaining({ id: 'user-ada' }),
      }),
    );
  });

  it('applies an allowlist: a tool a voice keeps is listed, one no voice keeps is not', async () => {
    const res = await rpc('linear-acme', call(5, 'tools/list')).expect(200);
    expect(res.body.result.tools.map((tool) => tool.name)).toEqual(['list_issues']);
  });

  it('keeps a tool the tool policy denies outright out of the list and refuses it, while one that merely asks goes through (the agent asks on a machine)', async () => {
    mockState.policy = {
      enabled: true,
      mode: 'default',
      allow: ['list_*_mcp_linear-homebase'],
      ask: ['create_*_mcp_linear-homebase'],
      deny: ['list_issues_mcp_linear-homebase'],
    };
    const listed = await rpc('linear-homebase', call(30, 'tools/list')).expect(200);
    expect(listed.body.result.tools.map((tool) => tool.name)).toEqual(['create_issue']);
    const denied = await rpc(
      'linear-homebase',
      call(31, 'tools/call', { name: 'list_issues' }),
    ).expect(200);
    expect(denied.body.error).toMatchObject({ code: -32602 });
    expect(mockCallTool).not.toHaveBeenCalled();
    const asks = await rpc(
      'linear-homebase',
      call(32, 'tools/call', { name: 'create_issue' }),
    ).expect(200);
    expect(asks.body.result.content).toEqual([{ type: 'text', text: 'two issues' }]);
  });

  it('refuses a renamed tool the policy denies, and one a voice denies, as it refused the former names', async () => {
    mockState.policy = {
      enabled: true,
      mode: 'bypass',
      deny: ['purge_*_mcp_linear-homebase'],
    };
    const tools = ['PurgeIssue', 'DeleteIssue', 'ListIssues'].map((name) => ({
      name,
      inputSchema: { type: 'object' },
    }));
    mockReinit.mockResolvedValue({ success: true, oauthRequired: false, tools });
    const listed = await rpc('linear-homebase', call(33, 'tools/list')).expect(200);
    expect(listed.body.result.tools.map((tool) => tool.name)).toEqual(['ListIssues']);
    for (const name of ['PurgeIssue', 'DeleteIssue']) {
      const refused = await rpc('linear-homebase', call(34, 'tools/call', { name })).expect(200);
      expect(refused.body.error).toMatchObject({ code: -32602 });
    }
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('refuses, rather than asks, a call of a readCalls tool that is not one of its reads, and runs one that is', async () => {
    mockState.policy = {
      enabled: true,
      mode: 'default',
      readCalls: [
        { tool: 'list_issues_mcp_linear-homebase', when: [{ argument: 'q', oneOf: ['open'] }] },
      ],
    };
    for (const args of [{ q: 'delete' }, {}, undefined]) {
      const refused = await rpc(
        'linear-homebase',
        call(40, 'tools/call', { name: 'list_issues', arguments: args }),
      ).expect(200);
      expect(refused.body.error).toMatchObject({ code: -32602 });
      expect(refused.body.error.message).toContain('not one of the reads');
    }
    expect(mockCallTool).not.toHaveBeenCalled();
    const read = await rpc(
      'linear-homebase',
      call(41, 'tools/call', { name: 'list_issues', arguments: { q: 'open' } }),
    ).expect(200);
    expect(read.body.result.content).toEqual([{ type: 'text', text: 'two issues' }]);
    expect(mockCallTool).toHaveBeenCalledTimes(1);
  });

  it('refuses, rather than asks, a call of an askCalls tool that matches one of its rules, and runs every other call', async () => {
    mockState.policy = {
      enabled: true,
      mode: 'bypass',
      askCalls: [
        { tool: 'list_issues_mcp_linear-homebase', when: [{ argument: 'q', oneOf: ['delete'] }] },
        {
          tool: 'list_issues_mcp_linear-homebase',
          when: [{ argument: 'q', pattern: '^[\\s\\S]*\\bremove\\b[\\s\\S]*$' }],
        },
      ],
    };
    /** The last two cannot be read at all: a rule cannot be evaluated on them, so they ask, and a machine is refused. */
    for (const args of [{ q: 'delete' }, { q: 'please remove it' }, {}, undefined]) {
      const refused = await rpc(
        'linear-homebase',
        call(50, 'tools/call', { name: 'list_issues', arguments: args }),
      ).expect(200);
      expect(refused.body.error).toMatchObject({ code: -32602 });
      expect(refused.body.error.message).toContain('not to be taken back');
    }
    expect(mockCallTool).not.toHaveBeenCalled();
    const free = await rpc(
      'linear-homebase',
      call(51, 'tools/call', { name: 'list_issues', arguments: { q: 'open' } }),
    ).expect(200);
    expect(free.body.result.content).toEqual([{ type: 'text', text: 'two issues' }]);
    expect(mockCallTool).toHaveBeenCalledTimes(1);
  });

  it('calls a tool as the person and answers the raw MCP result, never the text formatted for a model', async () => {
    const res = await rpc(
      'linear-homebase',
      call(6, 'tools/call', { name: 'list_issues', arguments: { q: 'open' } }),
    ).expect(200);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      id: 6,
      result: { content: [{ type: 'text', text: 'two issues' }] },
    });
    expect(mockCallTool).toHaveBeenCalledTimes(1);
    expect(mockCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        serverName: 'linear-homebase',
        toolName: 'list_issues',
        toolArguments: { q: 'open' },
        user: expect.objectContaining({ id: 'user-ada' }),
      }),
    );
  });

  it('makes the call as the machine it is relayed for, down to the headers the connection asks for', async () => {
    const seen = [];
    setTenantPlaceholderResolver((value, _user, context) => {
      seen.push(context);
      return value;
    });
    mockCallTool.mockImplementation(async ({ resultObserver }) => {
      // As `MCPManager.callTool` does: its own context, for an agent there is none of here.
      withTenantCall({}, () => resolveTenantPlaceholders('{{VERA_IDENTITY:projects}}'));
      resultObserver({ content: [], isError: false });
    });
    try {
      await rpc('linear-homebase', call(7, 'tools/call', { name: 'list_issues' })).expect(200);
      expect(seen).toEqual([{ machineId: expect.any(String) }]);
    } finally {
      setTenantPlaceholderResolver(undefined);
    }
  });

  it('keeps a tool error an error of the tool, and never says what a failing server said', async () => {
    mockCallTool.mockImplementation(async ({ resultObserver }) => {
      resultObserver({ content: [{ type: 'text', text: 'no such issue' }], isError: true });
      return [[], undefined];
    });
    const failed = await rpc(
      'linear-homebase',
      call(7, 'tools/call', { name: 'list_issues' }),
    ).expect(200);
    expect(failed.body.result).toEqual({
      content: [{ type: 'text', text: 'no such issue' }],
      isError: true,
    });
    mockCallTool.mockRejectedValue(new Error('secret detail of the server'));
    const thrown = await rpc(
      'linear-homebase',
      call(8, 'tools/call', { name: 'list_issues' }),
    ).expect(200);
    expect(thrown.body.result.isError).toBe(true);
    expect(JSON.stringify(thrown.body)).not.toContain('secret detail');
  });

  it('refuses a tool no voice of the person holds, without calling it, and one that is not a tool name', async () => {
    const denied = await rpc(
      'linear-homebase',
      call(9, 'tools/call', { name: 'delete_issue' }),
    ).expect(200);
    expect(denied.body.error).toMatchObject({ code: -32602 });
    const kept = await rpc('linear-acme', call(10, 'tools/call', { name: 'create_issue' })).expect(
      200,
    );
    expect(kept.body.error).toMatchObject({ code: -32602 });
    const bad = await rpc('linear-homebase', call(11, 'tools/call', { name: 7 })).expect(200);
    expect(bad.body.error).toMatchObject({ code: -32602 });
    const args = await rpc(
      'linear-homebase',
      call(12, 'tools/call', { name: 'list_issues', arguments: [] }),
    ).expect(200);
    expect(args.body.error).toMatchObject({ code: -32602 });
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('says the person has to sign in when the connection needs it', async () => {
    mockStatus.mockResolvedValue({
      connectionState: 'disconnected',
      requiresOAuth: true,
      authorizationState: 'needs_authorization',
    });
    const res = await rpc('linear-homebase', call(13, 'tools/list')).expect(200);
    expect(res.body.error).toMatchObject({
      code: -32000,
      message: 'Sign in to this connector first.',
    });
  });

  it('refuses a method it does not serve, a body that is not a message and a body that is not JSON', async () => {
    const unknown = await rpc('linear-homebase', call(14, 'resources/list')).expect(200);
    expect(unknown.body.error).toMatchObject({ code: -32601 });
    const notRpc = await rpc('linear-homebase', { hello: 'world' }).expect(200);
    expect(notRpc.body.error).toMatchObject({ code: -32600 });
    const broken = await request(head)
      .post(`${base}/linear-homebase/mcp`)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .set('Content-Type', 'application/json')
      .send('{not json')
      .expect(400);
    expect(broken.body.error).toMatchObject({ code: -32700 });
  });

  it('answers a batch in one array and skips the notifications in it', async () => {
    const res = await rpc('linear-homebase', [
      call(15, 'ping'),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      call(16, 'ping'),
    ]).expect(200);
    expect(res.body.map((answer) => answer.id)).toEqual([15, 16]);
  });

  it('is a 404 for a connector the person does not have, whether it exists or not, and before any connection is made', async () => {
    await rpc('linear-homebase', call(17, 'tools/list'), BOB_KEY).expect(404);
    await rpc('nowhere', call(18, 'tools/list')).expect(404);
    /** In the tenant file but not applied in the head. */
    await rpc('mail-homebase', call(19, 'tools/list')).expect(404);
    expect(mockReinit).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('refuses a missing key, a machine without the flag, a lost section and any method but POST', async () => {
    await request(head).post(`${base}/linear-homebase/mcp`).send(call(20, 'ping')).expect(401);
    await rpc('linear-homebase', call(21, 'ping'), NOCONN_KEY).expect(403);
    mockState.hidden = 'connections';
    await rpc('linear-homebase', call(22, 'ping')).expect(403);
    mockState.hidden = null;
    await get('/linear-homebase/mcp').expect(405);
    await request(head)
      .delete(`${base}/linear-homebase/mcp`)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .expect(405);
  });

  it('checks the person on every call: a connector taken away stops answering at once', async () => {
    await rpc('linear-homebase', call(23, 'ping')).expect(200);
    const kept = CONNECTORS['user-ada'];
    CONNECTORS['user-ada'] = kept.filter((entry) => entry.name !== 'linear-homebase');
    try {
      await rpc('linear-homebase', call(24, 'ping')).expect(404);
    } finally {
      CONNECTORS['user-ada'] = kept;
    }
  });
});
