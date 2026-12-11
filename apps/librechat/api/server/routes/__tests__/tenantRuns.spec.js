const express = require('express');
const request = require('supertest');

const mockListRuns = jest.fn();
const mockRunOutput = jest.fn();
const mockAnswerRun = jest.fn();
const mockRunCounts = jest.fn();
const mockRunEvents = jest.fn();
const mockStopRun = jest.fn();
const mockMessageRun = jest.fn();
const mockRetryRun = jest.fn();
const mockRunChanges = jest.fn();
const mockAnnounce = jest.fn();
const mockResolveGate = jest.fn();
const mockGateLink = jest.fn();
const mockGateForm = jest.fn();
const mockAnswerGateForm = jest.fn();
const mockSubagentMessage = jest.fn();
const mockSubagentStop = jest.fn();
let mockSignedIn = true;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));
/** Signing is covered by tenantMultiUserRoutes.spec.js; these tests are about what the routes do. */
jest.mock('~/server/services/tenantIdentityGuard', () => ({
  requireIdentity: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/services/TenantDispatchClient', () => ({
  listRuns: (...args) => mockListRuns(...args),
  runOutput: (...args) => mockRunOutput(...args),
  answerRun: (...args) => mockAnswerRun(...args),
  runCounts: (...args) => mockRunCounts(...args),
  runEvents: (...args) => mockRunEvents(...args),
  stopRun: (...args) => mockStopRun(...args),
  messageRun: (...args) => mockMessageRun(...args),
  subagentMessage: (...args) => mockSubagentMessage(...args),
  subagentStop: (...args) => mockSubagentStop(...args),
  retryRun: (...args) => mockRetryRun(...args),
  runChanges: (...args) => mockRunChanges(...args),
}));
jest.mock('~/server/services/tenantEvents', () => ({
  ...jest.requireActual('~/server/services/tenantEvents'),
  announceRunsChanged: (...args) => mockAnnounce(...args),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  resolveGate: (...args) => mockResolveGate(...args),
  gateLink: (...args) => mockGateLink(...args),
  gateForm: (...args) => mockGateForm(...args),
  answerGateForm: (...args) => mockAnswerGateForm(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantRuns');

const app = express();
app.use(express.json());
app.use('/api/tenant/runs', router);

const KEY = 'tap-0001-abcdef';
const originalEnv = { ...process.env };

describe('tenant runs: answering from the head (LOR-598)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('GET /api/tenant/runs', () => {
    it('marks a gate with options as answerable from the head', async () => {
      mockListRuns.mockResolvedValue([
        {
          identifier: 'LOR-1',
          waitingOn: {
            question: 'q',
            options: ['a'],
            kind: 'gate',
            gate: { id: 'g1', kind: 'gate', options: ['a', 'b'] },
          },
        },
        {
          identifier: 'LOR-2',
          waitingOn: {
            question: 'q',
            options: null,
            kind: 'password',
            gate: { id: 'g2', kind: 'password', options: null },
          },
        },
        { identifier: 'LOR-3', waitingOn: null },
      ]);

      const res = await request(app).get('/api/tenant/runs');

      expect(res.status).toBe(200);
      expect(res.body[0].waitingOn.gate.headResolvable).toBe(true);
      expect(res.body[1].waitingOn.gate.headResolvable).toBe(false);
      expect(res.body[2].waitingOn).toBeNull();
    });

    it("marks the agent's plan and its own question as answerable from the head: the panel draws what the gate holds (LOR-1117)", async () => {
      mockListRuns.mockResolvedValue([
        {
          identifier: 'LOR-1',
          waitingOn: {
            question: 'q',
            options: null,
            kind: 'plan',
            gate: { id: 'g1', kind: 'plan', options: null },
          },
        },
        {
          identifier: 'LOR-2',
          waitingOn: {
            question: 'q',
            options: null,
            kind: 'ask',
            gate: { id: 'g2', kind: 'ask', options: null },
          },
        },
      ]);
      const res = await request(app).get('/api/tenant/runs');
      expect(res.body.map((r) => r.waitingOn.gate.headResolvable)).toEqual([true, true]);
    });

    it('requires a signed-in user', async () => {
      mockSignedIn = false;
      expect((await request(app).get('/api/tenant/runs')).status).toBe(401);
    });
  });

  describe('POST /api/tenant/runs/:identifier/answer', () => {
    const post = (body, identifier = 'task-4f2a1c') =>
      request(app).post(`/api/tenant/runs/${identifier}/answer`).send(body);

    it('refuses a request that is not signed in, and never reaches dispatch', async () => {
      mockSignedIn = false;
      const res = await post({ questionId: 'q1', optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(401);
      expect(mockAnswerRun).not.toHaveBeenCalled();
    });

    it('carries an option by position and the idempotency key, and takes no `by` from the client', async () => {
      mockAnswerRun.mockResolvedValue({ ok: true, replay: false, identifier: 'task-4f2a1c' });

      const res = await post({
        questionId: 'q1',
        optionIndex: 1,
        idempotencyKey: KEY,
        by: 'assistant',
      });

      expect(res.status).toBe(200);
      expect(mockAnswerRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        'task-4f2a1c',
        {
          questionId: 'q1',
          optionIndex: 1,
          answer: undefined,
          idempotencyKey: KEY,
        },
      );
    });

    it('carries free text', async () => {
      mockAnswerRun.mockResolvedValue({ ok: true });
      await post({ questionId: 'q1', answer: 'switch host', idempotencyKey: KEY });
      expect(mockAnswerRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        'task-4f2a1c',
        {
          questionId: 'q1',
          optionIndex: undefined,
          answer: 'switch host',
          idempotencyKey: KEY,
        },
      );
    });

    it('returns the same receipt for a retry with the same key', async () => {
      mockAnswerRun.mockResolvedValue({ ok: true, replay: true, identifier: 'task-4f2a1c' });
      const res = await post({ questionId: 'q1', optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(200);
      expect(res.body.replay).toBe(true);
    });

    it.each([
      ['no question id', { optionIndex: 0, idempotencyKey: KEY }],
      ['no idempotency key', { questionId: 'q1', optionIndex: 0 }],
      ['a short idempotency key', { questionId: 'q1', optionIndex: 0, idempotencyKey: 'x' }],
      ['neither option nor text', { questionId: 'q1', idempotencyKey: KEY }],
      [
        'both option and text',
        { questionId: 'q1', optionIndex: 0, answer: 'x', idempotencyKey: KEY },
      ],
      ['a fractional option', { questionId: 'q1', optionIndex: 0.5, idempotencyKey: KEY }],
      ['a blank text', { questionId: 'q1', answer: '   ', idempotencyKey: KEY }],
      ['a non-text answer', { questionId: 'q1', answer: { a: 1 }, idempotencyKey: KEY }],
    ])('rejects %s with a 400 and does not call dispatch', async (_name, body) => {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(mockAnswerRun).not.toHaveBeenCalled();
    });

    it('rejects a malformed identifier', async () => {
      const res = await post({ questionId: 'q1', optionIndex: 0, idempotencyKey: KEY }, 'bad%20id');
      expect(res.status).toBe(400);
    });

    it.each([
      ['stale', 409],
      ['answered', 409],
      ['no-question', 409],
      ['expired', 410],
      ['not-found', 404],
      ['invalid', 400],
    ])('maps the refusal %s to %i', async (code, status) => {
      mockAnswerRun.mockResolvedValue({ ok: false, code, reason: 'x' });
      const res = await post({ questionId: 'q1', optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
    });

    it('answers 502 when dispatch is unreachable', async () => {
      mockAnswerRun.mockRejectedValue(new Error('down'));
      const res = await post({ questionId: 'q1', optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('unreachable');
    });
  });

  describe('POST /api/tenant/runs/:identifier/gate/:gateId', () => {
    const post = (body, path = '/api/tenant/runs/LOR-9/gate/gate_1') =>
      request(app).post(path).send(body);

    it('requires a signed-in user', async () => {
      mockSignedIn = false;
      expect((await post({ optionIndex: 0, idempotencyKey: KEY })).status).toBe(401);
      expect(mockResolveGate).not.toHaveBeenCalled();
    });

    it('resolves with the option by position and passes the service its answer', async () => {
      mockResolveGate.mockResolvedValue({ status: 200, body: { ok: true, resolution: 'Wait' } });

      const res = await post({ optionIndex: 1, idempotencyKey: KEY });

      expect(res.status).toBe(200);
      expect(mockResolveGate).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        identifier: 'LOR-9',
        gateId: 'gate_1',
        optionIndex: 1,
        idempotencyKey: KEY,
      });
    });

    it.each([
      ['free text instead of an option', { answer: 'yes', idempotencyKey: KEY }],
      ['a negative option', { optionIndex: -1, idempotencyKey: KEY }],
      ['no idempotency key', { optionIndex: 0 }],
    ])('rejects %s', async (_name, body) => {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(mockResolveGate).not.toHaveBeenCalled();
    });

    it('passes the service refusal through with its status', async () => {
      mockResolveGate.mockResolvedValue({ status: 409, body: { ok: false, code: 'answered' } });
      const res = await post({ optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('answered');
    });

    it('answers 502 when the escalation service is unreachable', async () => {
      mockResolveGate.mockRejectedValue(new Error('down'));
      const res = await post({ optionIndex: 0, idempotencyKey: KEY });
      expect(res.status).toBe(502);
    });
  });

  describe('POST /api/tenant/runs/:identifier/gate/:gateId/link', () => {
    const post = () => request(app).post('/api/tenant/runs/LOR-9/gate/gate_1/link').send({});

    it('passes through the profile the service read from the gate', async () => {
      mockGateLink.mockResolvedValue({
        status: 200,
        body: { ok: true, profile: 'personal' },
      });
      const res = await post();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, profile: 'personal' });
      expect(mockGateLink).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        identifier: 'LOR-9',
        gateId: 'gate_1',
      });
    });
  });
});

describe('GET /api/tenant/runs/:identifier/stream: the typed events (LOR-609)', () => {
  const finished = { identifier: 'LOR-5', kind: 'issue', state: 'finished', waitingOn: null };
  const events = (text) =>
    [...text.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map(([, name, data]) => [
      name,
      JSON.parse(data),
    ]);

  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    process.env = { ...originalEnv, TENANT_RUN_POLL_MS: '5' };
  });

  it('sends the rows, the plan and the usage once, next to the lines, and closes when the run is over', async () => {
    const rows = [{ id: 't1', type: 'tool', title: '$ ls', status: 'completed' }];
    mockListRuns.mockResolvedValue([finished]);
    mockRunOutput.mockResolvedValue({
      state: 'finished',
      output: 'a\nb',
      rows,
      plan: [{ content: 'x', status: 'completed' }],
      usage: { used: 1, size: 2, costUsd: 0.1 },
      exitCode: 0,
      report: 'done',
    });
    const res = await request(app)
      .get('/api/tenant/runs/LOR-5/stream')
      .buffer(true)
      .parse((r, cb) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => cb(null, body));
      });
    const sent = events(res.body);
    const rowEvents = sent.filter(([name]) => name === 'rows');
    expect(rowEvents).toHaveLength(1);
    expect(rowEvents[0][1]).toEqual({
      rows,
      plan: [{ content: 'x', status: 'completed' }],
      usage: { used: 1, size: 2, costUsd: 0.1 },
    });
    expect(sent.find(([name]) => name === 'lines')[1].lines).toEqual(['a', 'b']);
    expect(sent.some(([name]) => name === 'end')).toBe(true);
  });

  it('sends no rows event for a run that predates the typed events', async () => {
    mockListRuns.mockResolvedValue([finished]);
    mockRunOutput.mockResolvedValue({
      state: 'finished',
      output: 'old trace',
      exitCode: 0,
      report: null,
    });
    const res = await request(app)
      .get('/api/tenant/runs/LOR-5/stream')
      .buffer(true)
      .parse((r, cb) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => cb(null, body));
      });
    expect(events(res.body).some(([name]) => name === 'rows')).toBe(false);
  });
});

describe('the conversation reads: the runs of one conversation, the sidebar counts, the transcript in pages (LOR-710, LOR-711)', () => {
  const CONVERSATION = '5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10';

  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    process.env = { ...originalEnv };
  });

  describe('GET /api/tenant/runs?conversationId=', () => {
    it("asks dispatch for that conversation's runs only, and answers what it says", async () => {
      mockListRuns.mockResolvedValue([{ identifier: 'LOR-1', conversationId: CONVERSATION }]);
      const res = await request(app)
        .get('/api/tenant/runs')
        .query({ conversationId: CONVERSATION });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ identifier: 'LOR-1', conversationId: CONVERSATION }]);
      expect(mockListRuns).toHaveBeenCalledWith(
        { id: 'user-1', role: 'USER' },
        { conversationId: CONVERSATION },
      );
    });

    it('asks for every run, as before, when there is no conversation', async () => {
      mockListRuns.mockResolvedValue([]);
      await request(app).get('/api/tenant/runs');
      expect(mockListRuns).toHaveBeenCalledWith({ id: 'user-1', role: 'USER' });
    });

    it('refuses a conversation id that is not one, before dispatch is asked', async () => {
      for (const bad of ['../etc', 'abc', '', `${CONVERSATION}x`]) {
        const res = await request(app).get('/api/tenant/runs').query({ conversationId: bad });
        expect(res.status).toBe(400);
      }
      const twice = await request(app).get(
        `/api/tenant/runs?conversationId=${CONVERSATION}&conversationId=${CONVERSATION}`,
      );
      expect(twice.status).toBe(400);
      expect(mockListRuns).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/tenant/runs/counts', () => {
    it('answers the counts dispatch gives for the signed-in user, in its order', async () => {
      const counts = [
        { conversationId: CONVERSATION, live: 2, waiting: 1, unseenEnded: 0 },
        { conversationId: 'b', live: 0, waiting: 0, unseenEnded: 3 },
      ];
      mockRunCounts.mockResolvedValue(counts);
      const res = await request(app).get('/api/tenant/runs/counts');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(counts);
      expect(mockRunCounts).toHaveBeenCalledWith({ id: 'user-1', role: 'USER' });
    });

    it('requires a signed-in user, and says so when dispatch is unreachable', async () => {
      mockRunCounts.mockRejectedValue(new Error('down'));
      expect((await request(app).get('/api/tenant/runs/counts')).status).toBe(502);
      mockSignedIn = false;
      expect((await request(app).get('/api/tenant/runs/counts')).status).toBe(401);
    });
  });

  describe('GET /api/tenant/runs/:id/events', () => {
    const page = {
      ok: true,
      identifier: 'LOR-1',
      state: 'running',
      finished: false,
      events: [{ seq: 4, type: 'message' }],
      nextCursor: 4,
      more: false,
    };

    it('passes the cursor and the limit on and answers the page', async () => {
      mockRunEvents.mockResolvedValue(page);
      const res = await request(app)
        .get('/api/tenant/runs/LOR-1/events')
        .query({ cursor: '3', limit: '50' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(page);
      expect(mockRunEvents).toHaveBeenCalledWith({ id: 'user-1', role: 'USER' }, 'LOR-1', {
        cursor: 3,
        limit: 50,
      });
    });

    it('starts at 0 and leaves the page size to dispatch when neither is given', async () => {
      mockRunEvents.mockResolvedValue(page);
      await request(app).get('/api/tenant/runs/LOR-1/events');
      expect(mockRunEvents).toHaveBeenCalledWith({ id: 'user-1', role: 'USER' }, 'LOR-1', {
        cursor: 0,
        limit: undefined,
      });
    });

    it("answers 404 for a run that is not the signed-in user's, as dispatch says", async () => {
      mockRunEvents.mockResolvedValue({
        ok: false,
        code: 'not-found',
        reason: 'no assignment recorded for LOR-9',
      });
      const res = await request(app).get('/api/tenant/runs/LOR-9/events');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        ok: false,
        code: 'not-found',
        reason: 'no assignment recorded for LOR-9',
      });
    });

    it('refuses a malformed identifier, cursor or limit before dispatch is asked', async () => {
      for (const query of [
        { cursor: '-1' },
        { cursor: 'x' },
        { cursor: '1.5' },
        { limit: '0' },
        { limit: '1001' },
        { limit: 'many' },
      ]) {
        const res = await request(app).get('/api/tenant/runs/LOR-1/events').query(query);
        expect(res.status).toBe(400);
      }
      expect((await request(app).get('/api/tenant/runs/bad%20id/events')).status).toBe(400);
      expect(mockRunEvents).not.toHaveBeenCalled();
    });

    it('requires a signed-in user, and says so when dispatch is unreachable', async () => {
      mockRunEvents.mockRejectedValue(new Error('down'));
      expect((await request(app).get('/api/tenant/runs/LOR-1/events')).status).toBe(502);
      mockSignedIn = false;
      expect((await request(app).get('/api/tenant/runs/LOR-1/events')).status).toBe(401);
    });
  });
  describe('stop, write to, retry and read the changes of a run (LOR-1050, LOR-1051)', () => {
    const KEY2 = 'tap-0002-abcdef';

    it('stops a run as the signed-in user and tells their devices', async () => {
      mockStopRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: true });
      const res = await request(app).post('/api/tenant/runs/LOR-1/stop').send({});
      expect(res.status).toBe(200);
      expect(mockStopRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), 'LOR-1');
      expect(mockAnnounce).toHaveBeenCalledWith('user-1', ['LOR-1']);
    });

    it('does not announce a stop that changed nothing', async () => {
      mockStopRun.mockResolvedValue({ ok: true, identifier: 'LOR-1', changed: false });
      expect((await request(app).post('/api/tenant/runs/LOR-1/stop').send({})).status).toBe(200);
      expect(mockAnnounce).not.toHaveBeenCalled();
    });

    it("answers another person's run as one that does not exist, for each of the three actions", async () => {
      const gone = { ok: false, code: 'not-found', reason: 'no assignment recorded for LOR-1' };
      mockStopRun.mockResolvedValue(gone);
      mockMessageRun.mockResolvedValue(gone);
      mockRetryRun.mockResolvedValue(gone);
      mockRunChanges.mockResolvedValue(gone);
      const stop = await request(app).post('/api/tenant/runs/LOR-1/stop').send({});
      const note = await request(app)
        .post('/api/tenant/runs/LOR-1/message')
        .send({ text: 'hi', idempotencyKey: KEY });
      const retry = await request(app)
        .post('/api/tenant/runs/LOR-1/retry')
        .send({ idempotencyKey: KEY });
      const changes = await request(app).get('/api/tenant/runs/LOR-1/changes');
      expect([stop.status, note.status, retry.status, changes.status]).toEqual([
        404, 404, 404, 404,
      ]);
      expect(stop.body).toMatchObject({ ok: false, code: 'not-found' });
      expect(mockAnnounce).not.toHaveBeenCalled();
    });

    it('maps what dispatch refuses to a status the client can tell apart', async () => {
      for (const [code, status] of [
        ['not-live', 409],
        ['starting', 409],
        ['not-running', 409],
      ]) {
        mockStopRun.mockResolvedValueOnce({ ok: false, code, reason: code });
        const res = await request(app).post('/api/tenant/runs/LOR-1/stop').send({});
        expect([res.status, res.body.code]).toEqual([status, code]);
      }
      for (const code of ['live', 'not-failed', 'already-retried', 'refused']) {
        mockRetryRun.mockResolvedValueOnce({ ok: false, code, reason: 'agent limit reached' });
        const res = await request(app)
          .post('/api/tenant/runs/LOR-1/retry')
          .send({ idempotencyKey: KEY2 });
        expect([res.status, res.body.code, res.body.reason]).toEqual([
          409,
          code,
          'agent limit reached',
        ]);
      }
    });

    it('sends the note and the key to dispatch and refuses an empty, long or keyless one before dispatch is asked', async () => {
      mockMessageRun.mockResolvedValue({ ok: true, id: 'abc', at: 'now', repeated: false });
      const ok = await request(app)
        .post('/api/tenant/runs/LOR-1/message')
        .send({ text: 'leave staging alone', idempotencyKey: KEY });
      expect(ok.status).toBe(200);
      expect(mockMessageRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        'LOR-1',
        {
          text: 'leave staging alone',
          idempotencyKey: KEY,
        },
      );
      mockMessageRun.mockClear();
      for (const body of [
        { idempotencyKey: KEY },
        { text: '   ', idempotencyKey: KEY },
        { text: 'x'.repeat(4001), idempotencyKey: KEY },
        { text: 'hi' },
        { text: 'hi', idempotencyKey: 'short' },
      ]) {
        const res = await request(app).post('/api/tenant/runs/LOR-1/message').send(body);
        expect(res.status).toBe(400);
      }
      expect(mockMessageRun).not.toHaveBeenCalled();
    });

    it('does not announce a note that was a repeat of the first, and announces a new retry on both runs', async () => {
      mockMessageRun.mockResolvedValue({ ok: true, id: 'abc', repeated: true });
      await request(app)
        .post('/api/tenant/runs/LOR-1/message')
        .send({ text: 'hi', idempotencyKey: KEY });
      expect(mockAnnounce).not.toHaveBeenCalled();
      mockRetryRun.mockResolvedValue({ ok: true, identifier: 'task-new', repeated: false });
      const res = await request(app)
        .post('/api/tenant/runs/task-old/retry')
        .send({ idempotencyKey: KEY });
      expect(res.body).toMatchObject({ ok: true, identifier: 'task-new' });
      expect(mockAnnounce).toHaveBeenCalledWith('user-1', ['task-old', 'task-new']);
    });

    it('requires a key to retry, a well-formed identifier, a signed-in user, and says so when dispatch is down', async () => {
      expect((await request(app).post('/api/tenant/runs/LOR-1/retry').send({})).status).toBe(400);
      expect((await request(app).post('/api/tenant/runs/bad%20id/stop').send({})).status).toBe(400);
      expect((await request(app).get('/api/tenant/runs/bad%20id/changes')).status).toBe(400);
      expect(mockRetryRun).not.toHaveBeenCalled();
      expect(mockStopRun).not.toHaveBeenCalled();
      mockStopRun.mockRejectedValue(new Error('down'));
      expect((await request(app).post('/api/tenant/runs/LOR-1/stop').send({})).status).toBe(502);
      mockSignedIn = false;
      expect((await request(app).post('/api/tenant/runs/LOR-1/stop').send({})).status).toBe(401);
    });

    it('answers the changes of a branch git can no longer read as an answer that still carries the pull request', async () => {
      mockRunChanges.mockResolvedValue({
        ok: false,
        code: 'gone',
        reason: 'the branch is gone',
        pullRequest: { number: 7, url: 'https://github.com/acme/app/pull/7', state: 'merged' },
      });
      const res = await request(app).get('/api/tenant/runs/LOR-1/changes');
      expect(res.status).toBe(200);
      expect(res.body.pullRequest.state).toBe('merged');
    });
  });

  describe("one sub-agent of a run, and the agent's plan and question (LOR-1116, LOR-1117)", () => {
    it('writes to a running sub-agent as the signed-in user, and refuses an empty, long or malformed one before dispatch is asked', async () => {
      mockSubagentMessage.mockResolvedValue({
        ok: true,
        identifier: 'LOR-1',
        subagentId: 'OmpWorker',
        changed: true,
      });
      const ok = await request(app)
        .post('/api/tenant/runs/LOR-1/subagents/OmpWorker/message')
        .send({ text: 'keep the old signature' });
      expect(ok.status).toBe(200);
      expect(mockSubagentMessage).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        'LOR-1',
        {
          subagentId: 'OmpWorker',
          text: 'keep the old signature',
        },
      );
      expect(mockAnnounce).toHaveBeenCalledWith('user-1', ['LOR-1']);
      mockSubagentMessage.mockClear();
      for (const [path, body] of [
        ['/api/tenant/runs/LOR-1/subagents/OmpWorker/message', {}],
        ['/api/tenant/runs/LOR-1/subagents/OmpWorker/message', { text: '  ' }],
        ['/api/tenant/runs/LOR-1/subagents/OmpWorker/message', { text: 'x'.repeat(4001) }],
        ['/api/tenant/runs/LOR-1/subagents/bad%20name/message', { text: 'hi' }],
        ['/api/tenant/runs/LOR-1/subagents/..%2Fx/message', { text: 'hi' }],
      ]) {
        expect((await request(app).post(path).send(body)).status).toBe(400);
      }
      expect(mockSubagentMessage).not.toHaveBeenCalled();
    });

    it('stops one sub-agent, tells the devices only when it changed something, and answers a run that is not theirs as not found', async () => {
      mockSubagentStop.mockResolvedValue({
        ok: true,
        identifier: 'LOR-1',
        subagentId: 'sub-b',
        changed: true,
      });
      expect(
        (await request(app).post('/api/tenant/runs/LOR-1/subagents/sub-b/stop').send({})).status,
      ).toBe(200);
      expect(mockSubagentStop).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        'LOR-1',
        { subagentId: 'sub-b' },
      );
      expect(mockAnnounce).toHaveBeenCalledTimes(1);
      mockSubagentStop.mockResolvedValue({
        ok: true,
        identifier: 'LOR-1',
        subagentId: 'sub-b',
        changed: false,
      });
      expect(
        (await request(app).post('/api/tenant/runs/LOR-1/subagents/sub-b/stop').send({})).status,
      ).toBe(200);
      expect(mockAnnounce).toHaveBeenCalledTimes(1);
      mockSubagentStop.mockResolvedValue({ ok: false, code: 'not-found', reason: 'no assignment' });
      expect(
        (await request(app).post('/api/tenant/runs/LOR-9/subagents/sub-b/stop').send({})).status,
      ).toBe(404);
      mockSubagentStop.mockResolvedValue({ ok: false, code: 'unreachable', reason: 'no answer' });
      expect(
        (await request(app).post('/api/tenant/runs/LOR-1/subagents/sub-b/stop').send({})).status,
      ).toBe(502);
      mockSubagentMessage.mockResolvedValue({
        ok: false,
        code: 'refused',
        reason: 'Subagent not running: sub-b',
      });
      const refused = await request(app)
        .post('/api/tenant/runs/LOR-1/subagents/sub-b/message')
        .send({ text: 'hi' });
      expect([refused.status, refused.body.reason]).toEqual([409, 'Subagent not running: sub-b']);
      mockSignedIn = false;
      expect(
        (await request(app).post('/api/tenant/runs/LOR-1/subagents/sub-b/stop').send({})).status,
      ).toBe(401);
    });

    it('reads the plan or the form from the escalation service for the gate the run holds, and passes its answer through', async () => {
      mockGateForm.mockResolvedValue({
        status: 200,
        body: { ok: true, kind: 'plan', form: { title: 'x', plan: '# Plan' } },
      });
      const res = await request(app).post('/api/tenant/runs/LOR-9/gate/gate_1/form').send({});
      expect([res.status, res.body.form.title]).toEqual([200, 'x']);
      expect(mockGateForm).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        identifier: 'LOR-9',
        gateId: 'gate_1',
      });
      mockGateForm.mockResolvedValue({ status: 409, body: { ok: false, code: 'answered' } });
      expect(
        (await request(app).post('/api/tenant/runs/LOR-9/gate/gate_1/form').send({})).status,
      ).toBe(409);
      expect(
        (await request(app).post('/api/tenant/runs/LOR-9/gate/bad%20id/form').send({})).status,
      ).toBe(400);
    });

    it("sends the person's answer to a plan or a form, with its key, and refuses one with no answer or no key before the service is asked", async () => {
      mockAnswerGateForm.mockResolvedValue({ status: 200, body: { ok: true, replay: false } });
      const answer = { action: 'refine', feedback: 'tests first' };
      const ok = await request(app)
        .post('/api/tenant/runs/LOR-9/gate/gate_1/answer')
        .send({ answer, idempotencyKey: KEY });
      expect(ok.status).toBe(200);
      expect(mockAnswerGateForm).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        identifier: 'LOR-9',
        gateId: 'gate_1',
        answer,
        idempotencyKey: KEY,
      });
      mockAnswerGateForm.mockClear();
      for (const body of [
        { idempotencyKey: KEY },
        { answer: 'approve', idempotencyKey: KEY },
        { answer: ['approve'], idempotencyKey: KEY },
        { answer: { action: 'approve' } },
        { answer: { action: 'approve' }, idempotencyKey: 'short' },
      ]) {
        expect(
          (await request(app).post('/api/tenant/runs/LOR-9/gate/gate_1/answer').send(body)).status,
        ).toBe(400);
      }
      expect(mockAnswerGateForm).not.toHaveBeenCalled();
      mockAnswerGateForm.mockResolvedValue({ status: 409, body: { ok: false, code: 'answered' } });
      const late = await request(app)
        .post('/api/tenant/runs/LOR-9/gate/gate_1/answer')
        .send({ answer: { action: 'approve' }, idempotencyKey: KEY });
      expect([late.status, late.body.code]).toEqual([409, 'answered']);
      mockAnswerGateForm.mockRejectedValue(new Error('down'));
      expect(
        (
          await request(app)
            .post('/api/tenant/runs/LOR-9/gate/gate_1/answer')
            .send({ answer: { action: 'approve' }, idempotencyKey: KEY })
        ).status,
      ).toBe(502);
    });
  });
});
