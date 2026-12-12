const express = require('express');
const request = require('supertest');

/**
 * LOR-655: an announcement that dispatch posts from inside a turn must land after that turn's
 * answer, never as its sibling (docs/head/notifications.md, "The inbox: an announcement is never a sibling of an
 * answer").
 */

const USER = 'user-1';
const CONVO = 'convo-1';

/** The stored thread, in write order. */
let store = [];
let clock = 0;
let mockConvo;
const mockGetConvo = jest.fn(async () => mockConvo);
const mockGetConvosByCursor = jest.fn(async () => ({ conversations: [mockConvo] }));
const mockGetMessages = jest.fn(async (filter) =>
  store.filter((m) => filter.messageId == null || m.messageId === filter.messageId),
);
const mockSaveMessage = jest.fn(async (_meta, message) => {
  clock += 1000;
  store.push({ ...message, createdAt: new Date(clock).toISOString() });
  return { ...message, _id: `saved-${message.messageId}` };
});
const mockSaveConvo = jest.fn(async () => mockConvo);
const mockGetJob = jest.fn();

jest.mock('~/models', () => ({
  getConvo: (...args) => mockGetConvo(...args),
  getConvosByCursor: (...args) => mockGetConvosByCursor(...args),
  getMessages: (...args) => mockGetMessages(...args),
  saveMessage: (...args) => mockSaveMessage(...args),
  saveConvo: (...args) => mockSaveConvo(...args),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: USER };
    next();
  },
}));
jest.mock('@librechat/api', () => ({
  GenerationJobManager: { getJob: (...args) => mockGetJob(...args) },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
/** The real waits are seconds long; the order of events is what is under test. */
jest.mock('~/server/services/tenantInboxTurn', () => ({
  ...jest.requireActual('~/server/services/tenantInboxTurn'),
  TIMING: { pollMs: 5, maxWaitMs: 5000, settleMs: 5 },
}));

const app = express();
app.use(express.json());
app.use('/api/tenant', require('../tenant'));

const originalEnv = { ...process.env };

const post = (text, extra = {}) =>
  request(app)
    .post('/api/tenant/inbox')
    .set('x-tenant-token', 'token-a')
    .send({ text, from: 'task-a1b2', conversationId: CONVO, ...extra });

const message = (messageId, parentMessageId, fields = {}) => {
  clock += 1000;
  return {
    messageId,
    parentMessageId,
    conversationId: CONVO,
    createdAt: new Date(clock).toISOString(),
    ...fields,
  };
};

const runningTurn = (overrides = {}) => ({
  status: 'running',
  metadata: { userId: USER, responseMessageId: 'answer-1' },
  ...overrides,
});

const until = async (condition) => {
  for (let i = 0; i < 400; i += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition never became true');
};

const saved = (text) =>
  mockSaveMessage.mock.calls.map(([, m]) => m).find((m) => m.content[0].text === text);

describe('POST /api/tenant/inbox while a turn is answering (LOR-655)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, TENANT_INBOX_TOKENS: JSON.stringify({ 'token-a': USER }) };
    delete process.env.TENANT_INBOX_TOKENS_FILE;
    clock = 0;
    mockConvo = { conversationId: CONVO, endpoint: 'agents', model: 'claude', title: 'Chat' };
    store = [message('user-1-msg', null, { isCreatedByUser: true })];
    mockGetJob.mockResolvedValue(null);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('lands under the answer of the running turn, not beside it', async () => {
    mockGetJob.mockResolvedValue(runningTurn());

    const res = await post('task started');

    /** The sender is answered at once: the turn may be waiting on the very call that posted. */
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ conversationId: CONVO, deferred: true });
    expect(typeof res.body.messageId).toBe('string');
    expect(mockSaveMessage).not.toHaveBeenCalled();

    /** The turn ends: its answer is saved (child of the person's message), then the job is over. */
    store.push(message('answer-1', 'user-1-msg', { sender: 'Vera' }));
    mockGetJob.mockResolvedValue({ ...runningTurn(), status: 'complete' });
    await until(() => mockSaveMessage.mock.calls.length === 1);

    expect(saved('task started')).toMatchObject({
      messageId: res.body.messageId,
      parentMessageId: 'answer-1',
      sender: 'task-a1b2',
    });
    /** Nothing but the answer is a child of the person's message: no sibling. */
    const children = [...store, saved('task started')].filter(
      (m) => m.parentMessageId === 'user-1-msg',
    );
    expect(children.map((m) => m.messageId)).toEqual(['answer-1']);
  });

  it('waits only for the answer to be saved, not for the job to disappear', async () => {
    mockGetJob.mockResolvedValue(runningTurn());
    await post('task started');
    expect(mockSaveMessage).not.toHaveBeenCalled();

    /** A second segment of a turn that already saved its paused answer: the job is still running. */
    store.push(message('answer-1', 'user-1-msg', { sender: 'Vera', unfinished: true }));
    await until(() => mockSaveMessage.mock.calls.length === 1);

    expect(saved('task started').parentMessageId).toBe('answer-1');
  });

  it('keeps two posts that wait together in order: the second follows the first', async () => {
    mockGetJob.mockResolvedValue(runningTurn());

    const first = await post('task started');
    const second = await post('first note');
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);

    store.push(message('answer-1', 'user-1-msg', { sender: 'Vera' }));
    mockGetJob.mockResolvedValue(null);
    await until(() => mockSaveMessage.mock.calls.length === 2);

    expect(saved('task started').parentMessageId).toBe('answer-1');
    expect(saved('first note').parentMessageId).toBe(first.body.messageId);
  });

  it('writes at once, under the leaf, when no turn is answering', async () => {
    store.push(message('answer-0', 'user-1-msg', { sender: 'Vera' }));

    const res = await post('run finished');

    expect(res.status).toBe(201);
    expect(res.body.conversationId).toBe(CONVO);
    expect(saved('run finished').parentMessageId).toBe('answer-0');
  });

  it("is not held by a turn of someone else's, nor by a finished job", async () => {
    mockGetJob.mockResolvedValue(runningTurn({ metadata: { userId: 'someone-else' } }));
    expect((await post('one')).status).toBe(201);

    mockGetJob.mockResolvedValue({ ...runningTurn(), status: 'error' });
    expect((await post('two')).status).toBe(201);
  });

  it('writes at once when the turn already saved its answer (a paused turn)', async () => {
    store.push(message('answer-1', 'user-1-msg', { sender: 'Vera', unfinished: true }));
    mockGetJob.mockResolvedValue({ ...runningTurn(), status: 'requires_action' });

    const res = await post('task started');

    expect(res.status).toBe(201);
    expect(saved('task started').parentMessageId).toBe('answer-1');
  });

  it('does not lose the message when the job cannot be read', async () => {
    mockGetJob.mockRejectedValue(new Error('redis down'));

    const res = await post('task started');

    expect(res.status).toBe(201);
    expect(saved('task started').parentMessageId).toBe('user-1-msg');
  });
});
