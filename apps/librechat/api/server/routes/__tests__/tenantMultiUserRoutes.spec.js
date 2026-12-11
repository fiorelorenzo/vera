const http = require('http');
const express = require('express');
const request = require('supertest');

const mockListRuns = jest.fn();
const mockRunOutput = jest.fn();
const mockAnswerRun = jest.fn();
const mockRunCounts = jest.fn();
const mockRunEvents = jest.fn();
const mockResolveGate = jest.fn();
const mockGateLink = jest.fn();
const mockRequestHandoff = jest.fn();
const mockClearRun = jest.fn();
const mockClearFinishedRuns = jest.fn();
const mockStopRun = jest.fn();
const mockMessageRun = jest.fn();
const mockRetryRun = jest.fn();
const mockRunChanges = jest.fn();

/** The signed-in session of a test request: the header stands for the verified JWT. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!req.get('x-test-user')) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = JSON.parse(req.get('x-test-user'));
    next();
  },
}));
jest.mock('~/server/services/TenantDispatchClient', () => ({
  listRuns: (...a) => mockListRuns(...a),
  runOutput: (...a) => mockRunOutput(...a),
  answerRun: (...a) => mockAnswerRun(...a),
  runCounts: (...a) => mockRunCounts(...a),
  runEvents: (...a) => mockRunEvents(...a),
  requestHandoff: (...a) => mockRequestHandoff(...a),
  clearRun: (...a) => mockClearRun(...a),
  clearFinishedRuns: (...a) => mockClearFinishedRuns(...a),
  stopRun: (...a) => mockStopRun(...a),
  messageRun: (...a) => mockMessageRun(...a),
  retryRun: (...a) => mockRetryRun(...a),
  runChanges: (...a) => mockRunChanges(...a),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  resolveGate: (...a) => mockResolveGate(...a),
  gateLink: (...a) => mockGateLink(...a),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const runsRouter = require('../tenantRuns');
const browserRouter = require('../tenantBrowser');

const app = express();
app.use(express.json());
app.use('/api/tenant/runs', runsRouter);
app.use('/api/tenant/browser', browserRouter);

const KEY = 'k'.repeat(64);
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const as = (user) => JSON.stringify(user);
const claimsOf = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
const originalEnv = { ...process.env };

describe('tenant routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      ASSISTANT_IDENTITY_KEY: KEY,
      TENANT_BROWSER_PANEL: 'true',
    };
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  describe('runs', () => {
    it("lists with the caller's own user, so each sees only their own list", async () => {
      mockListRuns.mockImplementation(async (user) => [{ identifier: `run-of-${user.id}` }]);
      const a = await request(app).get('/api/tenant/runs').set('x-test-user', as(ada));
      const b = await request(app).get('/api/tenant/runs').set('x-test-user', as(bob));
      expect(a.body).toEqual([{ identifier: 'run-of-user-ada' }]);
      expect(b.body).toEqual([{ identifier: 'run-of-user-bob' }]);
      expect(mockListRuns.mock.calls.map(([u]) => u.id)).toEqual(['user-ada', 'user-bob']);
    });

    it('counts, lists a conversation and reads a transcript as the signed-in user, never one named in the request', async () => {
      const conversationId = '5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10';
      mockRunCounts.mockResolvedValue([]);
      mockListRuns.mockResolvedValue([]);
      mockRunEvents.mockResolvedValue({
        ok: false,
        code: 'not-found',
        reason: 'no assignment recorded for LOR-1',
      });
      await request(app)
        .get('/api/tenant/runs/counts')
        .query({ userId: 'user-ada' })
        .set('x-test-user', as(bob));
      await request(app)
        .get('/api/tenant/runs')
        .query({ conversationId, userId: 'user-ada' })
        .set('x-test-user', as(bob));
      const stolen = await request(app)
        .get('/api/tenant/runs/LOR-1/events')
        .query({ userId: 'user-ada' })
        .set('x-test-user', as(bob));
      expect(mockRunCounts.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(mockListRuns.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(mockRunEvents.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(stolen.status).toBe(404);
    });

    it('answers and resolves a gate as the signed-in user, never one named in the body', async () => {
      mockAnswerRun.mockResolvedValue({ ok: true });
      mockResolveGate.mockResolvedValue({ status: 200, body: { ok: true } });
      mockGateLink.mockResolvedValue({ status: 200, body: { ok: true } });
      await request(app).post('/api/tenant/runs/LOR-1/answer').set('x-test-user', as(bob)).send({
        questionId: 'q',
        optionIndex: 0,
        idempotencyKey: 'idem-0001-abcdef',
        userId: 'user-ada',
      });
      await request(app)
        .post('/api/tenant/runs/LOR-1/gate/gate_1')
        .set('x-test-user', as(ada))
        .send({ optionIndex: 1, idempotencyKey: 'idem-0001-abcdef', userId: 'user-bob' });
      await request(app)
        .post('/api/tenant/runs/LOR-1/gate/gate_1/link')
        .set('x-test-user', as(bob))
        .send({});
      expect(mockAnswerRun.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(mockResolveGate.mock.calls[0][0]).toMatchObject({ id: 'user-ada' });
      expect(mockGateLink.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
    });

    it("checks the stream against the caller's own list: a run of another user is 404", async () => {
      mockListRuns.mockImplementation(async (user) =>
        user.id === 'user-ada' ? [{ identifier: 'LOR-1', state: 'done' }] : [],
      );
      mockRunOutput.mockResolvedValue({ identifier: 'LOR-1', state: 'done', output: '' });
      const bobs = await request(app)
        .get('/api/tenant/runs/LOR-1/stream')
        .set('x-test-user', as(bob));
      expect(bobs.status).toBe(404);
      expect(mockRunOutput).not.toHaveBeenCalled();
    });

    it('answers 401 and calls nothing for a session that cannot be signed', async () => {
      const noEmail = { id: 'user-x' };
      for (const [method, url] of [
        ['get', '/api/tenant/runs'],
        ['get', '/api/tenant/runs/counts'],
        ['get', '/api/tenant/runs/LOR-1/events'],
        ['post', '/api/tenant/runs/LOR-1/answer'],
        ['post', '/api/tenant/runs/LOR-1/gate/gate_1'],
        ['get', '/api/tenant/runs/LOR-1/stream'],
        ['post', '/api/tenant/browser/handoff'],
        ['post', '/api/tenant/runs/LOR-1/seen'],
        ['post', '/api/tenant/runs/LOR-1/dismiss'],
        ['post', '/api/tenant/runs/dismiss-finished'],
        ['post', '/api/tenant/runs/LOR-1/stop'],
        ['post', '/api/tenant/runs/LOR-1/message'],
        ['post', '/api/tenant/runs/LOR-1/retry'],
        ['get', '/api/tenant/runs/LOR-1/changes'],
        ['post', '/api/tenant/runs/LOR-1/subagents/sub-a/message'],
        ['post', '/api/tenant/runs/LOR-1/subagents/sub-a/stop'],
        ['post', '/api/tenant/runs/LOR-1/gate/gate_1/form'],
        ['post', '/api/tenant/runs/LOR-1/gate/gate_1/answer'],
      ]) {
        const res = await request(app)[method](url).set('x-test-user', as(noEmail)).send({});
        expect(res.status).toBe(401);
      }
      delete process.env.ASSISTANT_IDENTITY_KEY;
      expect((await request(app).get('/api/tenant/runs').set('x-test-user', as(ada))).status).toBe(
        401,
      );
      expect(mockListRuns).not.toHaveBeenCalled();
      expect(mockRunCounts).not.toHaveBeenCalled();
      expect(mockRunEvents).not.toHaveBeenCalled();
      expect(mockAnswerRun).not.toHaveBeenCalled();
      expect(mockResolveGate).not.toHaveBeenCalled();
      expect(mockClearRun).not.toHaveBeenCalled();
      expect(mockClearFinishedRuns).not.toHaveBeenCalled();
      expect(mockStopRun).not.toHaveBeenCalled();
      expect(mockMessageRun).not.toHaveBeenCalled();
      expect(mockRetryRun).not.toHaveBeenCalled();
      expect(mockRunChanges).not.toHaveBeenCalled();
    });

    it("stops, writes to and retries a run as the signed-in user: Bob's call carries Bob, never a user from the path or body (LOR-1050)", async () => {
      mockStopRun.mockResolvedValue({ ok: true, changed: true });
      mockMessageRun.mockResolvedValue({ ok: true, id: 'n1', repeated: false });
      mockRetryRun.mockResolvedValue({ ok: true, identifier: 'task-2', repeated: false });
      mockRunChanges.mockResolvedValue({ ok: true, files: [] });
      await request(app)
        .post('/api/tenant/runs/LOR-1/stop')
        .set('x-test-user', as(bob))
        .send({ userId: ada.id });
      await request(app)
        .post('/api/tenant/runs/LOR-1/message')
        .set('x-test-user', as(bob))
        .send({ text: 'hi', idempotencyKey: 'idem-0001-abcdef', userId: ada.id });
      await request(app)
        .post('/api/tenant/runs/LOR-1/retry')
        .set('x-test-user', as(bob))
        .send({ idempotencyKey: 'idem-0002-abcdef', userId: ada.id });
      await request(app).get('/api/tenant/runs/LOR-1/changes').set('x-test-user', as(bob));
      expect(mockStopRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-bob' }),
        'LOR-1',
      );
      expect(mockMessageRun.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(mockRetryRun.mock.calls[0][0]).toMatchObject({ id: 'user-bob' });
      expect(mockRunChanges).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-bob' }),
        'LOR-1',
      );
    });

    it("clears a finished run as the signed-in user: Bob's call carries Bob, never a user from the path or body (LOR-675)", async () => {
      mockClearRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: true });
      mockClearFinishedRuns.mockResolvedValue({ ok: true, cleared: [] });
      await request(app)
        .post('/api/tenant/runs/LOR-1/dismiss')
        .set('x-test-user', as(bob))
        .send({ userId: ada.id });
      await request(app).post('/api/tenant/runs/dismiss-finished').set('x-test-user', as(bob));
      expect(mockClearRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-bob' }),
        'LOR-1',
        'dismissed',
      );
      expect(mockClearFinishedRuns).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-bob' }),
      );
    });
  });

  describe('browser panel', () => {
    let upstream;
    let seen;
    beforeEach(async () => {
      seen = [];
      upstream = http.createServer((req, res) => {
        seen.push({ url: req.url, headers: req.headers });
        if (req.url.startsWith('/live/stream')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end('event: state\ndata: {}\n\n');
          return;
        }
        res.setHeader('Content-Type', 'image/jpeg');
        res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      process.env.TENANT_BROWSER_LIVE_URL = `http://127.0.0.1:${upstream.address().port}`;
      process.env.BROWSER_GATE_KEY = 'gate-key-0001';
    });
    afterEach(() => new Promise((resolve) => upstream.close(resolve)));

    const TAB = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

    it("streams and pictures carry the caller's browser-live identity and the key; nothing is shared", async () => {
      await request(app).get('/api/tenant/browser/stream?pictures=0').set('x-test-user', as(ada));
      await request(app).get('/api/tenant/browser/stream?pictures=0').set('x-test-user', as(bob));
      await request(app)
        .get(`/api/tenant/browser/picture/browser/${TAB}`)
        .set('x-test-user', as(bob));
      expect(seen).toHaveLength(3);
      const uids = seen.map((s) => claimsOf(s.headers['x-assistant-identity']));
      expect(uids.map((c) => c.uid)).toEqual(['user-ada', 'user-bob', 'user-bob']);
      expect(uids.every((c) => c.aud === 'browser-live')).toBe(true);
      expect(seen.every((s) => s.headers['x-browser-gate-key'] === 'gate-key-0001')).toBe(true);
    });

    it('401 and no upstream request for an unsignable session', async () => {
      const res = await request(app)
        .get('/api/tenant/browser/stream?pictures=0')
        .set('x-test-user', as({ id: 'user-x' }));
      expect(res.status).toBe(401);
      expect(seen).toHaveLength(0);
    });

    it("handoff start passes the caller's user to dispatch", async () => {
      mockRequestHandoff.mockResolvedValue({ granted: true, deadline: null });
      await request(app)
        .post('/api/tenant/browser/handoff')
        .set('x-test-user', as(ada))
        .send({ profile: 'personal' });
      expect(mockRequestHandoff.mock.calls[0][0]).toMatchObject({ id: 'user-ada' });
    });
  });
});
