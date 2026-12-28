/**
 * The level a person's own agent holds each connector at, on the real loading code: what its model is given
 * (`loadAgentTools`), what runs (`loadToolsForExecution`), what a call that would ask is answered (the run's own approval
 * hooks), a view of an MCP App it made, and the connectors it has lost. Only the edges are stand-ins: the MCP registry and
 * its tool lists, the tool instances, and what Settings says of each tool (`agent-connectors.test.mjs` holds that rule).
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
let mockAsked = [];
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
  statusOf: async ({ server }) => ({
    authorizationState: mockExpired.has(server) ? 'needs_authorization' : 'authorized',
  }),
  approvalOf: () => async () => 'allow',
}));
jest.mock('~/server/services/tenantChoices', () => {
  /** A tool `hinted` reads only when the head says its server declared that it does. */
  const said = (server, tools) => {
    const { reads = [], prepares = [], judged = [], denied = [], hinted = [], writeOnly } = server;
    const { about } = server;
    const listed = tools.map(({ name }) => name);
    const of = (list) => list.filter((name) => listed.includes(name));
    const declared = tools.filter((tool) => tool.readOnly && hinted.includes(tool.name));
    const read = [...of(reads), ...declared.map(({ name }) => name)];
    return {
      reads: read,
      prepares: [...read, ...of(prepares)],
      judged: of(judged),
      denied: of(denied),
      writeOnly,
      about,
    };
  };
  return {
    fetchAgentConnectorTools: async (_user, asked) =>
      Object.fromEntries(
        Object.entries(asked)
          .filter(([server]) => mockSettings[server])
          .map(([server, tools]) => [server, said(mockSettings[server], tools)]),
      ),
    /*
     * A call that empties something is no preparing, one that opens something (`full`) no read either, and an argument no
     * list of the catalog names is refused; `agent-connectors.test.mjs` holds which calls are.
     */
    fetchAgentCall: async (user, { server, tool, args, readOnly, level }) => {
      mockAsked.push({ user, tool, level });
      if (!mockSettings[server]) {
        return null;
      }
      const lists = said(mockSettings[server], [{ name: tool, readOnly }]);
      const open = level === 'read' ? lists.reads : lists.prepares;
      return open.includes(tool) && !args.empty && !args.full && !('intent' in args);
    },
  };
});
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  /* The two wirings are read from what they hand to the library. */
  createMCPAppsController: (deps) => deps,
  createScheduleMCPPreflight: (deps) => deps,
}));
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
const { buildHITLRunWiring, createMCPAppBindingCodec, recordToolHints } = require('@librechat/api');
const { installationWork, runAsPerson } = require('@librechat/data-schemas');
const { asRun } = require('../ownAgents');
const { loadAgentTools, loadToolsForExecution } = require('../ToolService');
const {
  registerOwnAgentRefusal,
  lostMetadata,
  noteUnasked,
  ranMetadata,
} = require('../ownAgentLevels');
const { GenerationJobManager } = jest.requireMock('@librechat/api');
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
 * `crm` has a tool of every kind: a read, a change that runs without a card, one that asks, one nobody sorted and one every
 * voice denies. `wiki` runs everything without a card, what nobody classified (`sync`) included, and its read is one its
 * server declares. `board` offers nothing but a tool nobody classified.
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
  prepare: ['add_note_mcp_crm', 'get_record_mcp_crm', 'search_mcp_wiki', 'tidy_mcp_wiki'],
  write: [
    'add_note_mcp_crm',
    'get_record_mcp_crm',
    'mystery_mcp_crm',
    'search_mcp_wiki',
    'send_mail_mcp_crm',
    'sync_mcp_wiki',
    'tidy_mcp_wiki',
  ],
};
const WIKI_URL = 'http://wiki.test/mcp';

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
    wiki: { title: 'Team wiki', url: WIKI_URL },
    board: { title: 'Board' },
    memory: { title: 'Memory' },
  };
  Object.assign(mockTools, {
    crm: catalog('crm', ['get_record', 'add_note', 'send_mail', 'mystery', 'wipe']),
    wiki: catalog('wiki', ['search', 'sync', 'tidy']),
    board: catalog('board', ['move_card']),
    memory: catalog('memory', ['recall']),
  });
  mockSettings = {
    crm: { reads: ['get_record'], prepares: ['add_note'], judged: ['add_note'], denied: ['wipe'] },
    wiki: { hinted: ['search'], prepares: ['tidy'] },
    board: {},
  };
  recordToolHints('wiki', WIKI_URL, [{ name: 'search', annotations: { readOnlyHint: true } }]);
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
  'tidy_mcp_wiki',
  'wipe_mcp_crm',
];
const WIKI = ['search_mcp_wiki', 'sync_mcp_wiki', 'tidy_mcp_wiki'];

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
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual(WIKI);

    await agents.deleteAgent(ada, record.id);
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual([]);
  });

  it('offers and runs nothing of a connector Settings does not answer for, and says it was not checked', async () => {
    await synced();
    const record = await saved(both('write'));
    const agent = await compiled(record);
    const { toolRegistry } = await definitions(agent);
    mockSettings = { wiki: mockSettings.wiki };

    const req = turn({ _isScheduledFire: true });
    const given = await definitions(agent, req);
    expect(connectorNames(given.names)).toEqual(WIKI);
    expect((await execute(agent, EVERY, { toolRegistry })).ran).toEqual(WIKI);
    expect(given.dynamicToolContextMap.own_agent_unchecked).toContain('Sales CRM');
    expect(lostMetadata(req, [])).toEqual({
      servers: ['crm'],
      notices: ['Sales CRM could not be checked just now. Scout goes on without it.'],
    });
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
    expect(connectorNames((await definitions(await compiled(record))).names)).toEqual(WIKI);
  });

  it('goes on, without listing it again, when a level lets nothing of its only connector through', async () => {
    await synced([]);
    const record = await saved([{ server: 'board', level: 'read' }]);
    const given = await definitions(await compiled(record));
    expect(given.names).toEqual([]);
    expect(mockReinit).not.toHaveBeenCalled();
  });
});

describe('a call its level does not let through', () => {
  const askPolicy = {
    ...POLICY,
    allow: [...POLICY.allow, '*_mcp_a_mcp_b', '*_mcp_b'],
    ask: [...POLICY.ask, 'post_mcp_a_mcp_b'],
    askCalls: [{ tool: key('add_note', 'crm'), when: [{ argument: 'public', oneOf: ['true'] }] }],
    readCalls: [{ tool: key('call', 'wiki'), when: [{ argument: 'method', oneOf: ['GET'] }] }],
  };
  /** The hooks of one run: what they answer of a call, with the reason. */
  const runOf = (record, context = {}) => {
    const wiring = buildHITLRunWiring(askPolicy, {
      userId: ada.id,
      userEmail: ada.email,
      appConfig: { mcpConfig: mockConfigs, endpoints: { agents: { toolApproval: askPolicy } } },
      ...context,
    });
    return (toolName, toolInput = {}, agentId = `agent_own_${record.id}`) =>
      executeHooks({
        registry: wiring.hooks,
        matchQuery: toolName,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run',
          executingAgentId: agentId,
          toolName,
          toolInput,
          toolUseId: 'call',
        },
      });
  };
  const decide = async (record, ...call) => (await runOf(record)(...call)).decision;

  it('is refused below write, card or no card, by name and by its arguments', async () => {
    await synced();
    const record = await saved(both('prepare'));
    const plain = { public: 'false' };
    expect(await decide(record, 'add_note_mcp_crm', plain)).toBe('allow');
    /* Asks by its arguments, and empties something by them with no card at all. */
    expect(await decide(record, 'add_note_mcp_crm', { public: 'true' })).toBe('deny');
    expect(await decide(record, 'add_note_mcp_crm', { ...plain, empty: true })).toBe('deny');
    expect(await decide(record, 'send_mail_mcp_crm')).toBe('deny');

    await setLevel(record, 'write');
    expect(await decide(record, 'add_note_mcp_crm', { ...plain, empty: true })).toBe('allow');
    expect(await decide(record, 'add_note_mcp_crm', { public: 'true' })).toBe('ask');
    expect(await decide(record, 'send_mail_mcp_crm')).toBe('ask');
  });

  it('lets through the calls that read by their arguments, without asking Settings', async () => {
    await synced();
    const record = await saved(both('prepare'));
    mockSettings = {};
    expect(await decide(record, 'call_mcp_wiki', { method: 'GET' })).toBe('allow');
    expect(await decide(record, 'call_mcp_wiki', { method: 'DELETE' })).toBe('deny');
    expect(await decide(record, 'mystery_mcp_crm')).toBe('deny');
  });

  it('does not ask Settings again of a call its arguments decide nothing about', async () => {
    await synced();
    const record = await saved(both('prepare'));
    await definitions(await compiled(record));
    mockAsked = [];
    expect(await decide(record, 'get_record_mcp_crm')).toBe('allow');
    expect(await decide(record, 'tidy_mcp_wiki')).toBe('allow');
    expect(mockAsked).toEqual([]);
    await decide(record, 'add_note_mcp_crm', { public: 'false' });
    expect(mockAsked.map(({ tool, level }) => [tool, level])).toEqual([['add_note', 'prepare']]);
  });

  it('judges the arguments of a read too, at read', async () => {
    mockSettings.crm.judged = ['add_note', 'get_record'];
    await synced();
    const record = await saved(both('read'));
    await definitions(await compiled(record));
    expect(await decide(record, 'get_record_mcp_crm')).toBe('allow');
    expect(await decide(record, 'get_record_mcp_crm', { full: true })).toBe('deny');
  });

  it('says so when nobody could be asked, to the model and the person, and waits for it once', async () => {
    await synced();
    const record = await saved(both('prepare'));
    await definitions(await compiled(record));
    mockSettings = {};
    mockAsked = [];
    const req = turn();
    const call = runOf(record, {
      noteUnasked: (...about) => noteUnasked(req, ...about),
    });
    const refused = await call('add_note_mcp_crm', { public: 'false' });
    expect(refused.decision).toBe('deny');
    expect(refused.reason).toContain('could not be checked');
    expect((await call('add_note_mcp_crm', { public: 'false' })).decision).toBe('deny');
    expect(mockAsked).toHaveLength(1);
    expect(lostMetadata(req, [])).toEqual({
      servers: [],
      notices: ['Sales CRM could not be checked just now, so Scout did not make one of its calls.'],
    });
  });

  describe('under `describeIntent`', () => {
    it('is judged without the label the model wrote for the call', async () => {
      await synced();
      const record = await saved(both('prepare'));
      const labelled = { public: 'false', intent: 'Adding a note to the record' };
      expect(await decide(record, 'add_note_mcp_crm', labelled)).toBe('allow');
      expect(await decide(record, 'add_note_mcp_crm', { ...labelled, empty: true })).toBe('deny');
    });
  });

  it('is judged on the connector with the longest name that ends it', async () => {
    mockConfigs.b = { title: 'B' };
    mockConfigs.a_mcp_b = { title: 'A' };
    process.env.TENANT_ACCESS = access(['b', 'a_mcp_b']);
    await synced();
    const record = await saved([
      { server: 'b', level: 'write' },
      { server: 'a_mcp_b', level: 'prepare' },
    ]);
    expect(await decide(record, 'post_mcp_a_mcp_b')).toBe('deny');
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
    expect(await decide(record, 'send_mail_mcp_crm', {}, 'agent_first')).toBe('ask');
  });
});

describe('a view of an MCP App the agent made', () => {
  const codec = createMCPAppBindingCodec('secret');
  const subject = {
    userId: ada.id,
    serverName: 'crm',
    connectionTarget: {
      connectionOwner: 'operator',
      serverConfig: { type: 'sse', url: 'https://crm.test/sse' },
    },
    runtimeTarget: { type: 'sse', url: 'https://crm.test/sse' },
  };
  const { authorizeAppTool } = require('~/server/controllers/mcpApps');
  const may = (agentId, tool, args = {}) =>
    authorizeAppTool(
      turn({ body: { serverBinding: codec.create({ ...subject, agentId }) } }),
      'crm',
      tool,
      args,
    );
  const tools = ['get_record', 'add_note', 'mystery', 'wipe'];
  const allowedOf = async (agentId) => {
    const answers = await Promise.all(tools.map((tool) => may(agentId, tool)));
    return tools.filter((_tool, at) => answers[at]);
  };

  it('calls at the level of the agent, read at that moment, and never what every voice denies', async () => {
    await synced();
    const record = await saved(both('read'));
    const agentId = `agent_own_${record.id}`;
    expect(await allowedOf(agentId)).toEqual(['get_record']);
    await setLevel(record, 'prepare');
    expect(await allowedOf(agentId)).toEqual(['get_record', 'add_note']);
    expect(await may(agentId, 'add_note', { empty: true })).toBe(false);
    await setLevel(record, 'write');
    expect(await allowedOf(agentId)).toEqual(['get_record', 'add_note', 'mystery']);
    process.env.TENANT_ACCESS = access(['wiki']);
    expect(await allowedOf(agentId)).toEqual([]);
  });

  it('judges the arguments of a read at read', async () => {
    mockSettings.crm.judged = ['get_record'];
    await synced();
    const record = await saved(both('read'));
    const agentId = `agent_own_${record.id}`;
    expect(await may(agentId, 'get_record')).toBe(true);
    expect(await may(agentId, 'get_record', { full: true })).toBe(false);
  });

  it('runs nothing once the agent is gone, and leaves any other view as it was', async () => {
    await synced();
    const record = await saved(both('write'));
    await agents.deleteAgent(ada, record.id);
    expect(await allowedOf(`agent_own_${record.id}`)).toEqual([]);
    expect(await allowedOf(undefined)).toEqual(tools);
  });
});

describe('what the options say of a level', () => {
  const offered = async (config = turn().config) =>
    Object.fromEntries((await agents.optionsFor(ada, config)).connectors.map((c) => [c.server, c]));

  it('keeps reads and prepares apart from everything where a rule is on the arguments', async () => {
    await synced();
    mockSettings.wiki = { reads: ['search'], prepares: ['sync', 'tidy'] };
    expect((await offered()).wiki.missing).toEqual({ prepare: 'same_as_write' });
    const config = turn().config;
    config.endpoints.agents.toolApproval = {
      ...POLICY,
      askCalls: [{ tool: key('sync', 'wiki'), when: [{ argument: 'public', oneOf: ['true'] }] }],
    };
    expect((await offered(config)).wiki.levels).toEqual(['read', 'prepare', 'write']);
    expect((await offered()).board.missing).toEqual({
      read: 'nothing_read_only',
      prepare: 'nothing_prepares',
    });
  });
});

describe('a lost connector', () => {
  const gone = 'non è più disponibile. Scout va avanti senza.';
  const again = 'va ricollegato. Scout intanto va avanti senza.';
  const losses = [
    ['the role no longer includes', () => (process.env.TENANT_ACCESS = access(['wiki'])), gone],
    ['the installation removed', () => delete mockConfigs.crm, gone],
    [
      'whose account was disconnected',
      () => (mockConfigs.crm.customUserVars = { TOKEN: { title: 'Token' } }),
      again,
    ],
    [
      'whose sign-in expired',
      () => {
        mockConfigs.crm.requiresOAuth = true;
        mockExpired.add('crm');
      },
      again,
    ],
  ];

  it.each(losses)(
    'one %s is skipped, refused mid-turn, told once to the model, and back when it is',
    async (_what, lose, line) => {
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
      const told = line === gone ? /are gone:/g : /are signed out:/g;
      expect(agent.additional_instructions.match(told)).toHaveLength(1);
      /* Nobody reconnects what is gone, and what is signed out has a place to sign in again. */
      expect(agent.additional_instructions).toContain(
        line === gone ? 'never tell them to connect, reconnect or sign in' : '(/connections)',
      );
      expect(agent.additional_instructions).not.toContain(
        line === gone ? '(/connections)' : 'never tell them to connect',
      );
      const label = mockConfigs.crm ? 'Sales CRM' : 'crm';
      expect(lostMetadata(req, [])).toEqual({
        servers: ['crm'],
        notices: [`${label} ${line}`],
      });

      process.env.TENANT_ACCESS = whole.access;
      mockConfigs.crm = whole.crm;
      mockExpired.clear();
      const back = await compiled(record);
      expect(back.additional_instructions).toBeUndefined();
      expect(connectorNames((await definitions(back)).names)).toEqual(LEVEL_TOOLS.write);
    },
  );

  it('does not stop a scheduled chat of the agent', async () => {
    await synced();
    const record = await saved(both('write'));
    const agentId = `agent_own_${record.id}`;
    /* As the schedule's own check of the connectors asks it. */
    const { turnedOffServers } = require('~/server/services/Schedules/mcp');
    expect(await turnedOffServers(ada, agentId)).toEqual(new Set());
    process.env.TENANT_ACCESS = access(['wiki']);
    expect(await turnedOffServers(ada, agentId)).toEqual(new Set(['crm']));
    expect(await turnedOffServers(ada, 'agent_first')).toBeUndefined();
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

describe('what the person changed between two turns', () => {
  const chat = '11111111-1111-4111-8111-111111111111';
  const row = (messageId, parentMessageId, isCreatedByUser, metadata) =>
    mongoose.models.Message.create({
      messageId,
      parentMessageId,
      isCreatedByUser,
      metadata,
      conversationId: chat,
      user: ada.id,
    });
  const after = (parentMessageId, extra = {}) =>
    turn({ body: { conversationId: chat, parentMessageId }, ...extra });
  /** One turn after the message `parent`: what its model reads, and the answer saved with what it ran with. */
  async function answered(record, parent, id) {
    const req = after(parent);
    const agent = await compiled(record, req);
    await row(`${id}-q`, parent, true);
    await row(id, `${id}-q`, false, { ownConnectors: ranMetadata(req) });
    return agent.additional_instructions;
  }
  const none = '00000000-0000-0000-0000-000000000000';

  beforeEach(() => mongoose.models.Message.deleteMany({}));
  afterEach(() => jest.restoreAllMocks());

  it('tells the model once of a level lowered, then of one raised', async () => {
    await synced();
    const record = await saved(both('write'));
    expect(await answered(record, none, 'a1')).toBeUndefined();

    await setLevel(record, 'read');
    const lowered = await answered(record, 'a1', 'a2');
    expect(lowered).toContain('the person you work for changed');
    expect(lowered).toContain(
      'Sales CRM: before you could read and make changes, sending included, asking first where it asks; now you can only read.',
    );
    expect(lowered).toContain('do not send them to an administrator or to connect');
    expect(await answered(record, 'a2', 'a3')).toBeUndefined();

    await setLevel(record, 'prepare');
    expect(await answered(record, 'a3', 'a4')).toContain(
      'Team wiki: before you could only read; now you can read and make drafts.',
    );
  });

  it('tells of a connector the person took off, and again to a regenerated answer', async () => {
    await synced();
    const record = await saved(both('write'));
    await answered(record, none, 'a1');
    await db.updatePersonAgent(ada.id, record.id, {
      ...record,
      connectors: [{ server: 'crm', level: 'write' }],
    });
    const told = 'Team wiki: before you could read and make changes';
    const first = await answered(record, 'a1', 'a2');
    expect(first).toContain(told);
    expect(first).toContain(
      'now you can use none of it, as it is not one of this agent’s services.',
    );
    expect(first).not.toContain('Sales CRM');
    /* Regenerated: the same question is answered after the same answer. */
    expect(await answered(record, 'a1', 'a2-again')).toContain(told);
    /* From the question too, as a continued answer is asked for. */
    expect((await compiled(record, after('a2-again-q'))).additional_instructions).toContain(told);
  });

  it('tells what was changed while a service was signed out once it is back, and no level it never ran at', async () => {
    await synced();
    const record = await saved([{ server: 'wiki', level: 'write' }]);
    await answered(record, none, 'a1');
    /* Signed out; the person adds it anew and then lowers the other: neither was run with. */
    mockConfigs.crm.requiresOAuth = true;
    mockExpired.add('crm');
    mockConfigs.wiki.requiresOAuth = true;
    mockExpired.add('wiki');
    await db.updatePersonAgent(ada.id, record.id, { ...record, connectors: both('write') });
    await answered(record, 'a1', 'a2');
    await setLevel(record, 'read');
    expect(await answered(record, 'a2', 'a3')).not.toContain('Since your last answer');
    mockExpired.clear();
    const back = await answered(record, 'a3', 'a4');
    expect(back).toContain('Team wiki: before you could read and make changes');
    expect(back).toContain('Sales CRM: before you could use none of it');
  });

  it('names no service the person takes off that was gone already', async () => {
    await synced();
    const record = await saved(both('write'));
    await answered(record, none, 'a1');
    process.env.TENANT_ACCESS = access(['wiki']);
    await db.updatePersonAgent(ada.id, record.id, {
      ...record,
      connectors: [{ server: 'wiki', level: 'write' }],
    });
    expect(await answered(record, 'a1', 'a2')).toBeUndefined();
  });

  it('keeps what an added conversation ran with under the agent’s own id', async () => {
    await synced();
    const record = await saved(both('write'));
    const req = turn();
    const document = await installationWork('maintenance', () =>
      db.getAgent({ id: `agent_own_${record.id}` }),
    );
    await asRun(req, { ...document, id: `agent_own_${record.id}____1` });
    expect(Object.keys(ranMetadata(req))).toEqual([`agent_own_${record.id}`]);
  });

  it('neither tells a trial of a change nor keeps what it ran with', async () => {
    await synced();
    await agents.makeDraft(ada, { empty: true });
    const draft = await agents.changeDraft(ada, { name: 'Scout', connectors: both('write') });
    const id = `agent_own_${draft.draft.id}`;
    await row('t-q', none, true);
    await row('t1', 't-q', false, { ownConnectors: { [id]: [{ server: 'crm', level: 'read' }] } });
    const req = after('t1', { ownTrial: { id: draft.draft.id } });
    const agent = await asRun(req, { id });
    expect(agent.additional_instructions).not.toContain('Since your last answer');
    expect(ranMetadata(req)).toBeUndefined();
  });

  it('tells it to a resumed approval, which names no parent of its own', async () => {
    await synced();
    const record = await saved(both('write'));
    await answered(record, none, 'a1');
    await setLevel(record, 'read');
    jest
      .spyOn(GenerationJobManager, 'getJob')
      .mockResolvedValue({ metadata: { userMessage: { parentMessageId: 'a1' } } });
    const req = turn({ body: { conversationId: chat }, resumeReplayed: true });
    const resumed = await compiled(record, req);
    expect(resumed.additional_instructions).toContain('now you can only read.');
    expect(Object.values(ranMetadata(req))[0]).toEqual(both('read'));
  });
});

describe('a connector that offers no preparing', () => {
  const offered = async () =>
    Object.fromEntries(
      (await agents.optionsFor(ada, turn().config)).connectors.map((c) => [c.server, c.missing]),
    );

  it('says it does not know which actions are drafts only for one the product does not know', async () => {
    await synced();
    mockSettings.crm = { reads: ['get_record'] };
    expect((await offered()).crm.prepare).toBe('drafts_untold');
    mockSettings.crm = { reads: ['get_record'], about: 'Look up your customers.' };
    expect((await offered()).crm.prepare).toBe('same_as_read');
  });
});
