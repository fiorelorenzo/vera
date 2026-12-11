/**
 * LOR-675 and LOR-671, at the head's routes.
 *
 *  - Clearing a finished run (`seen`, `dismiss`, `dismiss-finished`) goes to dispatch AS the signed-in user,
 *    nothing else is trusted, and the other open devices of that user (a second stream) are told within the
 *    request, over the inbox stream's `runs` event; another user's stream is not.
 *  - A note from a dispatch run that has no conversation of its own is never written into another
 *    conversation: no most-recent-conversation lookup, no message saved. A sender that is not a run keeps
 *    the old fallback.
 */
const http = require('node:http');
const express = require('express');
const request = require('supertest');

const mockClearRun = jest.fn();
const mockClearFinishedRuns = jest.fn();
const mockGetConvo = jest.fn(async () => null);
const mockGetConvosByCursor = jest.fn(async () => ({
  conversations: [{ conversationId: 'tax-return', endpoint: 'agents', model: 'claude' }],
}));
const mockGetMessages = jest.fn(async () => []);
const mockSaveMessage = jest.fn(async (_meta, message) => ({ ...message, _id: 'saved-id' }));
const mockSaveConvo = jest.fn(async () => ({}));

jest.mock('~/models', () => ({
  getConvo: (...args) => mockGetConvo(...args),
  getConvosByCursor: (...args) => mockGetConvosByCursor(...args),
  getMessages: (...args) => mockGetMessages(...args),
  saveMessage: (...args) => mockSaveMessage(...args),
  saveConvo: (...args) => mockSaveConvo(...args),
}));
jest.mock('@librechat/api', () => ({
  GenerationJobManager: { getJob: jest.fn(async () => null) },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
/** The signed-in user is whoever the request says it is: two people, several devices each. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const id = req.get('x-test-user');
    if (!id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id, role: 'USER' };
    next();
  },
}));
/** Signing is covered by tenantMultiUserRoutes.spec.js; these tests are about what the routes do. */
jest.mock('~/server/services/tenantIdentityGuard', () => ({
  requireIdentity: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/services/TenantDispatchClient', () => ({
  listRuns: jest.fn(),
  runOutput: jest.fn(),
  answerRun: jest.fn(),
  clearRun: (...args) => mockClearRun(...args),
  clearFinishedRuns: (...args) => mockClearFinishedRuns(...args),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  resolveGate: jest.fn(),
  gateLink: jest.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/tenant', require('../tenant'));
app.use('/api/tenant/runs', require('../tenantRuns'));

const originalEnv = { ...process.env };

/** Opens `/api/tenant/inbox/stream` as `user` and collects the named events it receives. */
function openStream(server, user) {
  const events = [];
  let buffer = '';
  let ready;
  const opened = new Promise((resolve) => {
    ready = resolve;
  });
  const req = http.request(
    {
      port: server.address().port,
      path: '/api/tenant/inbox/stream',
      headers: { 'x-test-user': user },
    },
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let cut;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (name) {
            events.push({ name, data: data ? JSON.parse(data) : null });
            if (name === 'open') {
              ready();
            }
          }
        }
      });
    },
  );
  req.end();
  return { events, opened, close: () => req.destroy() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('clearing a finished run (LOR-675)', () => {
  let server;
  beforeAll(
    () =>
      new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
      }),
  );
  afterAll(() => {
    process.env = originalEnv;
    return new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetConvo.mockImplementation(async () => null);
  });

  it('is refused without a session', async () => {
    const res = await request(app).post('/api/tenant/runs/LOR-1/dismiss');
    expect(res.status).toBe(401);
    expect(mockClearRun).not.toHaveBeenCalled();
  });

  it('passes the signed-in user to dispatch, never an identity from the body', async () => {
    mockClearRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: true });

    const res = await request(app)
      .post('/api/tenant/runs/LOR-1/dismiss')
      .set('x-test-user', 'alice')
      .send({ userId: 'bob', as: 'seen' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, changed: true });
    expect(mockClearRun).toHaveBeenCalledWith({ id: 'alice', role: 'USER' }, 'LOR-1', 'dismissed');
  });

  it('opening a run marks it seen', async () => {
    mockClearRun.mockResolvedValue({ ok: true, identifier: 'LOR-2', changed: true });
    await request(app).post('/api/tenant/runs/LOR-2/seen').set('x-test-user', 'alice');
    expect(mockClearRun).toHaveBeenCalledWith({ id: 'alice', role: 'USER' }, 'LOR-2', 'seen');
  });

  it("answers a run that is not the user's as not found, and tells no stream", async () => {
    mockClearRun.mockResolvedValue({ ok: false, code: 'not-found', reason: 'no run' });
    const mine = openStream(server, 'bob');
    await mine.opened;

    const res = await request(app).post('/api/tenant/runs/LOR-9/dismiss').set('x-test-user', 'bob');
    await settle();

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not-found');
    expect(mine.events.filter((e) => e.name === 'runs')).toEqual([]);
    mine.close();
  });

  it('refuses a run that is still going', async () => {
    mockClearRun.mockResolvedValue({ ok: false, code: 'live', reason: 'running' });
    const res = await request(app)
      .post('/api/tenant/runs/LOR-3/dismiss')
      .set('x-test-user', 'alice');
    expect(res.status).toBe(409);
  });

  it('refuses a malformed identifier before it reaches dispatch', async () => {
    const res = await request(app)
      .post('/api/tenant/runs/..%2Fetc/dismiss')
      .set('x-test-user', 'alice');
    expect([400, 404]).toContain(res.status);
    expect(mockClearRun).not.toHaveBeenCalled();
  });

  it("a dismissal on one device reaches the user's second device over the stream, and nobody else's", async () => {
    mockClearRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: true });
    const desktop = openStream(server, 'alice');
    const phone = openStream(server, 'alice');
    const stranger = openStream(server, 'bob');
    await Promise.all([desktop.opened, phone.opened, stranger.opened]);

    await request(app).post('/api/tenant/runs/LOR-1/dismiss').set('x-test-user', 'alice');
    await settle();

    const told = (s) => s.events.filter((e) => e.name === 'runs');
    expect(told(phone)).toHaveLength(1);
    expect(told(phone)[0].data.runs).toEqual(['LOR-1']);
    expect(told(desktop)).toHaveLength(1);
    expect(told(stranger)).toEqual([]);
    [desktop, phone, stranger].forEach((s) => s.close());
  });

  it('an idempotent repeat changes nothing, so it tells nobody again', async () => {
    mockClearRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: false });
    const phone = openStream(server, 'alice');
    await phone.opened;

    const res = await request(app)
      .post('/api/tenant/runs/LOR-1/dismiss')
      .set('x-test-user', 'alice');
    await settle();

    expect(res.body).toEqual({ ok: true, changed: false });
    expect(phone.events.filter((e) => e.name === 'runs')).toEqual([]);
    phone.close();
  });

  it('"clear all finished" clears for the signed-in user and tells their devices', async () => {
    mockClearFinishedRuns.mockResolvedValue({ ok: true, cleared: ['LOR-4', 'task-5'] });
    const phone = openStream(server, 'alice');
    const stranger = openStream(server, 'bob');
    await Promise.all([phone.opened, stranger.opened]);

    const res = await request(app)
      .post('/api/tenant/runs/dismiss-finished')
      .set('x-test-user', 'alice');
    await settle();

    expect(res.body).toEqual({ ok: true, cleared: ['LOR-4', 'task-5'] });
    expect(mockClearFinishedRuns).toHaveBeenCalledWith({ id: 'alice', role: 'USER' });
    expect(phone.events.filter((e) => e.name === 'runs')[0].data.runs).toEqual(['LOR-4', 'task-5']);
    expect(stranger.events.filter((e) => e.name === 'runs')).toEqual([]);
    phone.close();
    stranger.close();
  });

  it('a dispatch that cannot be reached is a 502, not a silent success', async () => {
    mockClearRun.mockRejectedValue(new Error('down'));
    const res = await request(app).post('/api/tenant/runs/LOR-1/seen').set('x-test-user', 'alice');
    expect(res.status).toBe(502);
  });
});

describe("a run's note never lands in an unrelated conversation (LOR-671)", () => {
  let server;
  beforeAll(
    () =>
      new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
      }),
  );
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      TENANT_INBOX_TOKENS: JSON.stringify({ 'tok-alice': 'alice' }),
    };
    delete process.env.TENANT_INBOX_TOKENS_FILE;
  });

  const post = (body) =>
    request(app).post('/api/tenant/inbox').set('x-tenant-token', 'tok-alice').send(body);

  it('a run with no conversation keeps its note in the tasks panel: nothing saved, no thread chosen', async () => {
    const phone = openStream(server, 'alice');
    await phone.opened;

    const res = await post({ text: 'LOR-9 finished', from: 'LOR-9', run: 'LOR-9' });
    await settle();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ run: 'LOR-9', conversationId: null, inTasks: true });
    expect(mockGetConvosByCursor).not.toHaveBeenCalled();
    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(mockSaveConvo).not.toHaveBeenCalled();
    expect(phone.events.filter((e) => e.name === 'runs')).toHaveLength(1);
    expect(phone.events.filter((e) => e.name === 'message')).toEqual([]);
    phone.close();
  });

  it('a run whose conversation is gone is treated the same way', async () => {
    mockGetConvo.mockResolvedValue(null);
    const res = await post({
      text: 'LOR-9 started',
      from: 'LOR-9',
      run: 'LOR-9',
      conversationId: 'deleted-conversation',
    });
    expect(res.body.inTasks).toBe(true);
    expect(mockGetConvosByCursor).not.toHaveBeenCalled();
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });

  it('a run that has its conversation still posts there', async () => {
    mockGetConvo.mockResolvedValue({ conversationId: 'its-own', endpoint: 'agents' });
    const res = await post({
      text: 'LOR-9 started',
      from: 'LOR-9',
      run: 'LOR-9',
      conversationId: 'its-own',
    });
    expect(res.status).toBe(201);
    expect(res.body.conversationId).toBe('its-own');
    expect(mockSaveMessage.mock.calls[0][1]).toMatchObject({ conversationId: 'its-own' });
    expect(mockGetConvosByCursor).not.toHaveBeenCalled();
  });

  it('a sender that is not a run keeps the fallback to the newest conversation', async () => {
    mockGetConvo.mockResolvedValue({ conversationId: 'tax-return', endpoint: 'agents' });
    const res = await post({ text: 'usage report', from: 'usage' });
    expect(res.status).toBe(201);
    expect(mockGetConvosByCursor).toHaveBeenCalledWith('alice', expect.anything());
    expect(res.body.conversationId).toBe('tax-return');
  });
});
