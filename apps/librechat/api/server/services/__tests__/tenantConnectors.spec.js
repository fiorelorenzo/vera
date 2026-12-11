const { Constants, normalizeServerName } = require('librechat-data-provider');
const { keepHeldMcpTools, keepReachableMcpTools } = require('../mcpToolHold');
const { reachableServers, canReachConnector } = require('../tenantAccess');
const { buildMcpKeyServers } = require('../mcpKeyServers');

const CONFIGURED = ['crm', 'wiki', 'browser-sam', 'browser-olga', 'notes', 'dispatch'];
const key = (tool, server) => `${tool}${Constants.mcp_delimiter}${server}`;
const wholeServer = (server) => `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`;

const ACCESS = {
  owner: 'owner@example.com',
  ownerUserId: 'u0',
  member: { grants: [], voices: ['*'], connectors: ['wiki', 'dispatch'] },
  roles: [
    {
      name: 'sales',
      admin: false,
      members: ['sam@example.com'],
      grants: ['dispatch.use'],
      voices: ['*'],
      connectors: ['crm', 'dispatch', 'browser-sam'],
    },
  ],
  identityServers: { dispatch: 'dispatch' },
  // `notes` is a connector Sam added for himself from the Connections page (LOR-838): an owner and nothing that makes it a browser.
  serverOwners: {
    'browser-sam': 'sam@example.com',
    'browser-olga': 'olga@example.com',
    notes: 'sam@example.com',
  },
};

const SAM = { id: 'u-sam', email: 'sam@example.com' };
const OLGA = { id: 'u-olga', email: 'olga@example.com' };
const OWNER = { id: 'u0', email: 'owner@example.com' };

const servers = () => ({
  ...buildMcpKeyServers({
    serverNames: CONFIGURED.map(normalizeServerName),
    auditNames: CONFIGURED,
  }),
  healNames: CONFIGURED,
});

const agent = {
  id: 'agent_vera',
  tools: [
    key('read', 'crm'),
    key('read', 'wiki'),
    key('open', 'browser-sam'),
    key('open', 'browser-olga'),
    key('search', 'notes'),
    wholeServer('dispatch'),
  ],
};

const run = (user, toolNames, overrides = {}) =>
  keepHeldMcpTools({
    agent,
    toolNames,
    getAgent: jest.fn().mockResolvedValue(null),
    getServers: async () => servers(),
    canReachServer: (serverName) => canReachConnector(user, serverName),
    ...overrides,
  });

const ALL = [
  key('read', 'crm'),
  key('read', 'wiki'),
  key('open', 'browser-sam'),
  key('open', 'browser-olga'),
  key('search', 'notes'),
  key('list_runs', 'dispatch'),
];

beforeEach(() => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
});

afterEach(() => {
  delete process.env.TENANT_ACCESS;
});

describe('a connector the role does not include is "not found" at execution', () => {
  it('keeps for each person only the servers their role reaches, and their own browser mount and own connector', async () => {
    // the caller answers every dropped name with its ordinary `Tool <name> not found`
    expect(await run(SAM, ALL)).toEqual([
      key('read', 'crm'),
      key('open', 'browser-sam'),
      key('search', 'notes'),
      key('list_runs', 'dispatch'),
    ]);
    expect(await run(OLGA, ALL)).toEqual([
      key('read', 'wiki'),
      key('open', 'browser-olga'),
      key('list_runs', 'dispatch'),
    ]);
    // the owner holds every connector, and still not another person's browser or connector
    expect(await run(OWNER, ALL)).toEqual([
      key('read', 'crm'),
      key('read', 'wiki'),
      key('list_runs', 'dispatch'),
    ]);
  });

  it('refuses a server the agent never mounted exactly as it did, and a mounted one by role', async () => {
    expect(await run(OLGA, [key('read', 'crm')])).toEqual([]);
    expect(await run(SAM, [key('read', 'wiki')])).toEqual([]);
    expect(await run(SAM, [key('read', 'vault')])).toEqual([]);
  });

  it('fails closed when the servers cannot be read: every MCP name is refused', async () => {
    const failing = { getServers: async () => Promise.reject(new Error('registry down')) };
    expect(await run(OWNER, [key('read', 'crm')], failing)).toEqual([]);
  });

  it('leaves non-MCP names alone', async () => {
    expect(await run(OLGA, ['execute_code', key('read', 'crm')])).toEqual(['execute_code']);
  });
});

describe('a connector the role does not include is never offered', () => {
  it('drops the keys of unreachable servers from what the model is shown, per person', () => {
    const tools = [...agent.tools, 'execute_code'];
    const offered = (user) =>
      keepReachableMcpTools({
        tools,
        servers: servers(),
        canReachServer: (serverName) => canReachConnector(user, serverName),
      });
    expect(offered(SAM)).toEqual([
      key('read', 'crm'),
      key('open', 'browser-sam'),
      key('search', 'notes'),
      wholeServer('dispatch'),
      'execute_code',
    ]);
    expect(offered(OLGA)).toEqual([
      key('read', 'wiki'),
      key('open', 'browser-olga'),
      wholeServer('dispatch'),
      'execute_code',
    ]);
  });

  it('lists to each person only their servers in /api/mcp/*, and no config for none', () => {
    const configs = Object.fromEntries(
      CONFIGURED.map((name) => [name, { url: `http://127.0.0.1/${name}` }]),
    );
    expect(Object.keys(reachableServers(SAM, configs))).toEqual([
      'crm',
      'browser-sam',
      'notes',
      'dispatch',
    ]);
    expect(Object.keys(reachableServers(OLGA, configs))).toEqual([
      'wiki',
      'browser-olga',
      'dispatch',
    ]);
    expect(Object.keys(reachableServers(OWNER, configs))).toEqual(['crm', 'wiki', 'dispatch']);
    expect(Object.keys(reachableServers(undefined, configs))).toEqual(['wiki', 'dispatch']);
    expect(reachableServers(OLGA, undefined)).toBeUndefined();
  });
});

// LOR-1122: the property the owner field exists for. Two administrators hold every role grant; a connector one of them owns is still reached by that one alone.
describe('a connector owned by one administrator is refused to another administrator (LOR-1122)', () => {
  const ADMIN_A = { id: 'u-a', email: 'alpha@example.com' };
  const ADMIN_B = { id: 'u-b', email: 'beta@example.com' };
  const TWO_ADMINS = {
    ...ACCESS,
    roles: [
      ...ACCESS.roles,
      {
        name: 'root',
        admin: true,
        members: ['alpha@example.com', 'beta@example.com'],
        grants: [],
        voices: ['*'],
        connectors: ['*'],
      },
    ],
    serverOwners: { ...ACCESS.serverOwners, 'alpha-seaview': 'alpha@example.com' },
  };
  const names = [...CONFIGURED, 'alpha-seaview'];
  const mounted = {
    id: 'agent_alpha',
    tools: [key('read', 'crm'), key('list_issues', 'alpha-seaview')],
  };
  const call = (user, toolNames) =>
    keepHeldMcpTools({
      agent: mounted,
      toolNames,
      getAgent: jest.fn().mockResolvedValue(null),
      getServers: async () => ({
        ...buildMcpKeyServers({ serverNames: names.map(normalizeServerName), auditNames: names }),
        healNames: names,
      }),
      canReachServer: (serverName) => canReachConnector(user, serverName),
    });

  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify(TWO_ADMINS);
  });

  it('runs the tool call for its owner and answers "not found" to the other administrator and to the installation owner', async () => {
    const tool = key('list_issues', 'alpha-seaview');
    expect(await call(ADMIN_A, [tool])).toEqual([tool]);
    expect(await call(ADMIN_B, [tool])).toEqual([]);
    expect(await call(OWNER, [tool])).toEqual([]);
    // the other administrator still reaches what is shared
    expect(await call(ADMIN_B, [key('read', 'crm')])).toEqual([key('read', 'crm')]);
  });

  it('does not offer it to the other administrator', () => {
    const offered = (user) => Object.keys(reachableServers(user, { crm: {}, 'alpha-seaview': {} }));
    expect(offered(ADMIN_A)).toEqual(['crm', 'alpha-seaview']);
    expect(offered(ADMIN_B)).toEqual(['crm']);
  });
});
