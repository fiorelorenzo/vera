const http = require('http');
const express = require('express');
const request = require('supertest');

const mockListAsks = jest.fn();
const mockOpenAsksStream = jest.fn();
const mockSubmitSecret = jest.fn();
const mockCancelSecret = jest.fn();
const mockAnswerAsk = jest.fn();
const mockRecordAnsweredQuestion = jest.fn();
const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
let mockSignedIn = true;
let mockUnidentified = false;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));
jest.mock('~/server/services/tenantIdentityGuard', () => ({
  requireIdentity: () => (req, res, next) =>
    mockUnidentified
      ? res.status(401).json({ error: 'no signed identity for this session' })
      : next(),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  listAsks: (...args) => mockListAsks(...args),
  openAsksStream: (...args) => mockOpenAsksStream(...args),
  submitSecret: (...args) => mockSubmitSecret(...args),
  cancelSecret: (...args) => mockCancelSecret(...args),
  answerAsk: (...args) => mockAnswerAsk(...args),
}));
jest.mock('~/server/services/approvalLedger', () => ({
  recordAnsweredQuestion: (...args) => mockRecordAnsweredQuestion(...args),
}));
jest.mock('@librechat/data-schemas', () => ({ logger: mockLogger }));

const router = require('../tenantAsks');

const app = express();
app.use(express.json());
app.use('/api/tenant/asks', router);

const KEY = 'tap-0001-abcdef';
const GATE = 'gate-0a1b2c3d-0000-4000-8000-000000000001';
/** A value no other string in this file contains: the assertions look for it everywhere it must not be. */
const CANARY = 'Zq9-canary-PASSWORD-7731';

describe('tenant asks: the head answers a question in its own card', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockUnidentified = false;
  });

  describe('GET /api/tenant/asks/stream', () => {
    const listen = () =>
      new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () =>
          resolve({
            port: server.address().port,
            close: () => new Promise((done) => server.close(done)),
          }),
        );
      });

    it("relays the service's asks events as they come, for the signed-in person, and lets go upstream when the page leaves", async () => {
      let aborted = false;
      mockOpenAsksStream.mockImplementation(async (_user, signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: asks\ndata: {}\n\n'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      });
      const proxy = await listen();
      const text = await new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${proxy.port}/api/tenant/asks/stream`, (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toContain('text/event-stream');
          let body = '';
          res.on('data', (chunk) => {
            body += chunk.toString();
            if (body.includes('\n\n')) {
              req.destroy();
              resolve(body);
            }
          });
        });
        req.on('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
      });
      expect(text).toBe('event: asks\ndata: {}\n\n');
      expect(mockOpenAsksStream).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        expect.anything(),
      );
      await new Promise((resolve) => {
        const check = () => (aborted ? resolve() : setTimeout(check, 10));
        check();
      });
      await proxy.close();
    });

    it('needs a signed-in user and a signed identity, and reaches nothing without them', async () => {
      mockSignedIn = false;
      expect((await request(app).get('/api/tenant/asks/stream')).status).toBe(401);
      mockSignedIn = true;
      mockUnidentified = true;
      expect((await request(app).get('/api/tenant/asks/stream')).status).toBe(401);
      expect(mockOpenAsksStream).not.toHaveBeenCalled();
    });

    it('answers 502 when the service is unreachable or refuses the stream, and 401 when this user cannot be signed', async () => {
      mockOpenAsksStream.mockRejectedValue(new Error('connect ECONNREFUSED'));
      expect((await request(app).get('/api/tenant/asks/stream')).status).toBe(502);
      mockOpenAsksStream.mockResolvedValue(new Response('no', { status: 403 }));
      expect((await request(app).get('/api/tenant/asks/stream')).status).toBe(502);
      mockOpenAsksStream.mockRejectedValue(
        Object.assign(new Error('unidentified'), { unidentified: true }),
      );
      expect((await request(app).get('/api/tenant/asks/stream')).status).toBe(401);
    });
  });

  describe('GET /api/tenant/asks', () => {
    it("lists the signed-in person's questions as the service reports them, never cached", async () => {
      mockListAsks.mockResolvedValue({
        status: 200,
        body: {
          ok: true,
          asks: [{ id: GATE, kind: 'password', status: 'pending', host: 'a.example' }],
        },
      });
      const res = await request(app).get('/api/tenant/asks');
      expect(res.status).toBe(200);
      expect(res.body.asks[0].id).toBe(GATE);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(mockListAsks).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }));
    });

    it('requires a signed-in user and a signed identity, and reaches nothing without them', async () => {
      mockSignedIn = false;
      expect((await request(app).get('/api/tenant/asks')).status).toBe(401);
      mockSignedIn = true;
      mockUnidentified = true;
      expect((await request(app).get('/api/tenant/asks')).status).toBe(401);
      expect(mockListAsks).not.toHaveBeenCalled();
    });

    it('answers 502 when the escalation service cannot be reached', async () => {
      mockListAsks.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const res = await request(app).get('/api/tenant/asks');
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('unreachable');
    });
  });

  describe('POST /api/tenant/asks/:gateId/secret', () => {
    const post = (body, id = GATE) => request(app).post(`/api/tenant/asks/${id}/secret`).send(body);

    it('hands the typed value to the service as the signed-in user and returns no value', async () => {
      mockSubmitSecret.mockResolvedValue({
        status: 200,
        body: { ok: true, length: CANARY.length },
      });
      const res = await post({ value: CANARY });
      expect(res.status).toBe(200);
      expect(mockSubmitSecret).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        gateId: GATE,
        value: CANARY,
      });
      expect(JSON.stringify(res.body)).not.toContain(CANARY);
    });

    it('never writes the value to a log, whether the service answers, refuses or is down', async () => {
      mockSubmitSecret.mockResolvedValueOnce({
        status: 422,
        body: { ok: false, code: 'badValue' },
      });
      await post({ value: CANARY });
      mockSubmitSecret.mockRejectedValueOnce(new Error(`boom ${CANARY.slice(0, 3)}`));
      await post({ value: CANARY });
      const written = JSON.stringify(Object.values(mockLogger).flatMap((fn) => fn.mock.calls));
      expect(written).not.toContain(CANARY);
    });

    it("passes the service's refusals through with their status", async () => {
      mockSubmitSecret.mockResolvedValue({ status: 404, body: { ok: false, code: 'no-ask' } });
      const res = await post({ value: CANARY });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('no-ask');
    });

    it('refuses a malformed id or a value that is not a string, before the service', async () => {
      expect((await post({ value: CANARY }, 'a b')).status).toBe(400);
      expect((await post({ value: 42 })).status).toBe(400);
      expect((await post({})).status).toBe(400);
      expect((await post({ value: '' })).status).toBe(400);
      expect((await post({ value: 'x'.repeat(5000) })).status).toBe(400);
      expect(mockSubmitSecret).not.toHaveBeenCalled();
    });

    it('requires a signed-in user', async () => {
      mockSignedIn = false;
      expect((await post({ value: CANARY })).status).toBe(401);
      expect(mockSubmitSecret).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/tenant/asks/:gateId/cancel', () => {
    it('declines the request as the signed-in user', async () => {
      mockCancelSecret.mockResolvedValue({ status: 200, body: { ok: true } });
      const res = await request(app).post(`/api/tenant/asks/${GATE}/cancel`).send({});
      expect(res.status).toBe(200);
      expect(mockCancelSecret).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        gateId: GATE,
      });
    });
  });

  describe('POST /api/tenant/asks/:gateId/answer', () => {
    const post = (body) => request(app).post(`/api/tenant/asks/${GATE}/answer`).send(body);

    it('carries an option by position with the idempotency key', async () => {
      mockAnswerAsk.mockResolvedValue({ status: 200, body: { ok: true } });
      const res = await post({ optionIndex: 1, idempotencyKey: KEY });
      expect(res.status).toBe(200);
      expect(mockAnswerAsk).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        gateId: GATE,
        optionIndex: 1,
        text: undefined,
        idempotencyKey: KEY,
      });
    });

    it('writes an answered question of Vera Code to the ledger and keeps that from the page', async () => {
      const asked = { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' };
      mockAnswerAsk.mockResolvedValue({ status: 200, body: { ok: true, gateId: GATE, asked } });

      const res = await post({ optionIndex: 0, idempotencyKey: KEY });

      expect(res.body).toEqual({ ok: true, gateId: GATE });
      expect(mockRecordAnsweredQuestion).toHaveBeenCalledWith({
        userId: 'user-1',
        gateId: GATE,
        asked,
      });
    });

    it('records nothing for a refused answer or a question of another kind', async () => {
      mockAnswerAsk.mockResolvedValueOnce({ status: 400, body: { ok: false, code: 'invalid' } });
      mockAnswerAsk.mockResolvedValueOnce({ status: 200, body: { ok: true, gateId: GATE } });

      await post({ optionIndex: 0, idempotencyKey: KEY });
      await post({ optionIndex: 0, idempotencyKey: KEY });

      expect(mockRecordAnsweredQuestion).not.toHaveBeenCalled();
    });

    it('carries a line of text for a gate that offered no options', async () => {
      mockAnswerAsk.mockResolvedValue({ status: 200, body: { ok: true } });
      await post({ text: 'use the second account', idempotencyKey: KEY });
      expect(mockAnswerAsk).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ text: 'use the second account', optionIndex: undefined }),
      );
    });

    it('refuses bodies that are not exactly one answer, before the service', async () => {
      expect((await post({ idempotencyKey: KEY })).status).toBe(400);
      expect((await post({ optionIndex: 0, text: 'x', idempotencyKey: KEY })).status).toBe(400);
      expect((await post({ optionIndex: -1, idempotencyKey: KEY })).status).toBe(400);
      expect((await post({ optionIndex: 1.5, idempotencyKey: KEY })).status).toBe(400);
      expect((await post({ text: '   ', idempotencyKey: KEY })).status).toBe(400);
      expect((await post({ optionIndex: 0 })).status).toBe(400);
      expect(mockAnswerAsk).not.toHaveBeenCalled();
    });

    it('reports a service that is not reachable as unreachable, and one that signs nobody as 401', async () => {
      mockAnswerAsk.mockRejectedValueOnce(new Error('down'));
      expect((await post({ optionIndex: 0, idempotencyKey: KEY })).status).toBe(502);
      mockAnswerAsk.mockRejectedValueOnce(Object.assign(new Error('x'), { unidentified: true }));
      expect((await post({ optionIndex: 0, idempotencyKey: KEY })).status).toBe(401);
    });
  });
});
