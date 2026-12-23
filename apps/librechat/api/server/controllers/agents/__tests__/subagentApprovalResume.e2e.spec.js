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
const sharp = require('sharp');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { HumanMessage } = require('@langchain/core/messages');
const { Constants } = require('librechat-data-provider');
const { FakeChatModel, GraphEvents, InMemorySubagentTaskStore } = require('@librechat/agents');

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

/** The rows `saveMessage` writes, read back by `getMessages` like the database would. */
const mockSavedMessages = new Map();
jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: jest.fn(async (_req, message) => {
    mockSavedMessages.set(
      message.messageId,
      structuredClone({ ...mockSavedMessages.get(message.messageId), ...message }),
    );
    return message;
  }),
  getConvo: jest.fn(async () => null),
  getMessages: jest.fn(async (filter) => {
    const row = mockSavedMessages.get(filter.messageId);
    return row ? [structuredClone(row)] : [];
  }),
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
  LazyMongoSaver,
  getRunSubagentDefinitions,
  AGENT_STATE_NOT_SAVED,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  buildToolApprovalExecutionConfig,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const ResumeAgentController = require('~/server/controllers/agents/resume');
const { getDefaultHandlers } = require('~/server/controllers/agents/callbacks');
const AgentClient = require('~/server/controllers/agents/client');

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

const READ_TOOL = 'read_item';
/** key -> number of real executions: the side effect the user pays for. */
let executions = new Map();
/** Every message list the child model was invoked with, in order. */
let childModelInputs = [];
/** What the child says next, from the number of tool results it has seen. */
let childScript = (toolResults) => {
  if (toolResults === 0) {
    return { text: '', toolCalls: toolCallsFor(FIRST_BATCH) };
  }
  if (toolResults === FIRST_BATCH.length) {
    return { text: '', toolCalls: toolCallsFor(SECOND_BATCH) };
  }
  return { text: 'Done.', toolCalls: [] };
};
/** The ON_SUBAGENT_UPDATE handler of the segment being run: it folds the child's steps into that segment's aggregators. */
let subagentUpdateHandler = null;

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

/** What a read returns beside its text, part of the run state: nothing unless a test sets it. */
let readArtifactBytes = 0;
/** The picture each read returns, when a test sets one. */
let readPicture = null;
/** How many copies of it one read returns. */
let pictureCopies = 1;
/** The child's definition id: an update that changes its prompt changes it. */
let childConfigId = CHILD_CONFIG_ID;
/** The context window of the run's agents. */
let contextTokens = 100_000;

/** Whether the voice and its subagent may ask, and how many subagents the voice starts in its one step. */
let asking = false;
let spawns = 1;
let background = false;
const askDefinitions = () =>
  asking
    ? [
        {
          name: 'ask_user_question',
          description: 'Ask',
          parameters: { type: 'object', properties: {} },
        },
      ]
    : [];

/** The host-side executor. Only reached for calls the approval hook let through. */
const toolExecuteHandler = {
  handle: (_event, data) => {
    data.resolve(
      data.toolCalls.map((call) => {
        executions.set(call.args.key, (executions.get(call.args.key) ?? 0) + 1);
        return {
          toolCallId: call.id,
          status: 'success',
          content: `created:${call.args.key}`,
          ...(call.name === READ_TOOL &&
            readArtifactBytes > 0 && {
              artifact: { content: [{ type: 'text', text: 'x'.repeat(readArtifactBytes) }] },
            }),
          ...(call.name === READ_TOOL &&
            readPicture != null &&
            call.args.key !== 'note' && {
              artifact: {
                content: Array.from({ length: pictureCopies }, () => ({
                  type: 'image_url',
                  image_url: { url: readPicture },
                })),
              },
            }),
        };
      }),
    );
  },
};

const readToolDefinition = {
  name: READ_TOOL,
  description: 'Reads an item.',
  parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
};

const toolCallsFor = (batch) =>
  batch.map(({ id, key }) => ({ name: GATED_TOOL, args: { key }, id, type: 'tool_call' }));
const readCall = (id, key) => ({ name: READ_TOOL, args: { key }, id, type: 'tool_call' });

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
      toolCalls = Array.from({ length: spawns }, (_, at) => ({
        name: 'subagent',
        args: { description: at === 0 ? TASK : `${TASK} again`, subagent_type: CHILD_AGENT_ID },
        id: at === 0 ? PARENT_CALL_ID : `${PARENT_CALL_ID}_${at}`,
        type: 'tool_call',
        ...(background && {
          args: { description: TASK, subagent_type: CHILD_AGENT_ID, run_in_background: true },
        }),
      }));
    } else if (this.role === 'child') {
      childModelInputs.push(messages.map((m) => ({ type: m._getType(), content: m.content })));
      ({ text, toolCalls } = childScript(toolResults, messages));
    }
    const inner = new FakeChatModel({ responses: [text], toolCalls });
    yield* inner._streamResponseChunks(messages, options, runManager);
  }
}

const APP_CONFIG = {
  endpoints: {
    agents: {
      checkpointer: MONGO_CFG,
      toolApproval: { enabled: true, allow: ['subagent', READ_TOOL], ask: [GATED_TOOL] },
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
  maxContextTokens: contextTokens,
  ...overrides,
  id: CHILD_AGENT_ID,
  name: 'Worker',
  instructions: 'You are the worker.',
  toolDefinitions: [guardedToolDefinition, readToolDefinition, ...askDefinitions()],
});

const parentAgent = () => ({
  ...agentDefaults,
  ...overrides,
  id: PARENT_AGENT_ID,
  name: 'Parent',
  instructions: 'You are the parent.',
  toolDefinitions: askDefinitions(),
  subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD_AGENT_ID] },
  lazySubagentConfigs: [
    {
      ...agentDefaults,
      id: CHILD_AGENT_ID,
      name: 'Worker',
      description: 'Creates tickets.',
      configId: childConfigId,
      resolve: async () => childAgent(),
    },
  ],
});

/** Provider settings a test lays over both agents. */
const overrides = {};

/** Build the parent run through the REAL createRun, the way AgentClient does on chat and on resume. */
async function buildRun(conversationId, runId, resumed = {}, scripted = true) {
  const run = await createRun({
    ...resumed,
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
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler,
      [GraphEvents.ON_SUBAGENT_UPDATE]: {
        handle: (event, data, metadata) => subagentUpdateHandler?.handle(event, data, metadata),
      },
    },
  });
  if (scripted) {
    run.Graph.overrideModel = new ScriptedModel('parent');
    run.Graph.setSubagentModelOverride(new ScriptedModel('child'));
  }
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

const defaultChildScript = childScript;

beforeEach(() => {
  executions = new Map();
  childModelInputs = [];
  childScript = defaultChildScript;
  readArtifactBytes = 0;
  readPicture = null;
  pictureCopies = 1;
  contextTokens = 100_000;
  childConfigId = CHILD_CONFIG_ID;
  subagentUpdateHandler = null;
  asking = false;
  spawns = 1;
  background = false;
  mockSavedMessages.clear();
  jest.clearAllMocks();
});

/** Mirrors AgentClient.handleRunInterrupt: persist the pending action and pause the job. */
async function pauseJobOn(conversationId, responseMessageId, interrupt) {
  const pendingAction = buildPendingAction(interrupt.payload, {
    streamId: conversationId,
    conversationId,
    runId: responseMessageId,
    responseMessageId,
    ttlMs: 60_000,
  });
  /** As a chat pauses: behind the persistence barrier, released once the answer is saved. */
  expect(
    await GenerationJobManager.approvals.pause(conversationId, pendingAction, {
      persistencePending: true,
    }),
  ).toBe(true);
  expect(
    await GenerationJobManager.approvals.finishPausePersistence(
      conversationId,
      pendingAction.actionId,
    ),
  ).toBe(true);
  return pendingAction;
}

/** The real resume route, with `client` as the client the controller rebuilds. */
function mountResumeRoute(client) {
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
  return app;
}

/** Approve every call of `action` over the real resume route and wait for the segment. */
async function approveAll(app, client, conversationId, action, payload, timeoutMs) {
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
  await waitFor(() => client.resumes > before, { timeoutMs });
}

/** A picture of random noise: several megabytes that compress as badly as a picture can. */
async function noisePicture() {
  const [width, height] = [1600, 1200];
  const noise = require('crypto').randomBytes(width * height * 3);
  const photo = await sharp(noise, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100 })
    .toBuffer();
  return `data:image/jpeg;base64,${photo.toString('base64')}`;
}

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

    const pauseOn = (interrupt) => pauseJobOn(conversationId, responseMessageId, interrupt);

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

    const app = mountResumeRoute(client);
    const approve = (action, payload) => approveAll(app, client, conversationId, action, payload);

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

  /** A background child's saver dies with it: a pause there would end its task with an error. */
  test('a background subagent that presents something to choose is told to say it in words', async () => {
    asking = true;
    background = true;
    childScript = (toolResults) =>
      toolResults > 0
        ? { text: 'Done.', toolCalls: [] }
        : {
            text: '',
            toolCalls: [
              {
                name: 'present',
                args: {
                  title: 'Which one?',
                  components: [{ id: 'root', component: 'Text', text: 'Two are free.' }],
                  questions: [{ label: 'Day', options: ['Tuesday', 'Thursday'] }],
                },
                id: 'tc_present',
                type: 'tool_call',
              },
            ],
          };
    const conversationId = `e2e-subagent-background-${Date.now()}`;
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const run = await buildRun(conversationId, 'resp-background', {
      subagentTasks: { store: new InMemorySubagentTaskStore(), scopeId: conversationId },
    });
    await run.processStream(
      { messages: [new HumanMessage('delegate')] },
      runConfig(conversationId, job.metadata.checkpointNamespace, 'resp-background', job.createdAt),
    );
    expect(run.getInterrupt()).toBeUndefined();
    await waitFor(() => childModelInputs.some((input) => toolResultCount(input) === 1));
    const told = childModelInputs.find((input) => toolResultCount(input) === 1);
    expect(String(told.find((message) => message.type === 'tool').content)).toContain(
      'cannot stop to ask',
    );
  });

  /** A subagent's question pauses the run it is part of, and its answer is that call's result. */
  test.each([
    ['one subagent', 1],
    ['two subagents at once, asked one after the other', 2],
  ])('the question of %s is answered in the parent run', async (_what, count) => {
    asking = true;
    spawns = count;
    /** Each child asks its own question, told apart by the task it was given. */
    const questionOf = (messages) =>
      messages.some((m) => String(m.content).includes(`${TASK} again`)) ? 'Second?' : 'First?';
    childScript = (toolResults, messages) => {
      if (toolResults > 0) {
        return { text: 'Done.', toolCalls: [] };
      }
      const id = `tc_ask_${childModelInputs.length}`;
      const args = { questions: [{ id: 'which', question: questionOf(messages) }] };
      return { text: '', toolCalls: [{ name: 'ask_user_question', args, id, type: 'tool_call' }] };
    };
    const conversationId = `e2e-subagent-ask-${count}-${Date.now()}`;
    const responseMessageId = `resp-subagent-ask-${count}`;
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const configFor = () =>
      runConfig(conversationId, job.metadata.checkpointNamespace, responseMessageId, job.createdAt);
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
        const next = resumed.getInterrupt?.();
        this.lastPendingAction = next?.payload
          ? await pauseJobOn(conversationId, responseMessageId, next)
          : null;
        this.resumes += 1;
        return resumed;
      },
    };
    const app = mountResumeRoute(client);

    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream({ messages: [new HumanMessage('delegate')] }, configFor());
    const first = run.getInterrupt();
    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    let action = await pauseJobOn(conversationId, responseMessageId, first);

    const asked = [];
    for (let turn = 1; turn <= count; turn++) {
      expect(action.payload.type).toBe('ask_user_question');
      asked.push(action.payload.tool_call_id);
      /** A head started again answers from what was saved, not from what it held. */
      __resetCheckpointerForTests();
      const before = client.resumes;
      const response = await request(app)
        .post('/api/agents/chat/resume')
        .send({
          conversationId,
          actionId: action.actionId,
          agent_id: 'agent-e2e',
          endpoint: 'agents',
          answers: { which: `for ${action.payload.question.question}` },
        });
      expect(response.status).toBe(200);
      await waitFor(() => client.resumes > before);
      action = client.lastPendingAction;
    }

    expect(action).toBeNull();
    expect(new Set(asked).size).toBe(count);
    const answered = childModelInputs.filter((input) => toolResultCount(input) === 1);
    expect(answered).toHaveLength(count);
    /** The child that asked a question is the one that got its answer. */
    for (const input of answered) {
      expect(String(input.find((message) => message.type === 'tool').content)).toContain(
        `for ${questionOf(input)}`,
      );
    }
    /** Each child was started once and continued, never restarted from its task. */
    expect(childModelInputs.map(toolResultCount).sort()).toEqual([
      ...Array(count).fill(0),
      ...Array(count).fill(1),
    ]);
  });

  test('the saved message keeps every step of the child: before the pause, the approved call, after the resume', async () => {
    /** Two reads, a call that waits for the person, then two more reads once it has run. */
    childScript = (toolResults) => {
      switch (toolResults) {
        case 0:
          return { text: 'looking', toolCalls: [readCall('tc_read_1', 'r1')] };
        case 1:
          return { text: '', toolCalls: [readCall('tc_read_2', 'r2')] };
        case 2:
          return { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) };
        case 3:
          return { text: 'after approve', toolCalls: [readCall('tc_read_3', 'r3')] };
        case 4:
          return { text: '', toolCalls: [readCall('tc_read_4', 'r4')] };
        default:
          return { text: 'Done.', toolCalls: [] };
      }
    };
    const conversationId = `e2e-subagent-transcript-${Date.now()}`;
    const responseMessageId = 'resp-subagent-transcript';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const { checkpointNamespace } = job.metadata;
    const configFor = () =>
      runConfig(conversationId, checkpointNamespace, responseMessageId, job.createdAt);

    /** A request's own aggregators, which its ON_SUBAGENT_UPDATE handler folds the child's steps into. */
    const aggregateChildSteps = (buffer) => {
      subagentUpdateHandler = getDefaultHandlers({
        res: { write: jest.fn(), writableEnded: false },
        aggregateContent: jest.fn(),
        toolEndCallback: jest.fn(),
        collectedUsage: [],
        subagentAggregatorsByToolCallId: buffer,
      })[GraphEvents.ON_SUBAGENT_UPDATE];
    };
    /** The parent's content once its `subagent` call is announced: the child's steps attach to it. */
    const parentCall = {
      type: 'tool_call',
      tool_call: {
        id: PARENT_CALL_ID,
        name: Constants.SUBAGENT,
        args: JSON.stringify({ description: TASK, subagent_type: CHILD_AGENT_ID }),
      },
    };
    const childStepsOf = (row) =>
      row.content
        .find((part) => part.type === 'tool_call' && part.tool_call.id === PARENT_CALL_ID)
        .tool_call.subagent_content.map((part) =>
          part.type === 'text'
            ? `text:${part.text}`
            : `${part.tool_call.id}=${part.tool_call.output ?? ''}`,
        );

    // --- Turn 1: the child reads twice, then calls the gated tool and the turn pauses. ---
    const first = {
      contentParts: [parentCall],
      subagentAggregatorsByToolCallId: new Map(),
      finalizeSubagentContent: AgentClient.prototype.finalizeSubagentContent,
    };
    aggregateChildSteps(first.subagentAggregatorsByToolCallId);
    /** The in-memory job store reads the live content of the client, as the head does. */
    GenerationJobManager.setContentParts(conversationId, first.contentParts, job.createdAt);
    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream(
      { messages: [new HumanMessage('delegate to the worker')] },
      configFor(),
    );
    const interrupt = run.getInterrupt();
    expect(interrupt?.payload?.type).toBe('tool_approval');
    expect(requestedIds(interrupt.payload)).toEqual([FIRST_BATCH[0].id]);

    // What the head does at a pause: finish the child's steps onto the call and save the row.
    first.finalizeSubagentContent();
    await require('~/models').saveMessage(
      { userId: USER_ID },
      {
        messageId: responseMessageId,
        conversationId,
        content: first.contentParts,
        unfinished: true,
        user: USER_ID,
      },
    );
    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    const action = await pauseJobOn(conversationId, responseMessageId, interrupt);
    expect(childStepsOf(mockSavedMessages.get(responseMessageId))).toEqual([
      'text:looking',
      'tc_read_1=created:r1',
      'tc_read_2=created:r2',
      `${FIRST_BATCH[0].id}=`,
    ]);

    // --- Turn 2: the person approves; the resumed client is a new one, with aggregators of its own. ---
    const client = {
      contentParts: [],
      artifactPromises: [],
      conversationId,
      responseMessageId,
      pendingApproval: null,
      resumes: 0,
      subagentAggregatorsByToolCallId: new Map(),
      restoreSubagentContent: AgentClient.prototype.restoreSubagentContent,
      finalizeSubagentContent: AgentClient.prototype.finalizeSubagentContent,
      /** Like AgentClient.resumeCompletion: seed, rebuild a REAL run, continue it, finish the child's steps. */
      async resumeCompletion({ resumeValue, abortController, seedContent, pausedContent }) {
        this.contentParts.push(...seedContent);
        aggregateChildSteps(this.subagentAggregatorsByToolCallId);
        this.restoreSubagentContent(pausedContent);
        const resumed = await buildRun(conversationId, responseMessageId);
        await resumed.resume(resumeValue, {
          ...configFor(),
          signal: (abortController ?? new AbortController()).signal,
        });
        expect(resumed.getInterrupt?.()).toBeFalsy();
        this.finalizeSubagentContent();
        this.resumes += 1;
        return resumed;
      },
    };
    await approveAll(mountResumeRoute(client), client, conversationId, action, interrupt.payload);
    await waitFor(() => mockSavedMessages.get(responseMessageId)?.unfinished === false);

    expect(childStepsOf(mockSavedMessages.get(responseMessageId))).toEqual([
      'text:looking',
      'tc_read_1=created:r1',
      'tc_read_2=created:r2',
      `${FIRST_BATCH[0].id}=created:${FIRST_BATCH[0].key}`,
      'text:after approve',
      'tc_read_3=created:r3',
      'tc_read_4=created:r4',
      'text:Done.',
    ]);
  });

  /** A client that resumes with a REAL run and pauses again like the head does. */
  const thinClient = (conversationId, responseMessageId, configFor) => ({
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
      this.lastPendingAction = reInterrupt?.payload
        ? await pauseJobOn(conversationId, responseMessageId, reInterrupt)
        : null;
      this.resumes += 1;
      return resumed;
    },
  });

  test('an approval after the child read more than 15 MB runs the approved call and no earlier tool again', async () => {
    const reads = 7;
    readArtifactBytes = 2.4 * 1024 * 1024;
    childScript = (toolResults) => {
      if (toolResults < reads) {
        return { text: '', toolCalls: [readCall(`tc_big_${toolResults}`, `big-${toolResults}`)] };
      }
      return toolResults === reads
        ? { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) }
        : { text: 'Done.', toolCalls: [] };
    };
    const conversationId = `e2e-subagent-large-${Date.now()}`;
    const responseMessageId = 'resp-subagent-large';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const configFor = () =>
      runConfig(conversationId, job.metadata.checkpointNamespace, responseMessageId, job.createdAt);
    const client = thinClient(conversationId, responseMessageId, configFor);
    const app = mountResumeRoute(client);

    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream({ messages: [new HumanMessage('delegate')] }, configFor());
    const interrupt = run.getInterrupt();
    expect(requestedIds(interrupt.payload)).toEqual([FIRST_BATCH[0].id]);
    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    const action = await pauseJobOn(conversationId, responseMessageId, interrupt);

    await approveAll(app, client, conversationId, action, interrupt.payload, 90_000);

    const once = Array.from({ length: reads }, (_, i) => [`big-${i}`, 1]);
    expect([...executions]).toEqual([...once, ['ticket-0', 1]]);
    expect(client.lastPendingAction).toBeNull();
    expect(childModelInputs.map(toolResultCount)).toEqual(
      Array.from({ length: reads + 2 }, (_, i) => i),
    );
  }, 180_000);

  test('a child whose state cannot be saved is not asked about: the chat says so', async () => {
    const check = LazyMongoSaver.prototype.assertCheckpointWithinLimit;
    const save = jest
      .spyOn(LazyMongoSaver.prototype, 'assertCheckpointWithinLimit')
      .mockImplementation(async function (config, checkpoint, metadata) {
        /** The child's saves fail once it has read something, as in the incident: the SDK does not surface those. */
        const messages = checkpoint.channel_values.messages ?? [];
        if (
          config.configurable.thread_id.startsWith('subagent:') &&
          messages.some((message) => message._getType() === 'tool')
        ) {
          throw new Error('disk full');
        }
        return check.call(this, config, checkpoint, metadata);
      });
    childScript = (toolResults) =>
      toolResults === 0
        ? { text: '', toolCalls: [readCall('tc_unsaved', 'unsaved')] }
        : { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) };
    try {
      const conversationId = `e2e-subagent-unsaved-${Date.now()}`;
      const responseMessageId = 'resp-subagent-unsaved';
      const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
        initialMetadata: { generationProtocolVersion: 2 },
      });
      const run = await buildRun(conversationId, responseMessageId);
      await run
        .processStream(
          { messages: [new HumanMessage('delegate')] },
          runConfig(
            conversationId,
            job.metadata.checkpointNamespace,
            responseMessageId,
            job.createdAt,
          ),
        )
        .catch(() => undefined);
      expect(run.getInterrupt()?.payload?.type).toBe('tool_approval');

      const head = {
        options: { req: { config: APP_CONFIG } },
        contentParts: [],
        conversationId,
      };
      await AgentClient.prototype.handleRunInterrupt.call(head, run, conversationId);

      expect(head.contentParts).toHaveLength(1);
      expect(head.contentParts[0].error).toContain(AGENT_STATE_NOT_SAVED);
      expect((await GenerationJobManager.getJob(conversationId)).status).toBe('running');
      expect([...executions]).toEqual([['unsaved', 1]]);
    } finally {
      save.mockRestore();
    }
  });

  test('six fetched pictures leave the saved state under 1 MB and the model still sees each one', async () => {
    readPicture = await noisePicture();
    contextTokens = 200_000;
    expect(readPicture.length * 6).toBeGreaterThan(15 * 1024 * 1024);
    childScript = (toolResults) =>
      toolResults < 6
        ? { text: '', toolCalls: [readCall(`tc_photo_${toolResults}`, `photo-${toolResults}`)] }
        : { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) };
    const conversationId = `e2e-subagent-pictures-${Date.now()}`;
    const responseMessageId = 'resp-subagent-pictures';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream(
      { messages: [new HumanMessage('delegate')] },
      runConfig(conversationId, job.metadata.checkpointNamespace, responseMessageId, job.createdAt),
    );
    expect(run.getInterrupt()?.payload?.type).toBe('tool_approval');

    /** After each fetch the model was shown that picture, one it can read. */
    for (const input of childModelInputs.slice(1)) {
      const [block] = input
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((part) => part.type === 'image_url')
        .slice(-1);
      const data = Buffer.from(block.image_url.url.split(',')[1], 'base64');
      const meta = await sharp(data).metadata();
      expect([meta.format, meta.width >= 512]).toEqual(['jpeg', true]);
    }
    expect(childModelInputs).toHaveLength(7);

    /** What the next approval resumes from: the newest child checkpoint and its pending writes. */
    const db = mongoose.connection.db;
    const thread = { thread_id: { $regex: '^subagent:' } };
    const [latest] = await db
      .collection('agent_checkpoints')
      .find(thread)
      .sort({ checkpoint_id: -1 })
      .limit(1)
      .toArray();
    const writes = await db
      .collection('agent_checkpoint_writes')
      .find({ thread_id: latest.thread_id, checkpoint_id: latest.checkpoint_id })
      .toArray();
    const saved = [latest, ...writes].reduce(
      (bytes, row) => bytes + mongoose.mongo.BSON.calculateObjectSize(row),
      0,
    );
    console.log(`[LOR-1609] fetched ${readPicture.length * 6} chars, saved state ${saved} bytes`);
    expect(saved).toBeLessThan(1024 * 1024);
  });

  test('several pictures in one result all reach the model, none omitted', async () => {
    readPicture = await noisePicture();
    pictureCopies = 5;
    contextTokens = 200_000;
    childScript = (toolResults) =>
      toolResults === 0
        ? { text: '', toolCalls: [readCall('tc_album', 'album')] }
        : { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) };
    const conversationId = `e2e-subagent-album-${Date.now()}`;
    const responseMessageId = 'resp-subagent-album';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream(
      { messages: [new HumanMessage('delegate')] },
      runConfig(conversationId, job.metadata.checkpointNamespace, responseMessageId, job.createdAt),
    );
    expect(run.getInterrupt()?.payload?.type).toBe('tool_approval');

    const blocks = childModelInputs
      .at(-1)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    expect(blocks.filter((part) => part.type === 'image_url')).toHaveLength(5);
    expect(JSON.stringify(childModelInputs.at(-1))).not.toContain('oversized atomic');
  });

  test('an approval asked before the head was replaced is answered by the new one and the run continues', async () => {
    childScript = (toolResults) =>
      toolResults === 0
        ? { text: '', toolCalls: toolCallsFor([FIRST_BATCH[0]]) }
        : { text: 'Done.', toolCalls: [] };
    const conversationId = `e2e-subagent-restart-${Date.now()}`;
    const responseMessageId = 'resp-subagent-restart';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const { checkpointNamespace } = job.metadata;
    const configFor = () =>
      runConfig(conversationId, checkpointNamespace, responseMessageId, job.createdAt);
    const before = [{ type: 'text', text: 'Working on it.' }];
    GenerationJobManager.setContentParts(conversationId, before, job.createdAt);

    const run = await buildRun(conversationId, responseMessageId);
    await run.processStream({ messages: [new HumanMessage('delegate')] }, configFor());
    const interrupt = run.getInterrupt();
    expect(interrupt?.payload?.type).toBe('tool_approval');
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
    pendingAction.subagentDefinitions = getRunSubagentDefinitions(run);
    expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);

    /** The update: this process goes, a new one starts with a changed voice. */
    await GenerationJobManager.destroy();
    GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
    GenerationJobManager.initialize();
    __resetCheckpointerForTests();
    await getAgentCheckpointer(MONGO_CFG);
    childConfigId = 'agent_worker:2:another-fingerprint';

    expect(await GenerationJobManager.getActiveJobIdsForUser(USER_ID)).toContain(conversationId);
    const state = await GenerationJobManager.getResumeState(conversationId);
    expect(state.aggregatedContent).toEqual(before);

    const client = {
      contentParts: [],
      artifactPromises: [],
      conversationId,
      responseMessageId,
      pendingApproval: null,
      resumes: 0,
      async resumeCompletion({ resumeValue, abortController, subagentDefinitions }) {
        const resumed = await buildRun(conversationId, responseMessageId, { subagentDefinitions });
        await resumed.resume(resumeValue, {
          ...configFor(),
          signal: (abortController ?? new AbortController()).signal,
        });
        this.resumes += 1;
        return resumed;
      },
    };
    await approveAll(
      mountResumeRoute(client),
      client,
      conversationId,
      pendingAction,
      interrupt.payload,
    );

    expect(Object.fromEntries(executions)).toEqual({ 'ticket-0': 1 });
    expect(childModelInputs.map(toolResultCount)).toEqual([0, 1]);
  });
});

/** At the request the provider gets: the call after the answer starts with the paused call's request, byte for byte. */
test('the request after an approval starts with the paused one, so the cache it wrote is read', async () => {
  const http = require('http');
  const sharp = require('sharp');
  const bodies = [];
  const sse = (res, blocks) => {
    const send = (type, data) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('message_start', {
      message: {
        id: `msg_${bodies.length}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    });
    blocks.forEach((block, index) => {
      if (block.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
      } else {
        send('content_block_start', {
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        });
        send('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        });
      }
      send('content_block_stop', { index });
    });
    send('message_delta', {
      delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 5 },
    });
    send('message_stop', {});
    res.end();
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const child = JSON.stringify(body.system).includes('You are the worker');
      const results = body.messages
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((b) => b.type === 'tool_result').length;
      if (child) bodies.push(body);
      if (!child) {
        return sse(
          res,
          results === 0
            ? [
                {
                  type: 'tool_use',
                  id: 'toolu_parent',
                  name: 'subagent',
                  input: { description: TASK, subagent_type: CHILD_AGENT_ID },
                },
              ]
            : [{ type: 'text', text: 'Done.' }],
        );
      }
      if (results === 0) {
        return sse(
          res,
          Array.from({ length: 6 }, (_, i) => ({
            type: 'tool_use',
            id: `toolu_read_${i}`,
            name: READ_TOOL,
            input: { key: `p${i}` },
          })),
        );
      }
      /** The step before the gated call ends in a result of text alone. */
      if (results === 6) {
        return sse(res, [
          { type: 'tool_use', id: 'toolu_note', name: READ_TOOL, input: { key: 'note' } },
        ]);
      }
      if (results === 7) {
        return sse(res, [
          { type: 'tool_use', id: 'toolu_write', name: GATED_TOOL, input: { key: 'w' } },
        ]);
      }
      return sse(res, [{ type: 'text', text: 'Done.' }]);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const raw = Buffer.alloc(1024 * 768 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 251;
  readPicture = `data:image/jpeg;base64,${(
    await sharp(raw, { raw: { width: 1024, height: 768, channels: 3 } })
      .jpeg({ quality: 50 })
      .toBuffer()
  ).toString('base64')}`;
  const anthropic = {
    provider: 'anthropic',
    endpoint: 'anthropic',
    model: 'claude-sonnet-4-5',
    model_parameters: {
      model: 'claude-sonnet-4-5',
      apiKey: 'test-key',
      anthropicApiUrl: url,
      promptCache: true,
    },
    maxContextTokens: 200_000,
  };
  Object.assign(overrides, anthropic);
  const conversationId = 'convo-bodies';
  const responseMessageId = 'response-bodies';
  const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId);
  await GenerationJobManager.updateMetadata(conversationId, {
    userId: USER_ID,
    responseMessageId,
    agent_id: 'agent-e2e',
    endpoint: 'agents',
  });
  const configFor = () => runConfig(conversationId, undefined, responseMessageId, job.createdAt);
  const run = await buildRun(conversationId, responseMessageId, {}, false);
  await run.processStream({ messages: [new HumanMessage('delegate')] }, configFor());
  const interrupt = run.getInterrupt();
  await pauseJobOn(conversationId, responseMessageId, interrupt);
  const resumed = await buildRun(conversationId, responseMessageId, {}, false);
  await resumed.resume(
    { [interrupt.payload.action_requests[0].tool_call_id]: { type: 'approve' } },
    configFor(),
  );
  await new Promise((r) => server.close(r));

  /** The cache marker moves to the tail of each request: everything else of the paused request must be there again as it was. */
  const unmarked = (value) =>
    JSON.stringify(value, (key, field) => (key === 'cache_control' ? undefined : field));
  const [, afterReads, paused, resumedBody] = bodies;
  expect(bodies).toHaveLength(4);
  const pictures = afterReads.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === 'tool_result');
  expect(pictures.map((result) => result.content.map((b) => b.type))).toEqual(
    Array.from({ length: 6 }, () => ['text', 'image']),
  );
  expect(unmarked([resumedBody.tools, resumedBody.system])).toBe(
    unmarked([paused.tools, paused.system]),
  );
  expect(resumedBody.messages.slice(0, paused.messages.length).map(unmarked)).toEqual(
    paused.messages.map(unmarked),
  );
});
