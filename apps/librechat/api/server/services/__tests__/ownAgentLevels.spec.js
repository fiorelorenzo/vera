/**
 * The level a person's own agent holds each connector at, on the real loading code: what its model is given
 * (`loadAgentTools`), what runs (`loadToolsForExecution`), what a call that would ask is answered (the run's own approval
 * hooks), and the connectors it has lost. Only the edges are stand-ins: the MCP registry and its tool lists, the tool
 * instances, and what Settings says of each tool (`agent-connectors.test.mjs` holds that rule).
 */
const { EventEmitter } = require('node:events');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** What each server lists, as the head keys it. */
const mockTools = {};
/** The server configurations the person is shown. */
let mockConfigs = {};
/** What the Settings service says of each server. */
let mockSettings = {};
/** The servers whose sign-in has expired. */
const mockExpired = new Set();
const mockRan = [];
const mockReinit = jest.fn(async () => null);
const mockCapabilities = ['tools', 'deferred_tools'];

jest.mock('~/models', () => {
  const db = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(db);
  return createMethods(db);
});
jest.mock('~/server/services/MCP', () => {
  const names = () => Object.keys(mockConfigs);
  return {
    resolveAllMcpConfigs: async () => mockConfigs,
    resolveMcpServerContext: async () => ({
      configServers: mockConfigs,
      serverNames: names(),
      rawServerNames: names(),
    }),
    resolveCollisionAuditNames: async () => ({ names: names(), complete: true }),
    createMCPPermissionContext: () => ({ canUseServers: async () => true }),
    getMCPSetupData: async () => ({}),
  };
});
jest.mock('~/server/services/tenantMcpCall', () => ({
  needsSignIn: async ({ server }) => mockExpired.has(server),
}));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchAgentConnectorTools: async (_user, asked) =>
    Object.fromEntries(
      Object.entries(asked)
        .filter(([server]) => mockSettings[server])
        .map(([server, tools]) => {
          const { reads = [], denied = [], writeOnly } = mockSettings[server];
          const listed = tools.map(({ name }) => name);
          return [
            server,
            {
              reads: reads.filter((name) => listed.includes(name)),
              denied: denied.filter((name) => listed.includes(name)),
              writeOnly,
            },
          ];
        }),
    ),
}));
jest.mock('~/config', () => ({
  getFlowStateManager: () => ({ getFlowState: async () => null }),
  getMCPServersRegistry: () => ({ getServerConfig: async (name) => mockConfigs[name] }),
}));
jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: async () => ({ agents: { capabilities: mockCapabilities } }),
  getAppConfig: jest.fn(),
  getCachedTools: async () => null,
  getMCPServerTools: async (_user, server) => mockTools[server] ?? null,
  getLastMCPServerTools: async () => null,
  lastToolLists: { remove: async () => {}, saveHold: async () => {} },
  getMCPToolsCacheGeneration: async () => 0,
  whileMCPToolsCacheGeneration: async (_scope, work) => work(),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: (...a) => mockReinit(...a) }));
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

const { executeHooks } = require('@librechat/agents');
const { buildHITLRunWiring } = require('@librechat/api');
const { installationWork, runAsPerson } = require('@librechat/data-schemas');
const { asRun } = require('../ownAgents');
const { loadAgentTools, loadToolsForExecution } = require('../ToolService');
const { registerOwnAgentRefusal, lostMetadata, lostForSchedule } = require('../ownAgentLevels');
const agents = require('../tenantOwnAgents');
const db = require('~/models');

registerOwnAgentRefusal();

const key = (tool, server) => `${tool}_mcp_${server}`;
const catalog = (server, tools) =>
  Object.fromEntries(
    tools.map((tool) => [
      key(tool, server),
      {
        type: 'function',
        serverToolName: tool,
        function: {
          name: key(tool, server),
          description: tool,
          parameters: { type: 'object', properties: {} },
        },
      },
    ]),
  );

/**
 * `crm` has a tool of every kind: a read, one that runs without a card, one that asks, one nobody sorted and one every
 * voice denies. `wiki` runs everything without a card, so what nobody classified there runs unasked. `board` offers no read.
 */
const POLICY = {
  enabled: true,
  mode: 'default',
  allow: [
    key('get_record', 'crm'),
    key('add_note', 'crm'),
    key('wipe', 'crm'),
    '*_mcp_wiki',
    '*_mcp_board',
    '*_mcp_memory',
  ],
  ask: [key('send_mail', 'crm')],
};
const LEVEL_TOOLS = {
  read: ['get_record_mcp_crm', 'search_mcp_wiki'],
  prepare: ['add_note_mcp_crm', 'get_record_mcp_crm', 'search_mcp_wiki', 'sync_mcp_wiki'],
  write: [
    'add_note_mcp_crm',
    'get_record_mcp_crm',
    'mystery_mcp_crm',
    'search_mcp_wiki',
    'send_mail_mcp_crm',
    'sync_mcp_wiki',
  ],
};

const ada = {
  id: String(new mongoose.Types.ObjectId()),
  email: 'ada@example.com',
  role: 'USER',
};

const access = (connectors) =>
  JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors },
    roles: [],
    serviceServers: { memory: {} },
    serverOwners: {},
  });

const turn = (extra = {}) => ({
  user: { ...ada },
  headers: {},
  body: {},
  config: {
    mcpConfig: {},
    endpoints: { agents: { toolApproval: POLICY } },
  },
  ...extra,
});
const response = () => Object.assign(new EventEmitter(), { writableEnded: false });

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await db.seedDefaultRoles();
}, 60000);

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  await mongoose.disconnect();
  await mongo.stop();
});

async function synced(baseTools = ['recall_mcp_memory']) {
  const admin = await mongoose.models.User.create({ email: 'admin@example.com', role: 'ADMIN' });
  await db.createAgent({
    id: 'agent_base',
    name: 'Base of personal agents',
    category: 'own-base',
    author: admin._id,
    provider: 'anthropic',
    model: 'claude-test',
    instructions: 'BASE',
    tools: [],
    subagents: { enabled: false, allowSelf: false, agent_ids: ['agent_first'] },
  });
  await db.createAgent({
    id: 'agent_first',
    name: 'Vera',
    author: admin._id,
    provider: 'anthropic',
    model: 'claude-test',
    instructions: 'FIRST',
    tools: baseTools,
  });
}

beforeEach(async () => {
  process.env.TENANT_ACCESS = access(['crm', 'wiki', 'board']);
  mockConfigs = {
    crm: { title: 'Sales CRM' },
    wiki: { title: 'Team wiki' },
    board: { title: 'Board' },
    memory: { title: 'Memory' },
  };
  Object.assign(mockTools, {
    crm: catalog('crm', ['get_record', 'add_note', 'send_mail', 'mystery', 'wipe']),
    wiki: catalog('wiki', ['search', 'sync']),
    board: catalog('board', ['move_card']),
    memory: catalog('memory', ['recall']),
  });
  mockSettings = {
    crm: { reads: ['get_record'], denied: ['wipe'] },
    wiki: { reads: ['search'] },
    board: {},
  };
  mockExpired.clear();
  mockRan.length = 0;
  mockReinit.mockClear();
  await Promise.all(
    ['PersonAgent', 'Agent', 'AclEntry', 'User'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
});

async function saved(connectors) {
  await agents.makeDraft(ada, { empty: true });
  await agents.changeDraft(ada, { name: 'Scout', connectors });
  return (await agents.saveDraft(ada)).agent;
}
const both = (level) => [
  { server: 'crm', level },
  { server: 'wiki', level },
];
const setLevel = (record, level) =>
  db.updatePersonAgent(ada.id, record.id, { ...record, connectors: both(level) });

const compiled = async (record, req = turn()) =>
  asRun(
    req,
    await installationWork('maintenance', () => db.getAgent({ id: `agent_own_${record.id}` })),
  );

async function definitions(agent, req = turn()) {
  const loaded = await runAsPerson(ada.id, () => loadAgentTools({ req, res: response(), agent }));
  return {
    ...loaded,
    names: [...(loaded.toolRegistry?.keys() ?? [])].filter((name) => name.includes('_mcp_')),
  };
}
const connectorNames = (names) => names.filter((name) => !name.endsWith('_mcp_memory')).sort();

async function execute(agent, toolNames, { req = turn(), toolRegistry } = {}) {
  mockRan.length = 0;
  const { configurable } = await runAsPerson(ada.id, () =>
    loadToolsForExecution({
      req,
      res: response(),
      agent,
      toolNames,
      toolRegistry,
      actionsEnabled: false,
    }),
  );
  return { ran: connectorNames(mockRan), configurable };
}

const EVERY = [
  'add_note_mcp_crm',
  'get_record_mcp_crm',
  'move_card_mcp_board',
  'mystery_mcp_crm',
  'search_mcp_wiki',
  'send_mail_mcp_crm',
  'sync_mcp_wiki',
  'wipe_mcp_crm',
];

describe('a connector at each level', () => {
  it.each(['read', 'prepare', 'write'])(
    'at %s, what the model is given and what runs are the same tools',
    async (level) => {
      await synced();
      const record = await saved(both(level));
      const agent = await compiled(record);
      const given = await definitions(agent);

      expect(connectorNames(given.names)).toEqual(LEVEL_TOOLS[level]);
      expect(given.names).toContain('recall_mcp_memory');

      /* A registry that holds everything, as a turn that started higher would. */
      await setLevel(record, 'write');
      const { toolRegistry } = await definitions(await compiled(record));
      await setLevel(record, level);
      const { ran } = await execute(agent, [...EVERY, 'recall_mcp_memory'], { toolRegistry });
      expect(ran).toEqual(LEVEL_TOOLS[level]);
      expect(mockRan).toContain('recall_mcp_memory');
    },
  );

  it('lowers for the next call of a running turn, a resumed approval and a scheduled chat', async () => {
    await synced();
    const record = await saved(both('write'));
    const agent = await compiled(record);
    const { toolRegistry } = await definitions(agent);
    const calls = ['send_mail_mcp_crm', 'get_record_mcp_crm'];
    expect((await execute(agent, calls, { toolRegistry })).ran).toEqual([
      'get_record_mcp_crm',
      'send_mail_mcp_crm',
    ]);

    await setLevel(record, 'read');

    for (const req of [turn(), turn({ resumesApproval: true }), turn({ _isScheduledFire: true })]) {
      expect((await execute(agent, calls, { req, toolRegistry })).ran).toEqual([
        'get_record_mcp_crm',
      ]);
    }
  });

  it('holds what tool_search finds to the level of now', async () => {
    await synced();
    const record = await saved(both('write'));
    const agent = await compiled(record);
    const { toolRegistry } = await definitions(agent);
    await setLevel(record, 'read');

    const { configurable } = await execute(agent, ['tool_search'], { toolRegistry });
    expect(
      connectorNames([...configurable.toolRegistry.keys()].filter((n) => n.includes('_mcp_'))),
    ).toEqual(LEVEL_TOOLS.read);
  });

  it('runs nothing of a connector taken off the agent, or of an agent that is gone', async () => {
    await synced();
    const record = await saved(both('write'));
    const agent = await compiled(record);
    const { toolRegistry } = await definitions(agent);

    await db.updatePersonAgent(ada.id, record.id, {
      ...record,
      connectors: [{ server: 'wiki', level: 'write' }],
    });
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual([
      'search_mcp_wiki',
      'sync_mcp_wiki',
    ]);

    await agents.deleteAgent(ada, record.id);
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual([]);
  });

  it('offers and runs nothing of a connector Settings does not answer for', async () => {
    await synced();
    const record = await saved(both('write'));
    const agent = await compiled(record);
    const { toolRegistry } = await definitions(agent);
    mockSettings = { wiki: mockSettings.wiki };

    expect(connectorNames((await definitions(agent)).names)).toEqual([
      'search_mcp_wiki',
      'sync_mcp_wiki',
    ]);
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual([
      'search_mcp_wiki',
      'sync_mcp_wiki',
    ]);
  });

  it('gives a connector whose calls are told only as they run at write alone', async () => {
    await synced();
    mockSettings.wiki = { writeOnly: true };
    const record = await saved([{ server: 'wiki', level: 'prepare' }]);
    expect(connectorNames((await definitions(await compiled(record))).names)).toEqual([]);
    await db.updatePersonAgent(ada.id, record.id, {
      ...record,
      connectors: [{ server: 'wiki', level: 'write' }],
    });
    expect(connectorNames((await definitions(await compiled(record))).names)).toEqual([
      'search_mcp_wiki',
      'sync_mcp_wiki',
    ]);
  });

  it('goes on, without listing it again, when a level lets nothing of its only connector through', async () => {
    await synced([]);
    const record = await saved([{ server: 'board', level: 'read' }]);
    const given = await definitions(await compiled(record));
    expect(given.names).toEqual([]);
    expect(mockReinit).not.toHaveBeenCalled();
  });
});

describe('a call that would ask', () => {
  const askPolicy = {
    ...POLICY,
    askCalls: [{ tool: key('add_note', 'crm'), when: [{ argument: 'public', oneOf: ['true'] }] }],
  };
  const decide = async (record, toolName, toolInput = {}) => {
    const wiring = buildHITLRunWiring(askPolicy, { userId: ada.id });
    const { decision } = await executeHooks({
      registry: wiring.hooks,
      matchQuery: toolName,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        executingAgentId: `agent_own_${record.id}`,
        toolName,
        toolInput,
        toolUseId: 'call',
      },
    });
    return decision;
  };

  it('is refused below write, by name and by its arguments, and asks at write', async () => {
    await synced();
    const record = await saved(both('prepare'));
    const noted = ['add_note_mcp_crm', { public: 'true' }];
    expect(await decide(record, ...noted)).toBe('deny');
    expect(await decide(record, 'add_note_mcp_crm', { public: 'false' })).toBe('allow');
    expect(await decide(record, 'send_mail_mcp_crm')).toBe('deny');

    await setLevel(record, 'write');
    expect(await decide(record, ...noted)).toBe('ask');
    expect(await decide(record, 'send_mail_mcp_crm')).toBe('ask');
  });

  it('asks as before of the installation services and of any other agent', async () => {
    await synced();
    const record = await saved(both('read'));
    expect(await decide(record, 'retain_mcp_memory_group')).toBe('deny');
    process.env.TENANT_ACCESS = JSON.stringify({
      ...JSON.parse(access(['crm', 'wiki'])),
      serviceServers: { memory: {}, memory_group: {} },
    });
    expect(await decide(record, 'retain_mcp_memory_group')).toBe('ask');
    const wiring = buildHITLRunWiring(askPolicy, { userId: ada.id });
    const answer = await executeHooks({
      registry: wiring.hooks,
      matchQuery: 'send_mail_mcp_crm',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        executingAgentId: 'agent_first',
        toolName: 'send_mail_mcp_crm',
        toolInput: {},
        toolUseId: 'call',
      },
    });
    expect(answer.decision).toBe('ask');
  });
});

describe('a lost connector', () => {
  const WIKI = ['search_mcp_wiki', 'sync_mcp_wiki'];
  const losses = [
    ['the role no longer includes', () => (process.env.TENANT_ACCESS = access(['wiki']))],
    ['the installation removed', () => delete mockConfigs.crm],
    [
      'whose account was disconnected',
      () => (mockConfigs.crm.customUserVars = { TOKEN: { title: 'Token' } }),
    ],
    [
      'whose sign-in expired',
      () => {
        mockConfigs.crm.requiresOAuth = true;
        mockExpired.add('crm');
      },
    ],
  ];

  it.each(losses)(
    'one %s is skipped, refused mid-turn, told once to the model, and back when it is',
    async (_what, lose) => {
      await synced();
      const record = await saved(both('write'));
      const before = await compiled(record);
      const { toolRegistry } = await definitions(before);
      const whole = { access: process.env.TENANT_ACCESS, crm: { ...mockConfigs.crm } };

      lose();

      expect((await execute(before, EVERY, { toolRegistry })).ran).toEqual(WIKI);
      const req = turn({ headers: { 'accept-language': 'it' } });
      const agent = await compiled(record, req);
      expect(connectorNames((await definitions(agent)).names)).toEqual(WIKI);
      expect(agent.additional_instructions.match(/not available now/g)).toHaveLength(1);
      const label = mockConfigs.crm ? 'Sales CRM' : 'crm';
      expect(lostMetadata(req, [])).toEqual({
        servers: ['crm'],
        notices: [`${label} non è più disponibile. Scout va avanti senza.`],
      });

      process.env.TENANT_ACCESS = whole.access;
      mockConfigs.crm = whole.crm;
      mockExpired.clear();
      const again = await compiled(record);
      expect(again.additional_instructions).toBeUndefined();
      expect(connectorNames((await definitions(again)).names)).toEqual(LEVEL_TOOLS.write);
    },
  );

  it('does not stop a scheduled chat of the agent', async () => {
    await synced();
    const record = await saved(both('write'));
    const agentId = `agent_own_${record.id}`;
    expect(await lostForSchedule(ada, agentId)).toEqual(new Set());
    process.env.TENANT_ACCESS = access(['wiki']);
    expect(await lostForSchedule(ada, agentId)).toEqual(new Set(['crm']));
    expect(await lostForSchedule(ada, 'agent_first')).toBeUndefined();
  });

  it('is said to the person once in a thread, and listed on the record in their language', async () => {
    await synced();
    const record = await saved(both('write'));
    process.env.TENANT_ACCESS = access(['wiki']);
    const req = turn();
    await compiled(record, req);
    const first = lostMetadata(req, []);
    expect(first.notices).toEqual(['Sales CRM is no longer available. Scout goes on without it.']);
    expect(
      lostMetadata(req, [{ isCreatedByUser: false, metadata: { lostConnectors: first } }]),
    ).toEqual({ servers: ['crm'] });

    const listed = await agents.listAgents(ada, 'it');
    expect(listed.agents[0].lost).toEqual([
      {
        server: 'crm',
        label: 'Sales CRM',
        notice: 'Sales CRM non è più disponibile. Scout va avanti senza.',
      },
    ]);
    process.env.TENANT_ACCESS = access(['crm', 'wiki']);
    expect((await agents.listAgents(ada)).agents[0].lost).toBeUndefined();
  });
});
