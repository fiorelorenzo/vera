/**
 * What the model is told after a person answers a tool approval card.
 *
 * On 2026-10-28 a person rejected the card of a gated write (a mail, the group memory) and the
 * conversation's last answer still said the action was waiting on the card, while the approval log
 * said "Rifiutato" and nothing had run. The run did pause and did resume; what the model read after
 * the no was the card's own question text ("... It has not happened yet: approve to let it through
 * ... or reject to stop it"), because a reject with no typed reason carried none and the SDK falls
 * back to the policy's `reason`. The browser card already worded its no itself and was answered
 * correctly (docs/develop/head/browser.md, "The browser card").
 *
 * Everything between the gate and the model is real, as in `hitlCheckpoint.e2e.spec.js`: the
 * `@librechat/agents` Run (a scripted model that records what it is sent), the policy hook built
 * from the same endpoint block the tenant renderer writes (`ask` plus a `reason`), the durable
 * checkpointer, the job manager, and the `/agents/chat/resume` controller over supertest.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { z } = require('zod');
const { tool } = require('@langchain/core/tools');
const { ToolMessage, HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel } = require('@librechat/agents');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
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
  buildHITLRunWiring,
  resolveToolApprovalPolicy,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const ResumeAgentController = require('~/server/controllers/agents/resume');

const USER_ID = 'decision-outcome-user';
const MONGO_CFG = { type: 'mongo', ttl: 3600 };
const GATED_TOOL = 'send_gmail_message_mcp_gws-personal';
const TOOL_CALL_ID = 'tc_send';

/**
 * The card text the tenant renderer writes for a `writeTools` server
 * (`src/render/render-librechat.mjs`, `WRITE_TOOLS_REASON`): one endpoint-level template, `{tool}`
 * filled in by the SDK. It is the text the model read after a no, so the spec keeps it verbatim.
 */
const TENANT_CARD_REASON =
  '`{tool}` is a write action this tenant requires you to approve before it runs. It has not happened yet: approve to let it through, edit the arguments first if they are almost right, or reject to stop it.';

/** What a model must never be left believing after the person answered. */
const STILL_WAITING = /has not happened yet|approve to let it through|reject to stop it/i;

let sends = 0;
let failing = false;
const sendTool = tool(async () => 'Email sent! Message ID: 1a0f1d5c0fd572e4', {
  name: GATED_TOOL,
  description: 'Sends an email.',
  schema: z.object({ to: z.string(), body: z.string() }),
});
sendTool.func = async () => {
  sends += 1;
  if (failing) {
    throw new Error('mail server unreachable');
  }
  return 'Email sent! Message ID: 1a0f1d5c0fd572e4';
};

/** A scripted model that keeps every message list it was sent, one entry per model call. */
class RecordingModel extends FakeChatModel {
  constructor(options, calls) {
    super(options);
    this.calls = calls;
  }

  async *_streamResponseChunks(messages, options, runManager) {
    this.calls.push(messages);
    yield* super._streamResponseChunks(messages, options, runManager);
  }
}

/** A real run with the tenant's approval policy and the durable checkpointer, like `createRun`. */
async function buildRun({ saver, conversationId, responses, toolCalls, runId, calls, edited }) {
  const hitl = buildHITLRunWiring(
    resolveToolApprovalPolicy({
      endpoint: { enabled: true, mode: 'bypass', ask: [GATED_TOOL], reason: TENANT_CARD_REASON },
    }),
    { userId: USER_ID, conversationId, appConfig: {} },
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    edited,
  );
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      llmConfig: {
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
        streaming: true,
        streamUsage: false,
      },
      instructions: 'You are a helpful assistant.',
      tools: [sendTool],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    ...(hitl && { humanInTheLoop: hitl.humanInTheLoop, hooks: hitl.hooks }),
  });
  run.Graph.overrideModel = new RecordingModel({ responses, toolCalls }, calls);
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
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

/** The tool messages the model was sent on a call, newest last. */
const toolMessagesOf = (messages) => messages.filter((message) => message instanceof ToolMessage);

let mongoServer;
let saver;
let counter = 0;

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
  await mongoServer.stop();
});

beforeEach(() => {
  sends = 0;
  failing = false;
  jest.clearAllMocks();
});

/**
 * Turn 1: the model calls the gated send, the policy asks, the run pauses and the pause is
 * published as the card's pending action. Returns what the answer needs.
 */
async function pauseOnGatedWrite() {
  counter += 1;
  const conversationId = `decision-outcome-${Date.now()}-${counter}`;
  const responseMessageId = `resp-${counter}`;
  const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
    initialMetadata: { generationProtocolVersion: 2 },
  });
  const checkpointNamespace = job.metadata.checkpointNamespace;

  const calls = [];
  const run = await buildRun({
    saver,
    conversationId,
    responses: ['I will send it.'],
    toolCalls: [
      {
        name: GATED_TOOL,
        args: { to: 'ada@example.com', body: 'hi' },
        id: TOOL_CALL_ID,
        type: 'tool_call',
      },
    ],
    runId: responseMessageId,
    calls,
  });
  await run.processStream(
    { messages: [new HumanMessage('send ada a mail')] },
    runConfig(conversationId, checkpointNamespace),
  );

  const interrupt = run.getInterrupt();
  await GenerationJobManager.updateMetadata(conversationId, {
    endpoint: 'agents',
    agent_id: 'agent-outcome',
    responseMessageId,
  });
  const pendingAction = interrupt?.payload
    ? buildPendingAction(interrupt.payload, {
        streamId: conversationId,
        conversationId,
        runId: responseMessageId,
        responseMessageId,
        ttlMs: 60_000,
      })
    : undefined;
  if (pendingAction) {
    await GenerationJobManager.approvals.pause(conversationId, pendingAction);
  }
  return {
    conversationId,
    responseMessageId,
    checkpointNamespace,
    interrupt,
    pendingAction,
    callsBeforeAnswer: calls,
  };
}

/**
 * Turn 2: the person's answer goes through the real resume route, which rebuilds a real run from
 * the checkpoint and continues it. Resolves once the continuation has finished, with the message
 * lists the model was sent while it continued.
 */
async function answer(paused, decisions) {
  const calls = [];
  const thinClient = {
    contentParts: [],
    artifactPromises: [],
    conversationId: paused.conversationId,
    responseMessageId: paused.responseMessageId,
    pendingApproval: null,
    async resumeCompletion({ resumeValue, abortController, edited }) {
      const resumed = await buildRun({
        saver,
        conversationId: paused.conversationId,
        responses: ['Here is what happened.'],
        runId: paused.responseMessageId,
        calls,
        edited,
      });
      await resumed.resume(resumeValue, {
        ...runConfig(paused.conversationId, paused.checkpointNamespace),
        signal: (abortController ?? new AbortController()).signal,
      });
      this.contentParts.push({ type: 'text', text: 'Here is what happened.' });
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

  const response = await request(app).post('/api/agents/chat/resume').send({
    conversationId: paused.conversationId,
    actionId: paused.pendingAction.actionId,
    agent_id: 'agent-outcome',
    endpoint: 'agents',
    decisions,
  });
  expect(response.status).toBe(200);
  expect(response.body.status).toBe('resuming');
  await waitFor(async () => {
    const job = await GenerationJobManager.getJob(paused.conversationId);
    return job?.status !== 'requires_action' && job?.status !== 'running';
  });
  return calls;
}

describe('a gated write and the person answering its card', () => {
  jest.setTimeout(30000);

  test('pauses on the card before the model can write anything about it', async () => {
    const paused = await pauseOnGatedWrite();

    expect(paused.interrupt?.payload?.type).toBe('tool_approval');
    expect(paused.interrupt.payload.action_requests.map((r) => r.tool_call_id)).toEqual([
      TOOL_CALL_ID,
    ]);
    expect(sends).toBe(0);
    // One model call so far: the one that asked for the tool. No second call, so no answer that
    // could say the action is waiting, until the person has decided.
    expect(paused.callsBeforeAnswer).toHaveLength(1);
    expect(toolMessagesOf(paused.callsBeforeAnswer[0])).toEqual([]);
    expect((await GenerationJobManager.getJob(paused.conversationId)).status).toBe(
      'requires_action',
    );
  });

  test('a rejected card resumes the run, nothing is sent, and the model is told the person said no', async () => {
    const paused = await pauseOnGatedWrite();

    const calls = await answer(paused, [{ tool_call_id: TOOL_CALL_ID, decision: 'reject' }]);

    expect(sends).toBe(0);
    expect(calls).toHaveLength(1);
    const [declined] = toolMessagesOf(calls[0]);
    expect(declined.tool_call_id).toBe(TOOL_CALL_ID);
    expect(declined.status).toBe('error');
    const text = String(declined.content);
    expect(text).toMatch(/^Blocked: The person answered no to this action in the chat\./);
    expect(text).toContain('did not run');
    expect(text).not.toMatch(STILL_WAITING);
  });

  test('a rejected card keeps what the person typed, after the outcome', async () => {
    const paused = await pauseOnGatedWrite();

    const calls = await answer(paused, [
      {
        tool_call_id: TOOL_CALL_ID,
        decision: 'reject',
        reason: 'wrong address, use ada@work.test',
      },
    ]);

    expect(sends).toBe(0);
    const [declined] = toolMessagesOf(calls[0]);
    const text = String(declined.content);
    expect(text).toMatch(/^Blocked: The person answered no to this action in the chat\./);
    expect(text).toContain('did not run');
    expect(text).toContain('wrong address, use ada@work.test');
    expect(text).not.toMatch(STILL_WAITING);
  });

  test('an approved card resumes the run, sends once, and the model is given the real result', async () => {
    const paused = await pauseOnGatedWrite();

    const calls = await answer(paused, [{ tool_call_id: TOOL_CALL_ID, decision: 'approve' }]);

    expect(sends).toBe(1);
    expect(calls).toHaveLength(1);
    const [result] = toolMessagesOf(calls[0]);
    expect(result.tool_call_id).toBe(TOOL_CALL_ID);
    expect(result.status).not.toBe('error');
    expect(String(result.content)).toContain('Email sent! Message ID: 1a0f1d5c0fd572e4');
    expect(String(result.content)).not.toMatch(STILL_WAITING);
  });

  test('an edited card opens the result with what was really sent', async () => {
    const paused = await pauseOnGatedWrite();

    const calls = await answer(paused, [
      {
        tool_call_id: TOOL_CALL_ID,
        decision: 'edit',
        editedArguments: { to: 'ada@example.com', body: 'hello, at ten' },
      },
    ]);

    expect(sends).toBe(1);
    const [result] = toolMessagesOf(calls[0]);
    const text = String(result.content);
    expect(text).toMatch(/^The person edited this call on its card/);
    expect(text).toContain('{"body":"hello, at ten"}');
    expect(text).toContain('Email sent! Message ID: 1a0f1d5c0fd572e4');
  });

  test('an edited call that fails says what was tried', async () => {
    const paused = await pauseOnGatedWrite();
    failing = true;

    const calls = await answer(paused, [
      {
        tool_call_id: TOOL_CALL_ID,
        decision: 'edit',
        editedArguments: { to: 'ada@example.com', body: 'hello, at ten' },
      },
    ]);

    const said = calls[0].map((message) => JSON.stringify(message.content)).join('\n');
    expect(said).toContain('mail server unreachable');
    expect(said).toContain('it failed. What was tried in the fields they changed');
    expect(said).toContain('hello, at ten');
  });
});
