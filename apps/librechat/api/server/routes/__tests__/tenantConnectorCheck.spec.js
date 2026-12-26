const http = require('http');
const express = require('express');
const request = require('supertest');

let mockSignedIn = true;
let mockUseAllowed = true;
let mockToolApproval;
const mockSetup = {
  mcpConfig: { linear: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' } },
  appConnections: new Map(),
  userConnections: new Map(),
  oauthServers: new Set(),
};
const mockStatus = jest.fn();
const mockReinit = jest.fn();
const mockCallTool = jest.fn();

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
    next();
  },
  configMiddleware: (req, _res, next) => {
    req.config = { endpoints: { agents: { toolApproval: mockToolApproval } } };
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  getTenantId: jest.fn(() => undefined),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  generateCheckAccess: () => (_req, res, next) =>
    mockUseAllowed ? next() : res.status(403).json({ message: 'Forbidden' }),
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
jest.mock('~/server/services/Config', () => ({ invalidateCachedTools: jest.fn() }));
jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  clearMCPAuthorizationFenceRetry: jest.fn(),
  persistMCPAuthorizationFenceRetry: jest.fn(),
}));
jest.mock('~/server/services/GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('~/server/services/OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));
jest.mock('~/server/services/tenantAccess', () => ({
  requireSection: () => (_req, _res, next) => next(),
}));
jest.mock('~/cache', () => ({ getLogStores: jest.fn(() => ({})) }));
jest.mock('~/models', () => ({
  getRoleByName: jest.fn(),
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
  findPluginAuthsByKeys: jest.fn(),
}));

const router = require('../tenantConnectorCheck');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use('/api/tenant/connectors', router);

const KEY = `settings-${'k'.repeat(24)}`;
const originalEnv = { ...process.env };

/** The host's Settings service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = [];
  const behaviour = { status: 200, body: { ok: true } };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(behaviour.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(behaviour.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

const POLICY = {
  enabled: true,
  mode: 'default',
  allow: ['get_*_mcp_linear', 'list_*_mcp_linear'],
  ask: ['list_secrets_mcp_linear'],
  deny: ['delete_*_mcp_linear'],
};
const TOOLS = [
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'd'.repeat(500),
    annotations: { readOnlyHint: true },
  },
  { name: 'get_issue', description: 'One issue', annotations: { readOnlyHint: false } },
  { name: 'list_secrets', description: 'asks by rule' },
  { name: 'create_issue', description: 'asks by default' },
  { name: 'delete_issue', description: 'denied' },
];
const connected = {
  connectionState: 'connected',
  requiresOAuth: false,
  authorizationState: 'not_required',
};
const rawResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

describe('POST /api/tenant/connectors/:server/check', () => {
  let upstream;
  const post = (body = {}, server = 'linear') =>
    request(app).post(`/api/tenant/connectors/${server}/check`).send(body);

  beforeEach(async () => {
    mockSignedIn = true;
    mockUseAllowed = true;
    mockToolApproval = POLICY;
    mockStatus.mockReset().mockResolvedValue(connected);
    mockReinit.mockReset().mockResolvedValue({ success: true, oauthRequired: false, tools: TOOLS });
    mockCallTool.mockReset();
    upstream = await startUpstream();
    process.env.TENANT_SETTINGS_URL = `${upstream.url}/`;
    process.env.TENANT_SETTINGS_API_KEY = KEY;
    Object.assign(process.env, IDENTITY_ENV);
  });
  afterEach(() => {
    upstream.server.close();
    process.env = { ...originalEnv };
  });

  it('needs a session and the MCP-use permission', async () => {
    mockSignedIn = false;
    await post().expect(401);
    mockSignedIn = true;
    mockUseAllowed = false;
    await post().expect(403);
    expect(mockReinit).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers 404 for a server that is not in the persons MCP configuration', async () => {
    const res = await post({}, 'nowhere').expect(404);
    expect(res.body).toMatchObject({ ok: false, code: 'not_found' });
    expect(mockReinit).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);
  });

  it('says needs_sign_in for an OAuth server the person has not signed in to, and records it', async () => {
    mockStatus.mockResolvedValue({
      connectionState: 'disconnected',
      requiresOAuth: true,
      authorizationState: 'needs_authorization',
    });
    const res = await post().expect(200);
    expect(res.body).toEqual({
      ok: false,
      state: 'needs_sign_in',
      code: 'needs_sign_in',
      reason: expect.any(String),
      tools: [],
    });
    expect(mockReinit).not.toHaveBeenCalled();
    expect(JSON.parse(upstream.seen[0].body)).toEqual({
      ok: false,
      code: 'needs_sign_in',
      reason: expect.any(String),
    });
  });

  it('says needs_sign_in when connecting finds the token no longer good', async () => {
    mockStatus.mockResolvedValue({
      connectionState: 'connected',
      requiresOAuth: true,
      authorizationState: 'authorized',
    });
    mockReinit.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://x',
      tools: null,
    });
    const res = await post().expect(200);
    expect(res.body).toMatchObject({
      ok: false,
      state: 'needs_sign_in',
      code: 'needs_sign_in',
      tools: [],
    });
  });

  it('says not_connected when the connection fails', async () => {
    mockReinit.mockResolvedValue({ success: false, oauthRequired: false, tools: null });
    const res = await post().expect(200);
    expect(res.body).toMatchObject({ ok: false, state: 'error', code: 'not_connected', tools: [] });
    mockReinit.mockRejectedValue(new Error('boom'));
    const thrown = await post().expect(200);
    expect(thrown.body).toMatchObject({ state: 'error', code: 'not_connected' });
  });

  it('lists the tools of a connected server, cut as promised, and records the counts', async () => {
    const res = await post().expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.state).toBe('connected');
    expect(res.body.call).toBeUndefined();
    expect(res.body.recorded).toBeUndefined();
    expect(res.body.tools).toHaveLength(5);
    expect(res.body.tools[0]).toEqual({
      name: 'list_projects',
      title: 'List projects',
      description: 'd'.repeat(240),
      readOnly: true,
    });
    expect(res.body.tools[1].readOnly).toBe(false);
    expect(res.body.tools[2].readOnly).toBeNull();
    expect(mockCallTool).not.toHaveBeenCalled();

    const [recorded] = upstream.seen;
    expect(recorded.method).toBe('POST');
    expect(recorded.url).toBe('/v1/connections/checks/linear');
    expect(recorded.headers.authorization).toBe(`Bearer ${KEY}`);
    const [version, claims] = recorded.headers['x-vera-identity'].split('.');
    expect(version).toBe('v2');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      uid: 'user-1',
      email: 'ada@example.com',
      aud: 'settings',
    });
    // list_projects, get_issue free; list_secrets (ask), create_issue (no rule), delete_issue (deny) do not.
    expect(JSON.parse(recorded.body)).toEqual({ ok: true, tools: 5, asks: 3 });
  });

  it('lists at most 300 tools but records how many there are', async () => {
    mockReinit.mockResolvedValue({
      success: true,
      tools: Array.from({ length: 450 }, (_, i) => ({ name: `get_${i}` })),
    });
    const res = await post().expect(200);
    expect(res.body.tools).toHaveLength(300);
    expect(JSON.parse(upstream.seen[0].body)).toMatchObject({ tools: 450, asks: 0 });
  });

  it.each([
    ['asks by a rule', 'list_secrets'],
    ['asks by default', 'create_issue'],
    ['is denied', 'delete_issue'],
  ])('refuses with 400 a tool that %s and never calls it', async (_name, tool) => {
    const res = await post({ tool, arguments: {} }).expect(400);
    expect(res.body).toMatchObject({ ok: false, code: 'tool_not_free' });
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(mockReinit).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);
  });

  it('refuses every tool when no tool-approval policy is enabled, and in bypass mode still honours deny and ask', async () => {
    mockToolApproval = undefined;
    await post({ tool: 'get_issue' }).expect(400);
    mockToolApproval = { ...POLICY, enabled: false };
    await post({ tool: 'get_issue' }).expect(400);
    mockToolApproval = {
      enabled: true,
      mode: 'bypass',
      deny: ['delete_*_mcp_linear'],
      ask: ['list_secrets_mcp_linear'],
    };
    await post({ tool: 'delete_issue' }).expect(400);
    await post({ tool: 'list_secrets' }).expect(400);
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('matches the tool name the agent sees: the server is part of the pattern', async () => {
    mockToolApproval = { enabled: true, mode: 'default', allow: ['get_issue_mcp_other'] };
    await post({ tool: 'get_issue' }).expect(400);
    mockToolApproval = { enabled: true, mode: 'default', allow: ['get_issue_mcp_linear'] };
    mockCallTool.mockImplementation(async ({ resultObserver }) => resultObserver(rawResult('{}')));
    await post({ tool: 'get_issue' }).expect(200);
    expect(mockCallTool).toHaveBeenCalledTimes(1);
  });

  it('runs a readCalls tool as a check only with arguments that are one of its reads', async () => {
    mockToolApproval = {
      enabled: true,
      mode: 'default',
      readCalls: [{ tool: 'get_issue_mcp_linear', when: [{ argument: 'method', oneOf: ['GET'] }] }],
    };
    await post({ tool: 'get_issue', arguments: { method: 'DELETE' } }).expect(400);
    await post({ tool: 'get_issue' }).expect(400);
    expect(mockCallTool).not.toHaveBeenCalled();
    mockCallTool.mockImplementation(async ({ resultObserver }) => resultObserver(rawResult('{}')));
    await post({ tool: 'get_issue', arguments: { method: 'GET' } }).expect(200);
    expect(mockCallTool).toHaveBeenCalledTimes(1);
  });

  it('runs an askCalls tool as a check only with arguments that match none of its rules', async () => {
    mockToolApproval = {
      enabled: true,
      mode: 'bypass',
      askCalls: [
        { tool: 'get_issue_mcp_linear', when: [{ argument: 'method', oneOf: ['DELETE'] }] },
      ],
    };
    await post({ tool: 'get_issue', arguments: { method: 'DELETE' } }).expect(400);
    await post({ tool: 'get_issue' }).expect(400);
    expect(mockCallTool).not.toHaveBeenCalled();
    mockCallTool.mockImplementation(async ({ resultObserver }) => resultObserver(rawResult('{}')));
    await post({ tool: 'get_issue', arguments: { method: 'GET' } }).expect(200);
    expect(mockCallTool).toHaveBeenCalledTimes(1);
  });

  it('calls a free tool as the person with the given arguments, returns only a count, and never the content', async () => {
    const secret = `private-${'x'.repeat(12)}`;
    const text = JSON.stringify({
      total: 3,
      nodes: [{ title: secret }, { title: 'b' }, { title: 'c' }],
    });
    mockCallTool.mockImplementation(async ({ resultObserver }) => {
      resultObserver(rawResult(text));
      return [text, undefined];
    });
    const res = await post({ tool: 'list_projects', arguments: { first: 5 } }).expect(200);
    expect(res.body).toMatchObject({ ok: true, state: 'connected', call: { ok: true, count: 3 } });
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(JSON.stringify(upstream.seen)).not.toContain(secret);

    expect(mockCallTool).toHaveBeenCalledTimes(1);
    const args = mockCallTool.mock.calls[0][0];
    expect(args).toMatchObject({
      serverName: 'linear',
      toolName: 'list_projects',
      toolArguments: { first: 5 },
      user: expect.objectContaining({ id: 'user-1' }),
    });
    expect(args.options.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({
      ok: true,
      tools: 5,
      asks: 3,
      call: { ok: true, count: 3 },
    });
  });

  it('makes the other call of a check whose tool the server names the other way, and holds it to the same rule', async () => {
    const res = await post({
      tool: 'ListProjects',
      arguments: { view: { type: 'All' } },
      otherwise: { tool: 'list_projects', arguments: {} },
    });
    expect(res.status).toBe(400);
    mockToolApproval = {
      enabled: true,
      mode: 'default',
      allow: ['ListProjects_mcp_linear', 'list_projects_mcp_linear'],
    };
    mockCallTool.mockImplementation(async ({ resultObserver }) => {
      resultObserver(rawResult('[]'));
      return ['[]', undefined];
    });
    const made = await post({
      tool: 'ListProjects',
      arguments: { view: { type: 'All' } },
      otherwise: { tool: 'list_projects', arguments: {} },
    }).expect(200);
    expect(made.body.call.ok).toBe(true);
    expect(mockCallTool.mock.calls[0][0]).toMatchObject({
      toolName: 'list_projects',
      toolArguments: {},
    });
  });

  it('counts an array result by its length, and leaves a result it cannot count without a count', async () => {
    mockCallTool.mockImplementation(async ({ resultObserver }) =>
      resultObserver(rawResult('[1,2,3,4]')),
    );
    expect((await post({ tool: 'list_projects' }).expect(200)).body.call).toEqual({
      ok: true,
      count: 4,
    });
    mockCallTool.mockImplementation(async ({ resultObserver }) =>
      resultObserver(rawResult('plain words')),
    );
    expect((await post({ tool: 'list_projects' }).expect(200)).body.call).toEqual({ ok: true });
    mockCallTool.mockImplementation(async ({ resultObserver }) =>
      resultObserver(rawResult('{"a":1}')),
    );
    expect((await post({ tool: 'list_projects' }).expect(200)).body.call).toEqual({ ok: true });
  });

  it('reports a tool error, a thrown call and a timeout without saying what the server said', async () => {
    mockCallTool.mockImplementation(async ({ resultObserver }) =>
      resultObserver(rawResult('the server said something private', true)),
    );
    const errored = await post({ tool: 'list_projects' }).expect(200);
    expect(errored.body).toMatchObject({
      ok: false,
      state: 'connected',
      code: 'call_failed',
      call: { ok: false },
    });
    expect(JSON.stringify(errored.body)).not.toContain('private');

    mockCallTool.mockRejectedValue(new Error('private detail'));
    const thrown = await post({ tool: 'list_projects' }).expect(200);
    expect(thrown.body).toMatchObject({ ok: false, code: 'call_failed', call: { ok: false } });
    expect(JSON.stringify(thrown.body)).not.toContain('private');

    mockCallTool.mockRejectedValue(Object.assign(new Error('late'), { name: 'TimeoutError' }));
    const late = await post({ tool: 'list_projects' }).expect(200);
    expect(late.body).toMatchObject({ ok: false, code: 'timeout', call: { ok: false } });
    expect(JSON.parse(upstream.seen.at(-1).body)).toMatchObject({
      ok: false,
      code: 'timeout',
      call: { ok: false },
    });
  });

  it('does not call a free-looking tool the server does not list', async () => {
    const res = await post({ tool: 'get_nothing' }).expect(200);
    expect(res.body).toMatchObject({ ok: false, code: 'call_failed', call: { ok: false } });
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('refuses a bad tool, arguments without a tool, arguments that are not an object and arguments over 8 KB', async () => {
    await post({ tool: 42 }).expect(400);
    await post({ tool: 'bad name!' }).expect(400);
    await post({ arguments: { a: 1 } }).expect(400);
    await post({ tool: 'get_issue', arguments: [1] }).expect(400);
    await post({ tool: 'get_issue', arguments: 'x' }).expect(400);
    await post({ tool: 'get_issue', arguments: { big: 'x'.repeat(9000) } }).expect(400);
    await request(app)
      .post('/api/tenant/connectors/linear/check')
      .set('content-type', 'application/json')
      .send('{not json')
      .expect(400);
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers 403 when the Settings service says the person may not record the check', async () => {
    upstream.behaviour.status = 403;
    upstream.behaviour.body = { ok: false, code: 'forbidden', message: 'no' };
    const res = await post().expect(403);
    expect(res.body).toEqual({ ok: false, code: 'forbidden', message: 'no' });
    expect(upstream.seen).toHaveLength(1);
  });

  it('answers recorded:false when the service accepts the check but does not keep it (a person who only signs in to the connector)', async () => {
    upstream.behaviour.body = { ok: true, recorded: false };
    const res = await post().expect(200);
    expect(res.body).toMatchObject({ ok: true, state: 'connected', recorded: false });
    expect(upstream.seen[0].url).toBe('/v1/connections/checks/linear');
  });

  it('answers the check with recorded:false when the Settings service is unreachable, failing or not configured', async () => {
    upstream.server.close();
    const unreachable = await post().expect(200);
    expect(unreachable.body).toMatchObject({ ok: true, state: 'connected', recorded: false });
    expect(unreachable.body.tools).toHaveLength(5);

    upstream = await startUpstream();
    process.env.TENANT_SETTINGS_URL = upstream.url;
    upstream.behaviour.status = 500;
    const failing = await post().expect(200);
    expect(failing.body).toMatchObject({ ok: true, recorded: false });

    delete process.env.TENANT_SETTINGS_URL;
    const none = await post().expect(200);
    expect(none.body).toMatchObject({ ok: true, recorded: false });
  });
});
