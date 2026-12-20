const http = require('http');
const express = require('express');
const request = require('supertest');

const mockRequestHandoff = jest.fn();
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
jest.mock('~/server/services/TenantEscalationClient', () => ({
  requestHandoff: (...args) => mockRequestHandoff(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantBrowser');
const tickets = require('~/server/services/tenantScreenTickets');

const app = express();
app.use(express.json());
app.use('/api/tenant/browser', router);

const KEY = 'gate-key-0001';
const TAB = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40),
]);
const STATE = {
  at: 1,
  profiles: [{ name: 'browser', running: true, tabs: [] }],
};
const originalEnv = { ...process.env };

/** The host's live service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = { requests: [], aborted: 0, open: 0 };
  const behaviour = {
    picture: (_req, res) => {
      res.setHeader('Content-Type', 'image/jpeg');
      res.end(JPEG);
    },
    logo: (_req, res) => {
      res.setHeader('Content-Type', 'image/png');
      res.end(PNG);
    },
    stream: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: state\ndata: ${JSON.stringify(STATE)}\n\n`);
    },
  };
  const server = http.createServer((req, res) => {
    seen.requests.push({ url: req.url, headers: req.headers });
    if (req.url.startsWith('/live/stream') || req.url === '/live/activity') {
      seen.open += 1;
      res.on('close', () => {
        seen.open -= 1;
        seen.aborted += 1;
      });
      return behaviour.stream(req, res);
    }
    if (req.url.startsWith('/live/picture/')) {
      return behaviour.picture(req, res);
    }
    if (req.url.startsWith('/live/logo/')) {
      return behaviour.logo(req, res);
    }
    if (req.url === '/live/palette') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify({ palette: { graphite: { fg: 'ink', bg: 'ground', ring: 'edge' } } }),
      );
    }
    res.statusCode = 404;
    return res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        seen,
        behaviour,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      }),
    );
  });
}

/** Serves the router on a real port, since supertest holds a streaming response until it ends. */
function listen() {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      }),
    );
  });
}

const until = async (check, ms = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) {
      throw new Error('timed out waiting for the condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('tenant browser: the live browser panel routes', () => {
  let upstream;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSignedIn = true;
    upstream = await startUpstream();
    process.env = {
      ...originalEnv,
      TENANT_BROWSER_PANEL: 'true',
      TENANT_BROWSER_LIVE_URL: upstream.url,
      BROWSER_GATE_KEY: KEY,
    };
  });

  afterEach(async () => {
    upstream.server.closeAllConnections();
    await upstream.close();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('the switch and the session', () => {
    it.each([
      ['GET', '/api/tenant/browser/stream?pictures=0'],
      ['GET', '/api/tenant/browser/activity'],
      ['GET', `/api/tenant/browser/picture/browser/${TAB}`],
      ['GET', '/api/tenant/browser/logo/browser/example.com'],
      ['GET', '/api/tenant/browser/palette'],
      ['POST', '/api/tenant/browser/handoff'],
    ])('answers 404 on %s %s with the switch off, signed in or not', async (method, url) => {
      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await request(app)[method.toLowerCase()](url)).status).toBe(404);
      mockSignedIn = false;
      expect((await request(app)[method.toLowerCase()](url)).status).toBe(404);
      delete process.env.TENANT_BROWSER_PANEL;
      expect((await request(app)[method.toLowerCase()](url)).status).toBe(404);
      expect(upstream.seen.requests).toHaveLength(0);
      expect(mockRequestHandoff).not.toHaveBeenCalled();
    });

    it.each([
      ['GET', '/api/tenant/browser/stream?pictures=0'],
      ['GET', '/api/tenant/browser/activity'],
      ['GET', `/api/tenant/browser/picture/browser/${TAB}`],
      ['POST', '/api/tenant/browser/handoff'],
    ])('requires a signed-in user on %s %s', async (method, url) => {
      mockSignedIn = false;
      const res = await request(app)[method.toLowerCase()](url).send({ profile: 'personal' });
      expect(res.status).toBe(401);
      expect(upstream.seen.requests).toHaveLength(0);
      expect(mockRequestHandoff).not.toHaveBeenCalled();
    });
  });

  describe('GET /stream', () => {
    it.each(['', '?pictures=2', '?pictures=true', '?pictures=1&pictures=0'])(
      'refuses the query %j before it reaches the service',
      async (query) => {
        const res = await request(app).get(`/api/tenant/browser/stream${query}`);
        expect(res.status).toBe(400);
        expect(upstream.seen.requests).toHaveLength(0);
      },
    );

    it('passes the state events through, with the key, and aborts upstream when the page leaves', async () => {
      const proxy = await listen();
      const received = await new Promise((resolve, reject) => {
        let text = '';
        const req = http.get(
          `http://127.0.0.1:${proxy.port}/api/tenant/browser/stream?pictures=1`,
          (res) => {
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('text/event-stream');
            res.on('data', (chunk) => {
              text += chunk.toString();
              if (text.includes('\n\n')) {
                req.destroy();
                resolve(text);
              }
            });
          },
        );
        req.on('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
      });

      expect(received).toBe(`event: state\ndata: ${JSON.stringify(STATE)}\n\n`);
      expect(upstream.seen.requests[0].url).toBe('/live/stream?pictures=1');
      expect(upstream.seen.requests[0].headers['x-browser-gate-key']).toBe(KEY);
      expect(upstream.seen.requests[0].headers.origin).toBeUndefined();
      await until(() => upstream.seen.aborted === 1);
      expect(upstream.seen.open).toBe(0);
      await proxy.close();
    });

    it('asks for no pictures when the page says so', async () => {
      const proxy = await listen();
      await new Promise((resolve) => {
        const req = http.get(
          `http://127.0.0.1:${proxy.port}/api/tenant/browser/stream?pictures=0`,
          (res) => {
            res.once('data', () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on('error', () => undefined);
      });
      expect(upstream.seen.requests[0].url).toBe('/live/stream?pictures=0');
      await until(() => upstream.seen.aborted === 1);
      await proxy.close();
    });

    it('closes toward the page when the service ends the stream', async () => {
      upstream.behaviour.stream = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('event: state\ndata: {}\n\n');
      };
      const res = await request(app).get('/api/tenant/browser/stream?pictures=0');
      expect(res.status).toBe(200);
      expect(res.text).toBe('event: state\ndata: {}\n\n');
    });

    it('answers 502 JSON when the service is unreachable', async () => {
      process.env.TENANT_BROWSER_LIVE_URL = 'http://127.0.0.1:1';
      const res = await request(app).get('/api/tenant/browser/stream?pictures=0');
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/unreachable/);
    });

    it('answers 502 when the service refuses the stream, and when none is configured', async () => {
      upstream.behaviour.stream = (_req, res) => {
        res.statusCode = 401;
        res.end();
      };
      expect((await request(app).get('/api/tenant/browser/stream?pictures=0')).status).toBe(502);

      delete process.env.BROWSER_GATE_KEY;
      expect((await request(app).get('/api/tenant/browser/stream?pictures=0')).status).toBe(502);
    });
  });

  describe('GET /activity', () => {
    it('relays the light activity feed with the key and the signed identity, and aborts upstream when the page leaves', async () => {
      upstream.behaviour.stream = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: activity\ndata: {"at":1,"profiles":[]}\n\n');
      };
      const proxy = await listen();
      const received = await new Promise((resolve, reject) => {
        let text = '';
        const req = http.get(
          `http://127.0.0.1:${proxy.port}/api/tenant/browser/activity`,
          (res) => {
            expect(res.statusCode).toBe(200);
            res.on('data', (chunk) => {
              text += chunk.toString();
              if (text.includes('\n\n')) {
                req.destroy();
                resolve(text);
              }
            });
          },
        );
        req.on('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
      });
      expect(received).toBe('event: activity\ndata: {"at":1,"profiles":[]}\n\n');
      expect(upstream.seen.requests[0].url).toBe('/live/activity');
      expect(upstream.seen.requests[0].headers['x-browser-gate-key']).toBe(KEY);
      await until(() => upstream.seen.aborted === 1);
      await proxy.close();
    });
  });

  describe('GET /picture/:profile/:tab', () => {
    const get = (profile = 'browser-work', tab = TAB) =>
      request(app).get(`/api/tenant/browser/picture/${profile}/${tab}`).buffer(true);

    it('passes a JPEG through, never cached, asking the service for exactly that tab', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(Buffer.from(res.body).equals(JPEG)).toBe(true);
      expect(upstream.seen.requests[0].url).toBe(`/live/picture/browser-work/${TAB}`);
      expect(upstream.seen.requests[0].headers['x-browser-gate-key']).toBe(KEY);
    });

    it.each([
      ['an upper-case profile', 'Browser', TAB],
      ['a profile with a dot', 'browser.x', TAB],
      ['a profile of 41 characters', 'a'.repeat(41), TAB],
      ['a short tab id', 'browser', 'ABCD'],
      ['a lower-case tab id', 'browser', TAB.toLowerCase()],
      ['a tab id with a non-hex letter', 'browser', `G${TAB.slice(1)}`],
    ])('refuses %s without reaching the service', async (_label, profile, tab) => {
      const res = await get(profile, tab);
      expect(res.status).toBe(400);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('maps a missing picture to 404', async () => {
      upstream.behaviour.picture = (_req, res) => {
        res.statusCode = 404;
        res.end('nothing');
      };
      expect((await get()).status).toBe(404);
    });

    it('does not pass anything that is not a JPEG, and maps a failure to 502', async () => {
      upstream.behaviour.picture = (_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<script>alert(1)</script>');
      };
      expect((await get()).status).toBe(502);

      upstream.behaviour.picture = (_req, res) => {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'image/jpeg');
        res.end(JPEG);
      };
      expect((await get()).status).toBe(502);

      process.env.TENANT_BROWSER_LIVE_URL = 'http://127.0.0.1:1';
      expect((await get()).status).toBe(502);
    });
  });

  describe('POST /handoff', () => {
    const post = (body) => request(app).post('/api/tenant/browser/handoff').send(body);

    it('starts the handoff for the named profile and returns the deadline, never a link', async () => {
      mockRequestHandoff.mockResolvedValue({
        granted: true,
        link: 'https://screen.example/h/abc',
        deadline: '2026-10-19T12:00:00Z',
        ignored: 'x',
      });
      const res = await post({ profile: 'personal', conversationId: 'c-1' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ granted: true, deadline: '2026-10-19T12:00:00Z' });
      expect(mockRequestHandoff).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
        profile: 'personal',
        conversationId: 'c-1',
      });
    });

    describe('with a ticket asked for (`withTicket`)', () => {
      beforeEach(() => tickets.clear());

      it('answers a grant with the ticket the ticket route would issue: this person, this profile, once', async () => {
        mockRequestHandoff.mockResolvedValue({ granted: true, deadline: '2026-10-19T12:00:00Z' });
        const res = await post({ profile: 'personal', withTicket: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          granted: true,
          deadline: '2026-10-19T12:00:00Z',
          ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        });
        // Another profile's socket cannot spend it, and spending it once burns it.
        expect(tickets.consume(res.body.ticket, 'work')).toBeNull();
        const again = await post({ profile: 'personal', withTicket: true });
        expect(tickets.consume(again.body.ticket, 'personal')).toEqual(
          expect.objectContaining({ id: 'user-1' }),
        );
        expect(tickets.consume(again.body.ticket, 'personal')).toBeNull();
      });

      it('mints nothing for a refusal, and nothing unless asked', async () => {
        mockRequestHandoff.mockResolvedValue({ granted: false, reason: 'someone holds it' });
        expect((await post({ profile: 'personal', withTicket: true })).body).toEqual({
          granted: false,
          reason: 'someone holds it',
        });
        mockRequestHandoff.mockResolvedValue({ granted: true, deadline: '2026-10-19T12:00:00Z' });
        expect((await post({ profile: 'personal' })).body).toEqual({
          granted: true,
          deadline: '2026-10-19T12:00:00Z',
        });
        expect(
          (await post({ profile: 'personal', withTicket: 'yes' })).body.ticket,
        ).toBeUndefined();
        expect(tickets.size()).toBe(0);
      });
    });

    it('passes on the web page the window opens on (the profile wizard)', async () => {
      mockRequestHandoff.mockResolvedValue({ granted: true, deadline: '2026-10-19T12:00:00Z' });
      const res = await post({ profile: 'work', page: 'https://github.com/login' });
      expect(res.status).toBe(200);
      expect(mockRequestHandoff).toHaveBeenCalledWith(expect.anything(), {
        profile: 'work',
        conversationId: undefined,
        page: 'https://github.com/login',
      });
    });

    it('carries a refusal and its reason', async () => {
      mockRequestHandoff.mockResolvedValue({ granted: false, reason: 'someone holds it' });
      const res = await post({ profile: 'personal' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ granted: false, reason: 'someone holds it' });
    });

    it.each([
      [{}],
      [{ profile: 7 }],
      [{ profile: 'Personal' }],
      [{ profile: '-personal' }],
      [{ profile: 'a'.repeat(33) }],
      [{ profile: '../x' }],
      [{ profile: 'personal', conversationId: 'a b' }],
      [{ profile: 'personal', conversationId: 5 }],
      [{ profile: 'personal', page: 'file:///etc/passwd' }],
      [{ profile: 'personal', page: 'javascript:alert(1)' }],
      [{ profile: 'personal', page: 'https://a b' }],
      [{ profile: 'personal', page: 7 }],
    ])('refuses the body %j', async (body) => {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.granted).toBe(false);
      expect(mockRequestHandoff).not.toHaveBeenCalled();
    });

    it('maps a tool error in words to 409 with its reason', async () => {
      mockRequestHandoff.mockRejectedValue(
        Object.assign(new Error('no such profile: nope'), { toolError: true }),
      );
      const res = await post({ profile: 'nope' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ granted: false, reason: 'no such profile: nope' });
    });

    it('maps an unreachable escalation service to 502', async () => {
      mockRequestHandoff.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const res = await post({ profile: 'personal' });
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ granted: false, reason: 'the escalation service is unreachable' });
      expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    });
  });
  describe('logos and the palette', () => {
    it("passes a site's logo on as a picture, from the live service, served inert", async () => {
      const res = await request(app)
        .get('/api/tenant/browser/logo/browser/app.example.com')
        .expect(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
      expect(Buffer.compare(res.body, PNG)).toBe(0);
      const asked = upstream.seen.requests.at(-1);
      expect(asked.url).toBe('/live/logo/browser/app.example.com');
      expect(asked.headers['x-browser-gate-key']).toBe(KEY);
    });

    it.each([
      ['a page', 'text/html'],
      ['JSON', 'application/json'],
    ])('is a 404 when the service sends %s', async (_what, type) => {
      upstream.behaviour.logo = (_req, res) => {
        res.setHeader('Content-Type', type);
        res.end('<html/>');
      };
      await request(app).get('/api/tenant/browser/logo/browser/app.example.com').expect(404);
    });

    it('is a 404 when the live service has no logo for that site or that person, or is down', async () => {
      upstream.behaviour.logo = (_req, res) => {
        res.statusCode = 404;
        res.end();
      };
      await request(app).get('/api/tenant/browser/logo/browser/app.example.com').expect(404);
      upstream.server.closeAllConnections();
      await upstream.close();
      await request(app).get('/api/tenant/browser/logo/browser/app.example.com').expect(404);
    });

    it.each([
      '/api/tenant/browser/logo/Browser/app.example.com',
      '/api/tenant/browser/logo/browser/App.example.com',
      '/api/tenant/browser/logo/browser/127.0.0.1:80',
      '/api/tenant/browser/logo/browser/a',
    ])('never asks the live service for %s', async (url) => {
      await request(app).get(url).expect(404);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('needs a session', async () => {
      mockSignedIn = false;
      await request(app).get('/api/tenant/browser/logo/browser/app.example.com').expect(401);
      await request(app).get('/api/tenant/browser/palette').expect(401);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it("answers the tenant's palette", async () => {
      const res = await request(app).get('/api/tenant/browser/palette').expect(200);
      expect(res.body.palette.graphite.bg).toBe('ground');
    });
  });
});
