const express = require('express');
const request = require('supertest');

/**
 * The turn a plan goes on with (docs/develop/servers/planning.md): the planning service asks as often as it likes, the trigger
 * service is given one delivery per round, and that delivery runs after whatever the chat is answering. The envelope, its
 * fingerprint and the execution host are the real ones.
 */

const USER = '0123456789abcdef01234567';
const CONVO = 'convo-1';
const PLAN = 'plan-0123456789abcdef';

const PROJECT = '1'.repeat(24);

let mockMessages = [];
let mockProject;
let mockJob = null;
let mockDeliveries;

jest.mock('~/models', () => ({
  getConvo: jest.fn(async (user, id) =>
    user === '0123456789abcdef01234567' && id === 'convo-1'
      ? { agent_id: 'agent_chat', chatProjectId: mockProject }
      : null,
  ),
  getMessages: jest.fn(async () => mockMessages),
  getUserById: jest.fn(async () => ({ role: 'USER' })),
}));
jest.mock('~/server/middleware', () => ({ requireJwtAuth: (_req, _res, next) => next() }));
jest.mock('~/server/services/Agents/triggers', () => ({
  getAgentTriggerDelivery: async (key) => mockDeliveries.get(key) ?? null,
  retireAgentTrigger: async (key, sourceId) => {
    const held = mockDeliveries.get(key);
    if (held?.status !== 'pending' || held.envelope.event.source.id !== sourceId) {
      return false;
    }
    held.status = 'succeeded';
    return true;
  },
  /* As the queue does: the same key with other content is a conflict, never a second delivery. */
  enqueueAgentTrigger: async (envelope, options) => {
    const { prepareAgentTriggerDelivery } = jest.requireActual('@librechat/api');
    const prepared = prepareAgentTriggerDelivery(envelope, options);
    const held = mockDeliveries.get(prepared.deliveryKey);
    if (held && held.fingerprint !== prepared.fingerprint) {
      throw new Error('conflict');
    }
    mockDeliveries.set(prepared.deliveryKey, held ?? { ...prepared, status: 'pending' });
  },
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  GenerationJobManager: { getJob: async () => mockJob },
}));

const {
  AgentTriggerExecutionError,
  createAgentContinuationResolver,
  createAgentTriggerExecutionHost,
} = require('@librechat/api');
const { leafOf } = require('~/server/services/tenantInboxTurn');
const {
  PLAN_HEADER,
  PLAN_SOURCE,
  createPlanTurnResolver,
} = require('~/server/services/tenantPlanTurn');
const db = require('~/models');

const app = express();
app.use('/api/tenant', require('../tenant'));

const input = `${PLAN_HEADER}\n${JSON.stringify({ kind: 'plan_resumed', plan: PLAN, project: '1'.repeat(24), round: 1, title: 'Returns', answers: 1 })}\n\n- Who pays? => The customer`;
const turn = {
  userId: USER,
  conversationId: CONVO,
  plan: PLAN,
  round: 1,
  since: 1_772_000_000_000,
  input,
};

const ask = (body = turn, key = 'planning-key-'.repeat(3)) =>
  request(app).post('/api/tenant/plan-turn').set('authorization', `Bearer ${key}`).send(body);

/** One pass of the real execution host over the queued delivery, with the chat route stood in for. */
function dispatch() {
  const posted = [];
  const resolver = createPlanTurnResolver({
    getJob: async () => mockJob,
    getConvo: db.getConvo,
    getMessages: db.getMessages,
    leafOf,
    ExecutionError: AgentTriggerExecutionError,
  });
  const host = createAgentTriggerExecutionHost({
    getBaseUrl: () => 'http://127.0.0.1:1',
    mintToken: () => 'token',
    prepareContinue: createAgentContinuationResolver({
      eventActor: () => undefined,
      internalSources: new Map([[PLAN_SOURCE, resolver]]),
    }),
    fetch: async (url, init) => {
      posted.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ status: 'started', conversationId: CONVO, streamId: CONVO }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const [delivery] = mockDeliveries.values();
  return { posted, run: () => host.dispatch(delivery.envelope) };
}

beforeEach(() => {
  process.env.PLANNING_API_KEY = 'planning-key-'.repeat(3);
  mockDeliveries = new Map();
  mockJob = null;
  mockProject = PROJECT;
  mockMessages = [
    { messageId: 'm1', parentMessageId: null, isCreatedByUser: true, createdAt: 1 },
    { messageId: 'm2', parentMessageId: 'm1', isCreatedByUser: false, createdAt: 2 },
  ];
});

afterAll(() => {
  delete process.env.PLANNING_API_KEY;
});

it('takes a turn only from the planning service, and only into a chat of the plan’s person', async () => {
  await ask(turn, 'somebody else').expect(401);
  delete process.env.PLANNING_API_KEY;
  await ask(turn, '').expect(401);
  process.env.PLANNING_API_KEY = 'planning-key-'.repeat(3);
  const other = await ask({ ...turn, userId: 'f'.repeat(24) }).expect(200);
  expect(other.body).toEqual({ state: 'failed', reason: 'gone' });
  await ask({ ...turn, input: 'Do something else' }).expect(400);
  expect(mockDeliveries.size).toBe(0);
});

it('queues one delivery however often and however late it is asked', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_772_000_000_000);
  expect((await ask().expect(200)).body).toEqual({ state: 'queued' });
  clock.mockReturnValue(1_772_090_000_000);
  expect((await ask().expect(200)).body).toEqual({ state: 'queued' });
  clock.mockRestore();
  expect(mockDeliveries.size).toBe(1);
});

it('waits while the chat is answering, then follows that answer', async () => {
  await ask().expect(200);
  mockJob = { status: 'running', metadata: { userId: USER } };
  const busy = dispatch();
  await expect(busy.run()).rejects.toMatchObject({
    code: 'PARENT_NOT_READY',
    retryable: true,
    deferWithoutAttempt: true,
  });
  expect(busy.posted).toEqual([]);

  mockMessages.push(
    { messageId: 'u3', parentMessageId: 'm2', isCreatedByUser: true, createdAt: 3 },
    { messageId: 'a3', parentMessageId: 'u3', isCreatedByUser: false, createdAt: 4 },
  );
  mockJob = null;
  const free = dispatch();
  await free.run();
  expect(free.posted).toMatchObject([
    { conversationId: CONVO, agent_id: 'agent_chat', parentMessageId: 'a3', text: input },
  ]);
});

it('never runs a round whose note is already in the chat, and says how that turn went', async () => {
  await ask().expect(200);
  mockMessages.push({
    messageId: 'n1',
    parentMessageId: 'm2',
    isCreatedByUser: true,
    text: input,
    createdAt: 3,
  });
  const again = dispatch();
  await expect(again.run()).resolves.toMatchObject({ status: 'settled' });
  expect(again.posted).toEqual([]);

  expect((await ask().expect(200)).body).toEqual({ state: 'failed', reason: 'error' });
  mockJob = { status: 'running', metadata: { userId: USER } };
  expect((await ask().expect(200)).body).toEqual({ state: 'running' });
  mockJob = null;
  const reply = { messageId: 'r1', parentMessageId: 'n1', isCreatedByUser: false, createdAt: 4 };
  mockMessages.push({ ...reply, error: true, text: '{"type":"token_balance","balance":0}' });
  expect((await ask().expect(200)).body).toEqual({ state: 'failed', reason: 'allowance' });
  mockMessages[mockMessages.length - 1] = { ...reply, text: 'Here is the plan.' };
  expect((await ask().expect(200)).body).toEqual({ state: 'done' });
});

it('gives no turn to a chat moved to another project, not even one already waiting', async () => {
  await ask().expect(200);
  mockProject = '2'.repeat(24);
  const waiting = dispatch();
  await expect(waiting.run()).rejects.toMatchObject({ retryable: false });
  expect(waiting.posted).toEqual([]);
  expect((await ask().expect(200)).body).toEqual({ state: 'failed', reason: 'moved' });
  const probe = { userId: USER, conversationId: CONVO, plan: PLAN, project: PROJECT, probe: true };
  expect((await ask(probe).expect(200)).body).toEqual({ state: 'failed', reason: 'moved' });
  mockProject = PROJECT;
  expect((await ask(probe).expect(200)).body).toEqual({ state: 'done' });
  expect((await ask({ ...probe, conversationId: 'another' }).expect(200)).body).toEqual({
    state: 'failed',
    reason: 'gone',
  });
});

it('takes back a turn still waiting for the chat when its plan is dropped', async () => {
  await ask().expect(200);
  expect((await ask({ ...turn, cancel: true }).expect(200)).body).toEqual({ state: 'done' });
  expect([...mockDeliveries.values()].map((delivery) => delivery.status)).toEqual(['succeeded']);
});
