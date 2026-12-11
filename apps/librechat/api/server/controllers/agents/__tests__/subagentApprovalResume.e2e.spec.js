/**
 * Subagent approval-resume e2e.
 *
 * A gated tool call made INSIDE a subagent must continue the child's own checkpoint after the
 * user approves it, however many approval rounds the child needs. Every HITL-specific
 * component is REAL: the run is built by `createRun` (lazy child, approval policy, durable
 * checkpointer), the `@librechat/agents` Run and its subagent executor, the LazyMongoSaver over
 * mongodb-memory-server, the GenerationJobManager, and the `/agents/chat/resume` controller via
 * supertest. Only the chat models are scripted. They decide from the message history, so a
 * child that is restarted from its task message issues its first gated batch again, exactly
 * like the production loop this spec guards against.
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

jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: jest.fn(async (req, message) => message),
  getConvo: jest.fn(async () => null),
  getMessages: jest.fn(async () => []),
}));

jest.mock('~/server/cleanup', () => ({
  disposeClient: jest.fn(),
}));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(() => null),
  cleanupMCPRequestContextForReq: jest.fn(),
}));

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

const USER_ID = 'subagent-resume-e2e-user';
const MONGO_CFG = { type: 'mongo', ttl: 3600 };
const GATED_TOOL = 'guarded_create';
const PARENT_AGENT_ID = 'agent_parent';
const CHILD_AGENT_ID = 'agent_worker';
const CHILD_CONFIG_ID = 'agent_worker:1:fingerprint';
const TASK = 'Create the three tickets (approved by the user).';
const PARENT_CALL_ID = 'toolu_parent_subagent';
/** The child gates a batch of two parallel calls, then, once those ran, a single call. */
const FIRST_BATCH = [
  { id: 'tc_gated_a', key: 'ticket-0' },
  { id: 'tc_gated_b', key: 'ticket-1' },
];
const SECOND_BATCH = [{ id: 'tc_gated_c', key: 'ticket-2' }];

/** key -> number of real executions: the side effect the user pays for. */
let executions = new Map();
/** Every message list the child model was invoked with, in order. */
let childModelInputs = [];

/** Schema-only definition: execution goes through ON_TOOL_EXECUTE, like MCP tools in production. */
const guardedToolDefinition = {
  name: GATED_TOOL,
  description: 'Creates a ticket, but requires human approval first.',
  parameters: {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
  },
};

/** The host-side executor. Only reached for calls the approval hook let through. */
const toolExecuteHandler = {
  handle: (_event, data) => {
    data.resolve(
      data.toolCalls.map((call) => {
        executions.set(call.args.key, (executions.get(call.args.key) ?? 0) + 1);
        return { toolCallId: call.id, status: 'success', content: `created:${call.args.key}` };
      }),
    );
  },
};

const toolCallsFor = (batch) =>
  batch.map(({ id, key }) => ({ name: GATED_TOOL, args: { key }, id, type: 'tool_call' }));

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
        toolCalls = toolCallsFor(FIRST_BATCH);
      } else if (toolResults === FIRST_BATCH.length) {
        text = '';
        toolCalls = toolCallsFor(SECOND_BATCH);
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
      description: 'Creates tickets.',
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

const taskHumanCount = (input) =>
  input.filter((m) => m.type === 'human' && String(m.content).includes(TASK)).length;
const toolResultCount = (input) => input.filter((m) => m.type === 'tool').length;
const requestedIds = (payload) => payload.action_requests.map((r) => r.tool_call_id).sort();

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  __resetCheckpointerForTests();
  await getAgentCheckpointer(MONGO_CFG);

  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
}, 60000);

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(() => {
  executions = new Map();
  childModelInputs = [];
  jest.clearAllMocks();
});

describe('subagent tool approval resume (full wiring)', () => {
  jest.setTimeout(60000);

  test('each approval continues the child from its checkpoint instead of restarting it', async () => {
    const conversationId = `e2e-subagent-${Date.now()}`;
    const responseMessageId = 'resp-subagent-1';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const { checkpointNamespace } = job.metadata;
    const configFor = () =>
      runConfig(conversationId, checkpointNamespace, responseMessageId, job.createdAt);

    /** Mirrors AgentClient.handleRunInterrupt: persist the pending action and pause the job. */
    const pauseOn = async (interrupt) => {
      const pendingAction = buildPendingAction(interrupt.payload, {
        streamId: conversationId,
        conversationId,
        runId: responseMessageId,
        responseMessageId,
        ttlMs: 60_000,
      });
      expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);
      return pendingAction;
    };

    // The thin client rebuilds a REAL run for each resume, like AgentClient.resumeCompletion.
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
        const reInterrupt = resumed.getInterrupt?.();
        this.lastPendingAction = reInterrupt?.payload ? await pauseOn(reInterrupt) : null;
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
    /** Approve every call of `action` over the REAL resume route and wait for the segment. */
    const approve = async (action, payload) => {
      const before = client.resumes;
      const response = await request(app)
        .post('/api/agents/chat/resume')
        .send({
          conversationId,
          actionId: action.actionId,
          agent_id: 'agent-e2e',
          endpoint: 'agents',
          decisions: payload.action_requests.map((r) => ({
            tool_call_id: r.tool_call_id,
            decision: 'approve',
          })),
        });
      expect(response.status).toBe(200);
      expect(response.body.status).toBe('resuming');
      await waitFor(() => client.resumes > before);
    };

    // --- Turn 1: parent -> subagent -> the child gates its first batch -> interrupt. ---
    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream(
      { messages: [new HumanMessage('delegate to the worker')] },
      configFor(),
    );
    const firstInterrupt = run.getInterrupt();
    expect(firstInterrupt?.payload?.type).toBe('tool_approval');
    expect(requestedIds(firstInterrupt.payload)).toEqual(FIRST_BATCH.map((c) => c.id).sort());
    expect(executions.size).toBe(0);

    // Child checkpoints are keyed by the SDK's `subagent:` thread ids.
    const db = mongoose.connection.db;
    const childRows = () =>
      db.collection('agent_checkpoints').countDocuments({ thread_id: { $regex: '^subagent:' } });
    const childRowsWhilePaused = await childRows();

    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    const firstAction = await pauseOn(firstInterrupt);

    // --- Turn 2: approve the first batch. The child must run it once and gate the next call. ---
    await approve(firstAction, firstInterrupt.payload);
    expect(Object.fromEntries(executions)).toEqual({ 'ticket-0': 1, 'ticket-1': 1 });
    expect(client.lastPendingAction).not.toBeNull();
    expect(requestedIds(client.lastPendingAction.payload)).toEqual(SECOND_BATCH.map((c) => c.id));

    // --- Turn 3: approve the second batch. The child finishes and the turn completes. ---
    await approve(client.lastPendingAction, client.lastPendingAction.payload);
    expect(client.lastPendingAction).toBeNull();
    expect(Object.fromEntries(executions)).toEqual({ 'ticket-0': 1, 'ticket-1': 1, 'ticket-2': 1 });

    // The child was started once and only ever continued: every model call saw its task
    // message exactly once, and the calls form the growing transcript of a single execution.
    expect(childModelInputs.map(toolResultCount)).toEqual([0, 2, 3]);
    for (const input of childModelInputs) {
      expect(taskHumanCount(input)).toBe(1);
    }

    // The child's checkpoints were durable while paused and are pruned with the generation.
    expect(childRowsWhilePaused).toBeGreaterThan(0);
    // The pruning clears the two collections one after the other: wait for both, not for the first and read the second.
    const childWrites = () =>
      db
        .collection('agent_checkpoint_writes')
        .countDocuments({ thread_id: { $regex: '^subagent:' } });
    await waitFor(async () => (await childRows()) === 0 && (await childWrites()) === 0);
  });
});
