const http = require('http');
const express = require('express');
const request = require('supertest');

const mockRequestHandoff = jest.fn();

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
jest.mock('~/server/services/TenantEscalationClient', () => ({
  requestHandoff: (...a) => mockRequestHandoff(...a),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const browserRouter = require('../tenantBrowser');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use(express.json());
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
      ...IDENTITY_ENV,
      TENANT_BROWSER_PANEL: 'true',
    };
  });
  afterAll(() => {
    process.env = originalEnv;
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
      const uids = seen.map((s) => claimsOf(s.headers['x-vera-identity']));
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

    it("handoff start passes the caller's user to the escalation service", async () => {
      mockRequestHandoff.mockResolvedValue({ granted: true, deadline: null });
      await request(app)
        .post('/api/tenant/browser/handoff')
        .set('x-test-user', as(ada))
        .send({ profile: 'personal' });
      expect(mockRequestHandoff.mock.calls[0][0]).toMatchObject({ id: 'user-ada' });
    });
  });
});
