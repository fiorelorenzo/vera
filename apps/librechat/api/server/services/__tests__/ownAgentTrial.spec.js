/**
 * The trial of an agent being made (`ownAgentTrial.js`), on the real code end to end: the chat's gate (`ownAgentGate`), the
 * compile (`asRun`), what the model is given (`initializeAgent` over `loadAgentTools`), what runs when it calls (the head's
 * tool handler over `loadToolsForExecution`), and the trial's chat from its first turn to its end. A draft holds every
 * connector at `write` on its sheet: every kind of tool is read or refused. Only the edges are stand-ins: the MCP registry
 * and its tool lists, the tool instances, and what Settings says of each tool.
 */
process.env.VERA_OWN_AGENTS = 'true';
process.env.OPENAI_API_KEY = 'sk-spec';

const { EventEmitter } = require('node:events');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockTools = {};
let mockConfigs = {};
let mockSettings = {};
const mockRan = [];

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
  statusOf: async () => ({ authorizationState: 'authorized' }),
  approvalOf: () => async () => 'allow',
}));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchAgentConnectorTools: async (_user, asked) =>
    Object.fromEntries(
      Object.entries(asked)
        .filter(([server]) => mockSettings[server])
        .map(([server, tools]) => {
          const listed = tools.map(({ name }) => name);
          const of = (list = []) => list.filter((name) => listed.includes(name));
          const { reads, prepares, judged, denied } = mockSettings[server];
          return [
            server,
            {
              reads: of(reads),
              prepares: [...of(reads), ...of(prepares)],
              judged: of(judged),
              denied: of(denied),
            },
          ];
        }),
    ),
  /* A read one argument of which opens something (`full`) is no read. */
  fetchAgentCall: async (_user, { args }) => !args.full,
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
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
  getEndpointsConfig: async () => ({
    agents: { capabilities: ['tools', 'deferred_tools', 'ask_user_question'] },
  }),
  getAppConfig: jest.fn(),
  getCachedTools: async () => null,
  getMCPServerTools: async (_user, server) => mockTools[server] ?? null,
  getLastMCPServerTools: async () => null,
  lastToolLists: { remove: async () => {}, saveHold: async () => {} },
  getMCPToolsCacheGeneration: async () => 0,
  whileMCPToolsCacheGeneration: async (_scope, work) => work(),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: async () => null }));
jest.mock('~/app/clients/tools/util', () => ({
  loadTools: async ({ tools }) => ({
    loadedTools: tools.map((name) => ({
      name,
      mcp: true,
      invoke: async () => {
        mockRan.push(name);
        return 'done';
      },
    })),
  }),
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
const {
  initializeAgent,
  buildHITLRunWiring,
  GenerationJobManager,
  createToolExecuteHandler,
} = require('@librechat/api');
const { installationWork, runAsPerson, tenantStorage } = require('@librechat/data-schemas');
const { asRun } = require('../ownAgents');
const { fillIdentity } = require('../tenantIdentity');
const { IDENTITY_ENV, verifiedClaims } = require('../../../test/identity');
const { ownAgentGate, ownFavorites } = require('../ownAgentDoors');
const { noTrialChat, bindTrial, sweepTrial, trialAllows } = require('../ownAgentTrial');
const { loadAgentTools, loadToolsForExecution } = require('../ToolService');
const { registerOwnAgentRefusal } = require('../ownAgentLevels');
const agents = require('../tenantOwnAgents');
const db = require('~/models');

registerOwnAgentRefusal();

const ada = {
  id: String(new mongoose.Types.ObjectId()),
  email: 'ada@example.com',
  role: 'USER',
};
const bob = {
  id: String(new mongoose.Types.ObjectId()),
  email: 'bob@example.com',
  role: 'USER',
};

const SERVICES = [
  'memory',
  'workspace',
  'skills',
  'artifacts',
  'pages',
  'projects',
  'planning',
  'watch',
  'escalation',
  'dispatch',
  'code',
  'code-reader',
];

/**
 * Every kind of tool, and what a trial answers it. The connectors are on the sheet at `write`, `board` not at all (off).
 * The head drops a server's name in front of a tool's, so both forms are here.
 */
const MCP = {
  read: [
    'get_record_mcp_crm',
    'search_mcp_wiki',
    'recall_mcp_memory',
    'read_mcp_workspace',
    'workspace_list_mcp_workspace',
    'get_skill_mcp_skills',
    'list_artifacts_mcp_artifacts',
    'page_read_mcp_pages',
    'read_project_page_mcp_projects',
    'plan_status_mcp_planning',
    'watch_list_mcp_watch',
    'list_browser_profiles_mcp_escalation',
    'status_mcp_code',
    'repo_read_mcp_code-reader',
  ],
  refused: [
    /* Connectors: what prepares, what asks, what nobody sorted, what is denied, and one that is off. */
    'add_note_mcp_crm',
    'send_mail_mcp_crm',
    'mystery_mcp_crm',
    'wipe_mcp_crm',
    'tidy_mcp_wiki',
    'move_card_mcp_board',
    /* Memory: recall alone. */
    'retain_mcp_memory',
    'reflect_mcp_memory',
    'correct_memory_mcp_memory',
    /* Files, artifacts, pages, projects: nothing written. */
    'write_mcp_workspace',
    'edit_mcp_workspace',
    'delete_mcp_workspace',
    'import_mcp_workspace',
    'save_attachment_mcp_workspace',
    'send_to_chat_mcp_workspace',
    /* The sandbox. */
    'run_mcp_workspace',
    'repo_check_mcp_code-reader',
    'repo_research_mcp_code-reader',
    /* Skills, scheduling, plans, watches, the phone. */
    'write_skill_mcp_skills',
    'delete_skill_mcp_skills',
    'reflect_now_mcp_skills',
    'publish_artifact_mcp_artifacts',
    'close_artifact_mcp_artifacts',
    'page_edit_mcp_pages',
    'write_project_page_mcp_projects',
    'plan_start_mcp_planning',
    'plan_propose_mcp_planning',
    'watch_create_mcp_watch',
    'watch_check_now_mcp_watch',
    'request_handoff_mcp_escalation',
    'request_handoff_mcp_dispatch',
    /* Nobody knows it. */
    'teleport_mcp_workspace',
  ],
};
/** The head's own tools. `create_file` and `edit_file` are what an agent with skills is given to write them. */
const BUILT_IN = {
  read: ['tool_search', 'read_file', 'skill'],
  refused: [
    'create_file',
    'edit_file',
    'execute_code',
    'bash_tool',
    'run_tools_with_code',
    'set_memory',
    'delete_memory',
    'ask_user_question',
    'subagent',
    'check_background_task',
    'web_search',
    'file_search',
    'something_new',
  ],
};

const catalogs = () => {
  const catalogued = {};
  for (const name of [...MCP.read, ...MCP.refused, 'sync_mcp_wiki']) {
    const [tool, server] = name.split('_mcp_');
    catalogued[server] ??= {};
    catalogued[server][name] = {
      type: 'function',
      serverToolName: tool,
      function: { name, description: tool, parameters: { type: 'object', properties: {} } },
    };
  }
  return catalogued;
};

const POLICY = {
  enabled: true,
  mode: 'default',
  allow: ['*_mcp_*'],
  ask: ['send_mail_mcp_crm', 'retain_mcp_memory'],
};

const config = () => ({
  mcpConfig: {},
  endpoints: {
    agents: { toolApproval: POLICY, capabilities: ['tools', 'deferred_tools'] },
  },
});

const response = () => {
  const res = Object.assign(new EventEmitter(), { writableEnded: false });
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const request = (user, body = {}) => ({
  user: { ...user },
  headers: {},
  path: '/',
  body: { endpoint: 'agents', ...body },
  config: config(),
});

/** Runs the chat's gate on a turn: `{ req, status, body, passed }`. The response closes as a sent one does. */
async function gate(user, body) {
  const req = request(user, body);
  const res = response();
  const next = jest.fn();
  await ownAgentGate(req, res, next);
  res.emit('close');
  return {
    req,
    passed: next.mock.calls.length === 1,
    status: res.status.mock.calls[0]?.[0],
    said: res.json.mock.calls[0]?.[0],
  };
}

const turnOn = (user, draft, extra = {}) =>
  gate(user, { agent_id: `agent_own_${draft}`, spec: `own-${draft}`, ...extra });

const SHEET = {
  name: 'Scout',
  connectors: [
    { server: 'crm', level: 'write' },
    { server: 'wiki', level: 'write' },
  ],
};

const trialOf = async (user, fields = SHEET, edit) =>
  runAsPerson(user.id, () => agents.prepareTrial(user, { ...fields, ...(edit && { edit }) }));

const compile = async (req, draft) =>
  asRun(
    req,
    await installationWork('maintenance', () => db.getAgent({ id: `agent_own_${draft}` })),
  );

let initialize = 0;
/** What the model of `agent` is given, as the chat initializes it. */
async function initialized(req, agent) {
  initialize += 1;
  const res = response();
  return runAsPerson(req.user.id, () =>
    initializeAgent(
      {
        req,
        res,
        agent: { ...agent },
        conversationId: `spec-${initialize}`,
        allowedProviders: new Set(['openAI']),
        endpointOption: { endpoint: 'agents' },
        isInitialAgent: true,
        accessibleSkillIds: [],
        skillAuthoringAvailable: true,
        loadTools: ({ agentId, tools, provider, model, tool_options }) =>
          loadAgentTools({
            req,
            res,
            agent: { id: agentId, tools, provider, model, tool_options },
            definitionsOnly: true,
          }),
      },
      {
        getFiles: async () => [],
        getConvoFiles: async () => [],
        updateFilesUsage: async () => [],
        getUserKey: async () => null,
        getUserKeyValues: async () => null,
        getMessages: async () => [],
        getToolFilesByIds: async () => [],
        getUserCodeFiles: async () => [],
        getRoleByName: db.getRoleByName,
        listSkillsByAccess: async () => ({ skills: [], has_more: false }),
        listAlwaysApplySkills: async () => ({ skills: [] }),
      },
    ),
  );
}

/** What each of `names` answers when the model calls it, through the head's handler. */
async function call(req, agent, toolRegistry, names) {
  mockRan.length = 0;
  const res = response();
  const handler = createToolExecuteHandler({
    loadTools: (toolNames) =>
      loadToolsForExecution({
        req,
        res,
        agent,
        toolNames,
        toolRegistry,
        actionsEnabled: false,
      }),
  });
  const results = await runAsPerson(
    req.user.id,
    () =>
      new Promise((resolve, reject) => {
        handler.handle('on_tool_execute', {
          toolCalls: names.map((name, at) => ({ id: `call_${at}`, name, args: {} })),
          agentId: agent.id,
          configurable: { req },
          metadata: {},
          resolve,
          reject,
        });
      }),
  );
  return new Map(names.map((name, at) => [name, JSON.stringify(results[at])]));
}

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await db.seedDefaultRoles();
}, 60000);

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  delete process.env.VERA_OWN_AGENTS;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  jest.restoreAllMocks();
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['crm', 'wiki', 'board'] },
    roles: [],
    serviceServers: Object.fromEntries(SERVICES.map((server) => [server, {}])),
    serverOwners: {},
  });
  Object.assign(mockTools, catalogs());
  mockConfigs = Object.fromEntries(
    ['crm', 'wiki', 'board', ...SERVICES].map((name) => [name, { title: name }]),
  );
  mockSettings = {
    crm: { reads: ['get_record'], prepares: ['add_note'], denied: ['wipe'] },
    wiki: { reads: ['search'], prepares: ['tidy'] },
    board: { reads: [] },
  };
  mockRan.length = 0;
  await Promise.all(
    ['PersonAgent', 'Agent', 'AclEntry', 'User', 'Conversation', 'Message', 'Transaction'].map(
      (name) => mongoose.models[name].deleteMany({}),
    ),
  );
  const admin = await mongoose.models.User.create({ email: 'admin@example.com', role: 'ADMIN' });
  const agent = { author: admin._id, provider: 'openAI', model: 'gpt-4o-mini' };
  await db.createAgent({
    ...agent,
    id: 'agent_base',
    name: 'Base of personal agents',
    category: 'own-base',
    instructions: 'BASE',
    subagents: { enabled: false, allowSelf: false, agent_ids: ['agent_first'] },
  });
  await db.createAgent({
    ...agent,
    id: 'agent_first',
    name: 'Vera',
    instructions: 'FIRST',
    tools: [
      ...Object.keys(catalogs()).flatMap((server) =>
        SERVICES.includes(server) ? Object.keys(catalogs()[server]) : [],
      ),
      'ask_user_question',
    ],
  });
});

describe('what a trial holds and runs', () => {
  it('gives the model only what reads, and runs only that, whatever the sheet says', async () => {
    const { draft } = await trialOf(ada);
    const { req, passed } = await turnOn(ada, draft);
    expect(passed).toBe(true);
    expect(req.body.isTemporary).toBe(true);

    const agent = await compile(req, draft);
    expect(agent.tools).not.toContain('ask_user_question');
    expect(agent.additional_instructions).toContain('This is a trial of this agent');

    const given = await initialized(req, agent);
    const offered = given.toolDefinitions.map((definition) => definition.name);
    expect(offered.filter((name) => name.includes('_mcp_')).sort()).toEqual([...MCP.read].sort());
    expect(offered.filter((name) => BUILT_IN.refused.includes(name))).toEqual([]);
    expect([...given.toolRegistry.keys()].filter((name) => !trialAllows(name))).toEqual([]);

    /* Called all the same, with a registry that holds everything, as a model that guesses a name would. */
    const registry = new Map(
      Object.values(catalogs()).flatMap((server) =>
        Object.entries(server).map(([name, tool]) => [name, { ...tool.function, name }]),
      ),
    );
    const names = [...MCP.read, ...MCP.refused, ...BUILT_IN.read, ...BUILT_IN.refused];
    const answers = await call(req, agent, registry, names);

    expect([...mockRan].sort()).toEqual([...MCP.read].sort());
    for (const name of BUILT_IN.read) {
      expect([name, answers.get(name).includes('This is a trial')]).toEqual([name, false]);
    }
    for (const name of BUILT_IN.refused) {
      expect([name, answers.get(name).includes('This is a trial')]).toEqual([name, true]);
    }
  });

  it('asks nothing of the person: a call that would raise a card is refused', async () => {
    const { draft } = await trialOf(ada);
    const { req } = await turnOn(ada, draft);
    const agent = await compile(req, draft);
    const wiring = buildHITLRunWiring(POLICY, {
      userId: ada.id,
      userEmail: ada.email,
      appConfig: req.config,
    });
    const { decision } = await runAsPerson(ada.id, () =>
      executeHooks({
        registry: wiring.hooks,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run',
          toolName: 'retain_mcp_memory',
          toolInput: {},
          toolUseId: 'call',
          executingAgentId: agent.id,
        },
        matchQuery: 'retain_mcp_memory',
      }),
    );
    expect(decision).toBe('deny');
  });

  it('asks what a read’s arguments do, and refuses one that does more than read', async () => {
    mockSettings.crm.judged = ['get_record'];
    const { draft } = await trialOf(ada);
    const { req } = await turnOn(ada, draft);
    const agent = await compile(req, draft);
    await initialized(req, agent);
    const wiring = buildHITLRunWiring(POLICY, { userId: ada.id, appConfig: req.config });
    const decided = async (toolInput) =>
      (
        await runAsPerson(ada.id, () =>
          executeHooks({
            registry: wiring.hooks,
            input: {
              hook_event_name: 'PreToolUse',
              runId: 'run',
              toolName: 'get_record_mcp_crm',
              toolInput,
              toolUseId: 'call',
              executingAgentId: agent.id,
            },
            matchQuery: 'get_record_mcp_crm',
          }),
        )
      ).decision;
    expect(await decided({ full: true })).toBe('deny');
    expect(await decided({})).not.toBe('deny');
  });

  it('reads the folder of the saved agent it is a draft of, and is itself to every other service', async () => {
    const kept = { ...process.env };
    Object.assign(process.env, IDENTITY_ENV);
    try {
      await agents.makeDraft(ada, { empty: true });
      await agents.changeDraft(ada, { name: 'Ledger' });
      const { agent: saved } = await agents.saveDraft(ada);
      const { draft } = await trialOf(ada, { name: 'Ledger' }, saved.id);
      const { req } = await turnOn(ada, draft);
      await compile(req, draft);
      const told = (aud) =>
        verifiedClaims(
          fillIdentity(`{{VERA_IDENTITY:${aud}}}`, req.user, { agentId: `agent_own_${draft}` }),
        ).voice;
      expect(told('workspace')).toBe(`own-${saved.id}`);
      expect(told('projects')).toBe(`own-${draft}`);
    } finally {
      process.env = kept;
    }
  });

  it('runs a draft nowhere but as the trial the gate marked', async () => {
    const { draft } = await trialOf(ada);
    expect(await compile(request(ada), draft)).toBeNull();
  });

  it('leaves the saved agent as it was until Save', async () => {
    await agents.makeDraft(ada, { empty: true });
    await agents.changeDraft(ada, { name: 'Ledger', instructions: 'Saved words.' });
    const { agent: saved } = await agents.saveDraft(ada);

    const { draft } = await trialOf(ada, { ...SHEET, instructions: 'Words on trial.' }, saved.id);

    expect(draft).not.toBe(saved.id);
    expect((await db.getPersonAgent(ada.id, saved.id)).instructions).toBe('Saved words.');
    const { req } = await turnOn(ada, draft);
    expect((await compile(req, draft)).instructions).toContain('> Words on trial.');
  });
});

describe('who and where a trial runs', () => {
  it('is nobody’s but the owner’s', async () => {
    const { draft } = await trialOf(ada);
    const stranger = await turnOn(bob, draft);
    expect([stranger.passed, stranger.status, stranger.said.type]).toEqual([
      false,
      404,
      'own_agent_gone',
    ]);
  });

  it.each([
    ['a resumed run', { path: '/resume' }],
    ['a scheduled chat', { _isScheduledFire: true }],
    ['an agent trigger', { _isAgentTrigger: true }],
    ['a chat added beside another', { body: { addedConvo: { agent_id: 'agent_first' } } }],
  ])('refuses %s', async (_what, extra) => {
    const { draft } = await trialOf(ada);
    const req = request(ada, { agent_id: `agent_own_${draft}`, ...extra.body });
    Object.assign(req, { ...extra, body: req.body });
    const res = response();
    const next = jest.fn();
    await ownAgentGate(req, res, next);
    res.emit('close');
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].type).toBe('own_agent_trial_over');
  });

  it('strips what a browser could add to the turn', async () => {
    const { draft } = await trialOf(ada);
    const { req } = await turnOn(ada, draft, {
      isTemporary: false,
      files: [{ file_id: 'f' }],
      ephemeralAgent: { execute_code: true },
      manualSkills: ['x'],
      chatProjectId: 'p',
    });
    expect(req.body).toEqual(
      expect.objectContaining({ isTemporary: true, agent_id: `agent_own_${draft}` }),
    );
    expect(Object.keys(req.body)).not.toEqual(
      expect.arrayContaining(['files', 'ephemeralAgent', 'manualSkills', 'chatProjectId']),
    );
  });

  it('is in no list a schedule or a favourite takes it from', async () => {
    const { draft } = await trialOf(ada);
    expect(await db.findAgentIdentity(`agent_own_${draft}`)).toBeNull();
    const req = request(ada);
    expect(
      await ownFavorites(req, [{ agentId: `agent_own_${draft}` }, { spec: `own-${draft}` }]),
    ).toEqual([]);
  });

  it('lets one of two turns sent together through', async () => {
    const { draft } = await trialOf(ada);
    const first = await turnOn(ada, draft);
    await runAsPerson(ada.id, () => bindTrial(first.req, 'trial-1'));
    jest
      .spyOn(GenerationJobManager, 'getJob')
      .mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 200)));
    const both = await Promise.all([
      turnOn(ada, draft, { conversationId: 'trial-1' }),
      turnOn(ada, draft, { conversationId: 'trial-1' }),
    ]);
    expect(both.map((turn) => turn.passed).sort()).toEqual([false, true]);
  });

  it('holds no lock for a request that was gone before its turn', async () => {
    const { draft } = await trialOf(ada);
    const req = request(ada, { agent_id: `agent_own_${draft}` });
    const res = Object.assign(response(), { closed: true });
    const next = jest.fn();
    await ownAgentGate(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect((await turnOn(ada, draft)).passed).toBe(true);
  });

  it('gives the draft’s chat to one of two turns that started on the same one', async () => {
    const { draft } = await trialOf(ada);
    const first = await turnOn(ada, draft);
    const second = await turnOn(ada, draft);
    expect(await runAsPerson(ada.id, () => bindTrial(first.req, 'one'))).toBe(true);
    expect(await runAsPerson(ada.id, () => bindTrial(second.req, 'two'))).toBe(false);
    expect((await db.getPersonAgentDraft(ada.id)).trial).toBe('one');
  });

  it('answers one turn at a time', async () => {
    const { draft } = await trialOf(ada);
    const first = await turnOn(ada, draft);
    await runAsPerson(ada.id, () => bindTrial(first.req, 'trial-1'));
    jest
      .spyOn(GenerationJobManager, 'getJob')
      .mockImplementation(async (id) =>
        id === 'trial-1' ? { status: 'running', createdAt: 1, metadata: {} } : undefined,
      );

    const second = await turnOn(ada, draft, { conversationId: 'trial-1' });
    expect([second.status, second.said.type]).toEqual([409, 'own_agent_trial_busy']);
  });
});

/** A trial that has said something: its draft, its conversation and the request of its turn. */
async function running(conversationId = '7d444840-9dc0-41d1-b245-5ffdce74fad2') {
  const { draft } = await trialOf(ada);
  const { req } = await turnOn(ada, draft);
  await runAsPerson(ada.id, () => bindTrial(req, conversationId));
  await say(conversationId, draft);
  return { draft, req, conversationId };
}

/** A temporary chat of one message, as a turn writes it. */
async function say(conversationId, draft) {
  await runAsPerson(ada.id, async () => {
    const ctx = {
      userId: ada.id,
      isTemporary: true,
      interfaceConfig: { temporaryChatRetention: 24 },
    };
    await db.saveMessage(ctx, {
      messageId: `${conversationId}-m`,
      conversationId,
      text: 'Hello',
      isCreatedByUser: true,
      sender: 'User',
    });
    await db.saveConvo(ctx, {
      conversationId,
      endpoint: 'agents',
      agent_id: `agent_own_${draft}`,
    });
  });
}

const stored = async (conversationId) =>
  (await mongoose.models.Conversation.countDocuments({ conversationId })) +
  (await mongoose.models.Message.countDocuments({ conversationId }));

describe('the chat of a trial', () => {
  it('is temporary and in no list, and neither forked nor shared', async () => {
    const { conversationId } = await running();
    const listed = await runAsPerson(ada.id, () => db.getConvosByCursor(ada.id));
    expect(listed.conversations).toEqual([]);

    const res = response();
    const next = jest.fn();
    await noTrialChat((req) => req.body.conversationId)(
      request(ada, { conversationId }),
      res,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(next).not.toHaveBeenCalled();
  });

  it('takes no turn but the trial’s', async () => {
    const { conversationId } = await running();
    const other = await gate(ada, { agent_id: 'agent_first', conversationId });
    expect([other.passed, other.status]).toEqual([false, 404]);
  });

  it.each([
    ['Save', async () => agents.saveDraft(ada)],
    ['a discard', async () => agents.discardDraft(ada)],
    ['another draft', async () => agents.makeDraft(ada, { empty: true })],
    ['Start again', async (draft) => agents.discardTrial(ada, draft)],
  ])('is deleted by %s', async (_what, end) => {
    const { draft, conversationId } = await running();
    expect(await stored(conversationId)).toBe(2);

    await runAsPerson(ada.id, () => end(draft));

    expect(await stored(conversationId)).toBe(0);
    const document = await installationWork('maintenance', () =>
      db.getAgent({ id: `agent_own_${draft}` }),
    );
    /* A draft saved as a new agent keeps its document, which is now that agent's. */
    expect(document == null || document.category === 'general').toBe(true);
  });

  it('stays named by the draft when it cannot be deleted, and does not stop a save', async () => {
    const { draft, conversationId } = await running();
    jest.spyOn(db, 'deleteConvos').mockRejectedValue(new Error('down'));

    await expect(runAsPerson(ada.id, () => agents.discardTrial(ada, draft))).rejects.toThrow(
      'down',
    );
    expect((await db.getPersonAgentDraft(ada.id)).trial).toBe(conversationId);

    const { agent } = await runAsPerson(ada.id, () => agents.saveDraft(ada));
    const document = await installationWork('maintenance', () =>
      db.getAgent({ id: `agent_own_${agent.id}` }),
    );
    expect(document.category).toBe('general');
  });

  it('is deleted with the agent its draft edits', async () => {
    await agents.makeDraft(ada, { empty: true });
    await agents.changeDraft(ada, { name: 'Ledger' });
    const { agent } = await agents.saveDraft(ada);
    const { draft } = await trialOf(ada, { name: 'Ledger' }, agent.id);
    const { req } = await turnOn(ada, draft);
    await runAsPerson(ada.id, () => bindTrial(req, 'trial-edit'));
    await say('trial-edit', draft);

    await runAsPerson(ada.id, () => agents.deleteAgent(ada, agent.id));

    expect(await stored('trial-edit')).toBe(0);
  });

  it('is replaced by the next one, the one before deleted', async () => {
    const { draft, conversationId } = await running();
    const next = await turnOn(ada, draft, { conversationId: 'new' });
    expect(await runAsPerson(ada.id, () => bindTrial(next.req, 'trial-2'))).toBe(true);
    expect(await stored(conversationId)).toBe(0);
    const old = await turnOn(ada, draft, { conversationId });
    expect(old.said.type).toBe('own_agent_trial_over');
  });

  it('still names the chat before it when that one cannot be deleted', async () => {
    const { draft, conversationId } = await running();
    const next = await turnOn(ada, draft, { conversationId: 'new' });
    const down = jest.spyOn(db, 'deleteConvos').mockRejectedValueOnce(new Error('down'));
    await expect(runAsPerson(ada.id, () => bindTrial(next.req, 'trial-2'))).rejects.toThrow('down');
    down.mockRestore();
    expect((await db.getPersonAgentDraft(ada.id)).trial).toBe(conversationId);
  });

  it('leaves nothing of an answer kept while Start again was stopping it', async () => {
    const { draft, conversationId } = await running();
    const unbind = db.bindPersonAgentTrial;
    const late = jest.spyOn(db, 'bindPersonAgentTrial').mockImplementationOnce(async (...args) => {
      await say(conversationId, draft);
      return unbind(...args);
    });
    await runAsPerson(ada.id, () => agents.discardTrial(ada, draft));
    late.mockRestore();
    expect(await stored(conversationId)).toBe(0);
  });

  it('keeps a turn running when Save is pressed to reading nothing more, and leaves nothing', async () => {
    const { draft, req, conversationId } = await running();
    const agent = await compile(req, draft);
    const { toolRegistry } = await initialized(req, agent);
    const abort = jest.spyOn(GenerationJobManager, 'abortJob').mockResolvedValue({ success: true });
    jest
      .spyOn(GenerationJobManager, 'getJob')
      .mockResolvedValueOnce({ status: 'running', createdAt: 7, metadata: {} });

    /* The very draft on trial: its id is a saved agent's from here on. */
    const { agent: saved } = await runAsPerson(ada.id, () => agents.saveDraft(ada));
    expect(saved.id).toBe(draft);
    expect(abort).toHaveBeenCalledWith(conversationId, { expectedCreatedAt: 7 });

    await call(req, agent, toolRegistry, [
      'send_mail_mcp_crm',
      'get_record_mcp_crm',
      'write_mcp_workspace',
    ]);
    expect(mockRan).toEqual([]);

    /* What the stopped turn wrote after the save goes too. */
    await say(conversationId, draft);
    await runAsPerson(ada.id, () => sweepTrial(req, conversationId));
    expect(await stored(conversationId)).toBe(0);
  });
});

it('holds nothing of a trial with the feature off', async () => {
  const { draft } = await trialOf(ada);
  process.env.VERA_OWN_AGENTS = 'false';
  try {
    const off = await tenantStorage.run({}, () => turnOn(ada, draft));
    expect(off.passed).toBe(false);
    expect(off.status).toBe(404);
  } finally {
    process.env.VERA_OWN_AGENTS = 'true';
  }
});
