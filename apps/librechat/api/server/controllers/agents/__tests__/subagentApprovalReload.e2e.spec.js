/**
 * A subagent's paused call stays answerable after a reload, and the approvals log counts it as pending.
 *
 * A gated tool called INSIDE a subagent pauses the parent's job (the child's graph is part of the parent's run). A person who reloads the
 * conversation while it waits is given, by the status route the client rebuilds from, the pause with the nested call and the card the
 * head drew for it; the approvals ledger counts that call as pending although nobody has decided it yet; and the one answer the person
 * gives resumes the child where it stopped and takes the call out of the pending count. The run is REAL (`createRun`, the SDK's
 * subagent executor, the durable checkpointer, the job manager, the resume controller, the status route and the ledger route); only the chat
 * models and the tool are scripted, and `waitingCardFor` draws the card exactly as the interrupt handler does.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { HumanMessage } = require('@langchain/core/messages');
const { FakeChatModel, GraphEvents } = require('@librechat/agents');

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAndIncrementPendingRequest: jest.fn(async () => ({ allowed: true })),
  decrementPendingRequest: jest.fn(async () => {}),
}));

/** The decisions the resume route records, kept so the ledger's decided side can be read back. */
const mockDecisions = [];
jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: jest.fn(async (req, message) => message),
  getConvo: jest.fn(async () => null),
  getMessages: jest.fn(async () => []),
  recordApprovalDecisions: jest.fn(async (rows) => {
    mockDecisions.push(...rows);
    return rows.length;
  }),
  settleApprovalOutcome: jest.fn(async () => true),
  listApprovalLedger: jest.fn(async () => ({
    rows: [],
    counts: { all: 0, approved: 0, edited: 0, rejected: 0, answered: 0, pending: 0 },
    nextCursor: null,
    startedAt: null,
  })),
}));

const mockChildHasVoice = { current: true };

/** The lookups the ledger page makes for names: the person, the voice and whether the conversation can be opened. */
const mockFound = (rows) => ({ select: () => ({ lean: async () => rows }) });
jest.mock('~/db/models', () => ({
  User: { find: () => mockFound([{ _id: 'subagent-reload-e2e-user', name: 'Ada' }]) },
  /** The run's voice, and the subagent's own: the log names the one that made the call. A child with no entry falls back to the run's. */
  Agent: {
    find: () =>
      mockFound([
        { id: 'agent-e2e', name: 'Seaview' },
        ...(mockChildHasVoice.current ? [{ id: 'agent_worker', name: 'Harbour' }] : []),
      ]),
  },
  Conversation: { find: () => mockFound([]) },
}));

jest.mock('~/server/cleanup', () => ({
  disposeClient: jest.fn(),
}));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(() => null),
  cleanupMCPRequestContextForReq: jest.fn(),
}));

const USER_ID = 'subagent-reload-e2e-user';
jest.mock('~/server/middleware', () => ({
  uaParser: (_req, _res, next) => next(),
  checkBan: (_req, _res, next) => next(),
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'subagent-reload-e2e-user' };
    next();
  },
  moderateText: (_req, _res, next) => next(),
  messageIpLimiter: (_req, _res, next) => next(),
  configMiddleware: (_req, _res, next) => next(),
  requireTermsAcceptance: (_req, _res, next) => next(),
  loadStreamKeepaliveMs: () => 15_000,
  messageUserLimiter: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/tenantAccess', () => ({
  requireSection: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(async () => false),
}));
jest.mock('~/server/routes/agents/chat', () => require('express').Router());
jest.mock('~/server/routes/agents/v1', () => ({ v1: require('express').Router() }));
jest.mock('~/server/routes/agents/openai', () => require('express').Router());
jest.mock('~/server/routes/agents/responses', () => require('express').Router());
jest.mock('~/server/routes/agents/management', () => require('express').Router());

const {
  GenerationJobManager,
  createStreamServices,
  buildPendingAction,
  getAgentCheckpointer,
  createRun,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  buildToolApprovalExecutionConfig,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const ResumeAgentController = require('~/server/controllers/agents/resume');
const { waitingCardFor } = require('~/server/services/cardComposer');
const agentsRouter = require('~/server/routes/agents');
const approvalsRouter = require('~/server/routes/approvals');

const MONGO_CFG = { type: 'mongo', ttl: 3600 };
/** The tool of a connector server, as the head names it, called by the child. */
const GATED_TOOL = 'CallSiteAPI_mcp_wix-site';
const PARENT_AGENT_ID = 'agent_parent';
const CHILD_AGENT_ID = 'agent_worker';
const CHILD_CONFIG_ID = 'agent_worker:1:fingerprint';
const TASK = 'Read the site pages (approved by the user).';
const PARENT_CALL_ID = 'toolu_parent_subagent';
const CHILD_CALL_ID = 'toolu_child_nested';

/** key -> number of real executions: the side effect the person pays for. */
let executions = new Map();
/** Every message list the child model was invoked with, in order. */
let childModelInputs = [];

const guardedToolDefinition = {
  name: GATED_TOOL,
  description: 'Calls the site API, but requires human approval first.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/** The host-side executor, reached only for a call the approval hook let through. */
const toolExecuteHandler = {
  handle: (_event, data) => {
    data.resolve(
      data.toolCalls.map((call) => {
        executions.set(call.args.path, (executions.get(call.args.path) ?? 0) + 1);
        return { toolCallId: call.id, status: 'success', content: `read:${call.args.path}` };
      }),
    );
  },
};

/** Stateless scripted model: the reply is a function of the conversation it is handed. */
class ScriptedModel extends FakeChatModel {
  constructor(role) {
    super({ responses: [''] });
    this.role = role;
  }

  async *_streamResponseChunks(messages, options, runManager) {
    const toolResults = messages.filter((m) => m._getType() === 'tool').length;
    let text = 'Done.';
    let toolCalls = [];
    if (this.role === 'parent' && toolResults === 0) {
      text = '';
      toolCalls = [
        {
          name: 'subagent',
          args: { description: TASK, subagent_type: CHILD_AGENT_ID },
          id: PARENT_CALL_ID,
          type: 'tool_call',
        },
      ];
    } else if (this.role === 'child') {
      childModelInputs.push(messages.map((m) => ({ type: m._getType(), content: m.content })));
      if (toolResults === 0) {
        text = '';
        toolCalls = [
          { name: GATED_TOOL, args: { path: '/pages' }, id: CHILD_CALL_ID, type: 'tool_call' },
        ];
      }
    }
    const inner = new FakeChatModel({ responses: [text], toolCalls });
    yield* inner._streamResponseChunks(messages, options, runManager);
  }
}

const APP_CONFIG = {
  endpoints: {
    agents: {
      checkpointer: MONGO_CFG,
      toolApproval: { enabled: true, allow: ['subagent'], ask: [GATED_TOOL] },
    },
  },
};

const agentDefaults = {
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'gpt-4o-mini',
  model_parameters: { model: 'gpt-4o-mini', apiKey: 'test-key' },
  maxContextTokens: 100_000,
  toolContextMap: {},
  tools: [],
};

const childAgent = () => ({
  ...agentDefaults,
  id: CHILD_AGENT_ID,
  name: 'Worker',
  instructions: 'You are the worker.',
  toolDefinitions: [guardedToolDefinition],
});

const parentAgent = () => ({
  ...agentDefaults,
  id: PARENT_AGENT_ID,
  name: 'Parent',
  instructions: 'You are the parent.',
  subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD_AGENT_ID] },
  lazySubagentConfigs: [
    {
      ...agentDefaults,
      id: CHILD_AGENT_ID,
      name: 'Worker',
      description: 'Reads the site.',
      configId: CHILD_CONFIG_ID,
      resolve: async () => childAgent(),
    },
  ],
});

/** Build the parent run through the REAL createRun, the way AgentClient does on chat and on resume. */
async function buildRun(conversationId, runId) {
  const run = await createRun({
    agents: [parentAgent()],
    conversationId,
    runId,
    messages: [],
    signal: new AbortController().signal,
    hitlCapable: true,
    appConfig: APP_CONFIG,
    user: { id: USER_ID },
    requestBody: { conversationId },
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler },
  });
  run.Graph.overrideModel = new ScriptedModel('parent');
  run.Graph.setSubagentModelOverride(new ScriptedModel('child'));
  return run;
}

const runConfig = (conversationId, checkpointNamespace, responseMessageId, jobCreatedAt) => ({
  runName: 'AgentRun',
  configurable: {
    thread_id: conversationId,
    checkpoint_ns: '',
    [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: checkpointNamespace,
    ...buildToolApprovalExecutionConfig(responseMessageId, jobCreatedAt),
    user_id: USER_ID,
  },
  streamMode: 'values',
  version: 'v2',
});

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

let mongoServer;
const savedComposer = process.env.TENANT_CARD_COMPOSER;

beforeAll(async () => {
  process.env.TENANT_CARD_COMPOSER = JSON.stringify({ model: 'claude/composer' });
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  __resetCheckpointerForTests();
  await getAgentCheckpointer(MONGO_CFG);

  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
}, 60000);

afterAll(async () => {
  if (savedComposer === undefined) {
    delete process.env.TENANT_CARD_COMPOSER;
  } else {
    process.env.TENANT_CARD_COMPOSER = savedComposer;
  }
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(() => {
  executions = new Map();
  childModelInputs = [];
  mockDecisions.length = 0;
  jest.clearAllMocks();
});

describe('a subagent paused on an approval', () => {
  jest.setTimeout(60000);

  test('is still there after a reload, counts as pending in the approvals log, and one answer resumes the child', async () => {
    const conversationId = `e2e-subagent-reload-${Date.now()}`;
    const responseMessageId = 'resp-subagent-reload';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const { checkpointNamespace } = job.metadata;
    const configFor = () =>
      runConfig(conversationId, checkpointNamespace, responseMessageId, job.createdAt);

    const client = {
      contentParts: [],
      artifactPromises: [],
      conversationId,
      responseMessageId,
      pendingApproval: null,
      lastPendingAction: null,
      resumes: 0,
      async resumeCompletion({ resumeValue, abortController }) {
        const resumed = await buildRun(conversationId, responseMessageId);
        await resumed.resume(resumeValue, {
          ...configFor(),
          signal: (abortController ?? new AbortController()).signal,
        });
        this.lastPendingAction = resumed.getInterrupt?.()?.payload ?? null;
        this.resumes += 1;
        return resumed;
      },
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID };
      req.config = { endpoints: { agents: { checkpointer: MONGO_CFG } }, interfaceConfig: {} };
      next();
    });
    const initializeClient = jest.fn(async () => ({ client }));
    app.post('/api/agents/chat/resume', (req, res, next) =>
      ResumeAgentController(req, res, next, initializeClient, jest.fn()),
    );
    app.use('/api/agents', agentsRouter);
    app.use('/api/approvals', approvalsRouter);
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));

    // --- The child gates its call: the parent's job pauses with the card the head draws for it. ---
    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream(
      { messages: [new HumanMessage('delegate to the worker')] },
      configFor(),
    );
    const interrupt = run.getInterrupt();
    expect(interrupt?.payload?.type).toBe('tool_approval');
    expect(interrupt.payload.action_requests.map((r) => r.tool_call_id)).toEqual([CHILD_CALL_ID]);
    expect(executions.size).toBe(0);

    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    const pendingAction = buildPendingAction(interrupt.payload, {
      streamId: conversationId,
      conversationId,
      runId: responseMessageId,
      responseMessageId,
      ttlMs: 60_000,
    });
    const waiting = waitingCardFor({ payload: interrupt.payload, language: 'en' });
    expect(waiting).not.toBeNull();
    pendingAction.card = waiting.card;
    pendingAction.cardBinding = waiting.binding;
    expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);

    // --- The person reloads: the status route the client rebuilds from still holds the pause, the nested call and its card. ---
    const status = await request(app).get(`/api/agents/chat/status/${conversationId}`);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ active: true, status: 'requires_action' });
    const shown = status.body.pendingAction;
    expect(shown.actionId).toBe(pendingAction.actionId);
    expect(shown.payload.action_requests.map((r) => [r.tool_call_id, r.name])).toEqual([
      [CHILD_CALL_ID, GATED_TOOL],
    ]);
    expect(shown.card).toMatchObject({ toolCallId: CHILD_CALL_ID, status: 'composing' });
    expect(shown.card.buttons.map((b) => b.effect)).toEqual(['approve', 'decline']);
    /** What a click on the card means is the server's alone. */
    expect(shown).not.toHaveProperty('cardBinding');

    // --- The approvals log counts the call as pending, with nothing decided yet. ---
    const waitingLog = await request(app).get('/api/approvals/ledger');
    expect(waitingLog.status).toBe(200);
    expect(waitingLog.body.counts).toMatchObject({ pending: 1, all: 1 });
    expect(waitingLog.body.rows).toEqual([
      expect.objectContaining({
        id: `waiting:${pendingAction.actionId}:${CHILD_CALL_ID}`,
        tool: 'CallSiteAPI',
        server: 'wix-site',
        decision: null,
        state: 'pending',
        waiting: true,
        /** The voice that made the call, not the chat voice that delegated to it. */
        voice: 'Harbour',
        conversation: { id: conversationId, exists: true },
      }),
    ]);
    expect(JSON.stringify(waitingLog.body)).not.toContain('/pages');

    /** A subagent that is no voice of its own leaves the row with the run's voice, never with none. */
    mockChildHasVoice.current = false;
    const unnamedLog = await request(app).get('/api/approvals/ledger');
    expect(unnamedLog.body.rows[0].voice).toBe('Seaview');
    mockChildHasVoice.current = true;

    // --- One answer on that card resumes the child where it stopped; the call is no longer waiting. ---
    const answered = await request(app)
      .post('/api/agents/chat/resume')
      .send({
        conversationId,
        actionId: pendingAction.actionId,
        agent_id: 'agent-e2e',
        endpoint: 'agents',
        decisions: [{ tool_call_id: CHILD_CALL_ID, decision: 'approve' }],
        card: { id: shown.card.id, buttonId: shown.card.buttons[0].id },
      });
    expect(answered.status).toBe(200);
    expect(answered.body.status).toBe('resuming');
    await waitFor(() => client.resumes > 0);

    expect(Object.fromEntries(executions)).toEqual({ '/pages': 1 });
    /** The child continued from its checkpoint: it saw its task once and the tool's result once. */
    expect(childModelInputs.map((input) => input.filter((m) => m.type === 'tool').length)).toEqual([
      0, 1,
    ]);
    expect(mockDecisions.map((row) => [row.toolCallId, row.decision, row.server])).toEqual([
      [CHILD_CALL_ID, 'approve', 'wix-site'],
    ]);

    const settled = await request(app).get('/api/approvals/ledger');
    expect(settled.body.counts.pending).toBe(0);
    expect(settled.body.rows).toEqual([]);
    const after = await request(app).get(`/api/agents/chat/status/${conversationId}`);
    expect(after.body.pendingAction).toBeUndefined();
  });
});
