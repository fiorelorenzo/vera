/**
 * `present` over the REAL `/agents/chat/resume` controller, with a real Run, the Mongo checkpointer and the
 * generation job manager, as `askUserQuestion.e2e.spec.js` does for a question. What a press may do is the route's and the
 * tool's, never the request's: a button is read against the surface the tool rebuilt from its own checkpointed arguments, a body that
 * names an effect, an approval decision or another action is refused, and a click never resolves a pending approval.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { z } = require('zod');
const { tool } = require('@langchain/core/tools');
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel } = require('@librechat/agents');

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

jest.mock('~/server/cleanup', () => ({ disposeClient: jest.fn() }));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(() => null),
  cleanupMCPRequestContextForReq: jest.fn(),
}));

const {
  GenerationJobManager,
  createStreamServices,
  buildPendingAction,
  buildHITLRunWiring,
  createPresentTool,
  getAgentCheckpointer,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const ResumeAgentController = require('~/server/controllers/agents/resume');

const USER_ID = 'present-e2e-user';
const MONGO_CFG = { type: 'mongo', ttl: 3600 };
const CARD_CALL_ID = 'tc_card_e2e';

let sends = 0;
const sendMail = tool(
  async ({ to }) => {
    sends += 1;
    return `sent to ${to}`;
  },
  { name: 'send_mail', description: 'Send a mail', schema: z.object({ to: z.string() }) },
);

const button = (id, label, event) => [
  { id, component: 'Button', child: `${id}Label`, action: { event } },
  { id: `${id}Label`, component: 'Text', text: label },
];

const surfaceArgs = {
  title: 'Send the report?',
  components: [
    { id: 'root', component: 'Column', children: ['note', 'send', 'no'] },
    { id: 'note', component: 'TextField', label: 'A note', value: '' },
    ...button('send', 'Send it', {
      name: 'call_tool',
      context: { tool: 'send_mail', arguments: { to: 'a@example.test' } },
    }),
    ...button('no', 'Not now', { name: 'dismiss' }),
  ],
};

/** The production shape: the surface tool rides `graphTools` of an event-driven agent. */
async function buildCardRun({ saver, responses, toolCalls, runId }) {
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      agents: [
        {
          agentId: 'agent-card-e2e',
          provider: Providers.OPENAI,
          clientOptions: { model: 'gpt-4o-mini', streaming: true, streamUsage: false },
          instructions: 'You are a helpful assistant.',
          maxContextTokens: 8000,
          toolDefinitions: [{ name: 'send_mail', description: 'host-executed event tool' }],
          graphTools: [createPresentTool(new Set(['send_mail']))],
        },
      ],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    eagerEventToolExecution: { enabled: true, excludeToolNames: ['present'] },
  });
  run.Graph.overrideModel = new FakeChatModel({ responses, toolCalls });
  return run;
}

const runConfig = (conversationId, checkpointNamespace = '') => ({
  runName: 'AgentRun',
  configurable: {
    thread_id: conversationId,
    checkpoint_ns: '',
    [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: checkpointNamespace,
    user_id: USER_ID,
  },
  streamMode: 'values',
  version: 'v2',
});

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

let mongoServer;
let saver;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  __resetCheckpointerForTests();
  saver = await getAgentCheckpointer(MONGO_CFG);
  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
}, 60000);

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(() => {
  sends = 0;
  jest.clearAllMocks();
});

/** A paused card and the app that serves the real resume route over it. */
async function pauseCard(label) {
  const conversationId = `present-e2e-${label}-${Date.now()}`;
  const responseMessageId = `resp-${label}`;
  const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
    initialMetadata: { generationProtocolVersion: 2 },
  });
  const checkpointNamespace = job.metadata.checkpointNamespace;
  const run = await buildCardRun({
    saver,
    responses: ['Let me show you something.'],
    toolCalls: [{ name: 'present', args: surfaceArgs, id: CARD_CALL_ID, type: 'tool_call' }],
    runId: responseMessageId,
  });
  await run.processStream(
    { messages: [new HumanMessage('report')] },
    runConfig(conversationId, checkpointNamespace),
  );
  const interrupt = run.getInterrupt();
  expect(interrupt?.payload?.type).toBe('ask_user_question');
  await GenerationJobManager.updateMetadata(conversationId, {
    endpoint: 'agents',
    agent_id: 'agent-card-e2e',
    responseMessageId,
  });
  const pendingAction = buildPendingAction(interrupt.payload, {
    streamId: conversationId,
    conversationId,
    runId: responseMessageId,
    responseMessageId,
    ttlMs: 60_000,
  });
  expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);

  const outcome = { messages: [] };
  const thinClient = {
    contentParts: [],
    artifactPromises: [],
    conversationId,
    responseMessageId,
    pendingApproval: null,
    async resumeCompletion({ resumeValue, abortController }) {
      const resumed = await buildCardRun({ saver, responses: ['Done.'], runId: responseMessageId });
      await resumed.resume(resumeValue, {
        ...runConfig(conversationId, checkpointNamespace),
        signal: (abortController ?? new AbortController()).signal,
      });
      outcome.messages = resumed.getRunMessages() ?? [];
      this.contentParts.push({ type: 'text', text: 'Done.' });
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
  app.post('/api/agents/chat/resume', (req, res, next) =>
    ResumeAgentController(
      req,
      res,
      next,
      jest.fn(async () => ({ client: thinClient })),
      jest.fn(),
    ),
  );
  const post = (body) =>
    request(app)
      .post('/api/agents/chat/resume')
      .send({
        conversationId,
        actionId: pendingAction.actionId,
        agent_id: 'agent-card-e2e',
        endpoint: 'agents',
        ...body,
      });
  const settled = () =>
    waitFor(async () => {
      const live = await GenerationJobManager.getJob(conversationId);
      return live?.status !== 'requires_action' && live?.status !== 'running';
    });
  const toolResult = () =>
    JSON.parse(
      String(outcome.messages.find((message) => message.getType() === 'tool')?.content ?? 'null'),
    );
  return { conversationId, pendingAction, post, settled, toolResult };
}

describe('present over the real resume route', () => {
  jest.setTimeout(30000);

  test('the surface pauses with its buttons and the press resumes the run with what was pressed; nothing runs', async () => {
    const card = await pauseCard('click');
    const questions = card.pendingAction.payload.questions;
    expect(questions[0]).toMatchObject({
      id: 'card',
      kind: 'present',
      header: 'Send the report?',
    });
    expect(questions[0].options.map((option) => option.value)).toEqual(['send', 'no']);

    const response = await card.post({
      answers: { card: 'send', form: JSON.stringify({ note: 'thanks' }) },
    });
    expect(response.status).toBe(200);
    await card.settled();
    expect(card.toolResult()).toMatchObject({
      pressed: { id: 'send', action: 'call_tool' },
      call: { tool: 'send_mail', arguments: { to: 'a@example.test' } },
      values: { note: 'thanks' },
    });
    expect(sends).toBe(0);
  });

  test('a body that names an effect, an approval decision or the single-answer shape is refused and the surface stays paused', async () => {
    const card = await pauseCard('forged');
    const bodies = [
      { answers: { card: 'send', form: '{}', effect: 'approve' } },
      { decisions: [{ tool_call_id: CARD_CALL_ID, decision: 'approve' }] },
      { answer: 'send' },
      { answers: { card: 'send' } },
    ];
    for (const body of bodies) {
      const response = await card.post(body);
      expect(response.status).toBe(400);
    }
    const job = await GenerationJobManager.getJob(card.conversationId);
    expect(job?.status).toBe('requires_action');
    expect(sends).toBe(0);

    const ok = await card.post({ answers: { card: 'no', form: '{}' } });
    expect(ok.status).toBe(200);
    await card.settled();
    expect(card.toolResult().pressed).toMatchObject({ id: 'no', action: 'dismiss' });
  });

  test('an answer that is not a button of the surface presses nothing, whatever it says', async () => {
    const card = await pauseCard('id');
    const response = await card.post({ answers: { card: 'approve', form: '{}' } });
    expect(response.status).toBe(200);
    await card.settled();
    expect(card.toolResult().pressed).toBeNull();
    expect(sends).toBe(0);
  });
});

describe('a surface press never resolves a pending approval', () => {
  jest.setTimeout(30000);

  test('the body of a click against a paused write is refused and the write stays unrun', async () => {
    const conversationId = `present-e2e-approval-${Date.now()}`;
    const responseMessageId = 'resp-approval';
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const wiring = buildHITLRunWiring({ enabled: true, mode: 'bypass', ask: ['send_mail'] });
    const run = await Run.create({
      runId: responseMessageId,
      graphConfig: {
        type: 'standard',
        llmConfig: {
          provider: Providers.OPENAI,
          model: 'gpt-4o-mini',
          apiKey: 'test-placeholder',
          streaming: true,
          streamUsage: false,
        },
        instructions: 'Use the tools.',
        tools: [sendMail],
        compileOptions: { checkpointer: saver },
      },
      returnContent: true,
      customHandlers: {},
      tokenCounter: (text) => String(text ?? '').length,
      indexTokenCountMap: {},
      humanInTheLoop: wiring.humanInTheLoop,
      hooks: wiring.hooks,
    });
    run.Graph.overrideModel = new FakeChatModel({
      responses: ['Done.'],
      toolCalls: [
        { name: 'send_mail', args: { to: 'a@example.test' }, id: 'tc_send_e2e', type: 'tool_call' },
      ],
    });
    await run.processStream(
      { messages: [new HumanMessage('send it')] },
      runConfig(conversationId, job.metadata.checkpointNamespace),
    );
    const interrupt = run.getInterrupt();
    expect(interrupt?.payload?.type).toBe('tool_approval');
    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-card-e2e',
      responseMessageId,
    });
    const pendingAction = buildPendingAction(interrupt.payload, {
      streamId: conversationId,
      conversationId,
      runId: responseMessageId,
      responseMessageId,
      ttlMs: 60_000,
    });
    expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID };
      req.config = { endpoints: { agents: { checkpointer: MONGO_CFG } }, interfaceConfig: {} };
      next();
    });
    const initializeClient = jest.fn(async () => ({
      client: { contentParts: [], artifactPromises: [] },
    }));
    app.post('/api/agents/chat/resume', (req, res, next) =>
      ResumeAgentController(req, res, next, initializeClient, jest.fn()),
    );
    for (const body of [
      { answers: { card: 'send' } },
      { answer: 'send' },
      { card: { id: 'x', buttonId: 'send' } },
    ]) {
      const response = await request(app)
        .post('/api/agents/chat/resume')
        .send({
          conversationId,
          actionId: pendingAction.actionId,
          agent_id: 'agent-card-e2e',
          endpoint: 'agents',
          ...body,
        });
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(initializeClient).not.toHaveBeenCalled();
    expect((await GenerationJobManager.getJob(conversationId))?.status).toBe('requires_action');
    expect(sends).toBe(0);
  });
});
