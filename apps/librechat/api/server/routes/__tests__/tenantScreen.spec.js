const http = require('http');
const { createHmac } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const WebSocket = require('ws');

let mockSignedIn = true;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = JSON.parse(req.headers['x-test-user'] ?? '{}');
    return next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantScreen');
const tickets = require('~/server/services/tenantScreenTickets');

const KEY = 'gate-key-0001';
const IDENTITY_KEY = 'identity-key-0123456789-0123456789-abcdef';
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const originalEnv = { ...process.env };

/** The identity header's claims when its signature holds under the shared key, else null. */
function verifyIdentity(value) {
  const [version, claims, signature] = String(value ?? '').split('.');
  if (version !== 'v1') {
    return null;
  }
  const expected = createHmac('sha256', IDENTITY_KEY).update(`v1.${claims}`).digest('base64url');
  return signature === expected ? JSON.parse(Buffer.from(claims, 'base64url').toString()) : null;
}

/** The host's escalation service, stood in for: records every request and screen upgrade it sees. */
function startUpstream() {
  const seen = { requests: [], sockets: [], upgrades: [] };
  const behaviour = {
    status: { status: 200, body: { ok: true, open: true, heldBy: 'person', deadline: null } },
    done: { status: 200, body: { ok: true, closed: true } },
    fit: { status: 200, body: { ok: true, width: 1440, height: 800 } },
    /** 'accept', or the HTTP status to refuse the upgrade with. */
    screen: 'accept',
  };
  const wss = new WebSocket.Server({ noServer: true, handleProtocols: (p) => [...p][0] ?? false });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.requests.push({
        url: req.url,
        headers: req.headers,
        body: raw === '' ? null : JSON.parse(raw),
      });
      let route = behaviour.done;
      if (req.url === '/head/screen/status') {
        route = behaviour.status;
      } else if (req.url === '/head/screen/fit') {
        route = behaviour.fit;
      } else if (req.url === '/head/screen/unfit') {
        route = { status: 200, body: { ok: true } };
      }
      res.writeHead(route.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(route.body));
    });
  });
  server.on('upgrade', (req, socket, head) => {
    seen.upgrades.push({ url: req.url, headers: req.headers });
    if (behaviour.screen !== 'accept' || req.headers['x-browser-gate-key'] !== KEY) {
      const status = behaviour.screen === 'accept' ? 403 : behaviour.screen;
      socket.write(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => {
      seen.sockets.push(ws);
      ws.on('message', (data, isBinary) =>
        ws.send(Buffer.concat([Buffer.from('echo:'), data]), { binary: isBinary }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        seen,
        behaviour,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => {
          for (const ws of seen.sockets) {
            ws.terminate();
          }
          server.closeAllConnections();
          return new Promise((done) => server.close(done));
        },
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

describe('tenant screen: the in-head take-over of a profile', () => {
  let upstream;
  let head;
  let base;
  let clients;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSignedIn = true;
    tickets.clear();
    clients = [];
    upstream = await startUpstream();
    process.env = {
      ...originalEnv,
      TENANT_BROWSER_PANEL: 'true',
      BROWSER_GATE_URL: upstream.url,
      BROWSER_GATE_KEY: KEY,
      VERA_IDENTITY_KEY: IDENTITY_KEY,
    };
    const app = express();
    app.use(express.json());
    app.use('/api/tenant/screen', router);
    head = http.createServer(app);
    router.attachUpgrade(head);
    await new Promise((resolve) => head.listen(0, '127.0.0.1', resolve));
    base = `127.0.0.1:${head.address().port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const ws of clients) {
      ws.terminate();
    }
    head.closeAllConnections();
    await new Promise((done) => head.close(done));
    await upstream.close();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const ticketFor = (profile, user = ada) =>
    request(`http://${base}`)
      .post(`/api/tenant/screen/${profile}/ticket`)
      .set('x-test-user', JSON.stringify(user))
      .send({});

  /** Opens the socket; resolves to `{ ws }` once upgraded or `{ status }` when refused before the upgrade. */
  function connect(profile, ticket, { origin = `http://${base}`, query } = {}) {
    const qs = query ?? (ticket === undefined ? '' : `?ticket=${encodeURIComponent(ticket)}`);
    const ws = new WebSocket(`ws://${base}/api/tenant/screen/${profile}/ws${qs}`, ['binary'], {
      ...(origin === null ? {} : { headers: { Origin: origin } }),
    });
    clients.push(ws);
    ws.closed = new Promise((resolve) =>
      ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })),
    );
    return new Promise((resolve) => {
      ws.on('open', () => resolve({ ws }));
      ws.on('unexpected-response', (_req, res) => {
        res.resume();
        resolve({ status: res.statusCode });
      });
      ws.on('error', () => {});
    });
  }

  const open = async (profile = 'personal', user = ada) => {
    const { body } = await ticketFor(profile, user);
    return connect(profile, body.ticket);
  };

  describe('POST /:profile/ticket', () => {
    it('answers 404 with the switch off, signed in or not', async () => {
      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await ticketFor('personal')).status).toBe(404);
      mockSignedIn = false;
      expect((await ticketFor('personal')).status).toBe(404);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('requires a signed-in user', async () => {
      mockSignedIn = false;
      expect((await ticketFor('personal')).status).toBe(401);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('refuses a malformed profile', async () => {
      expect((await ticketFor('Personal')).status).toBe(400);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('answers 404 no-handoff when the caller has no open handoff there', async () => {
      upstream.behaviour.status = {
        status: 200,
        body: { ok: true, open: false, heldBy: null, deadline: null },
      };
      const res = await ticketFor('personal');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'no-handoff' });
      expect(tickets.size()).toBe(0);
    });

    it('issues a ticket, the ws path and its lifetime, after asking the host as the caller', async () => {
      const res = await ticketFor('personal');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        wsPath: '/api/tenant/screen/personal/ws',
        expiresInMs: 20_000,
      });
      const [seen] = upstream.seen.requests;
      expect(seen.url).toBe('/head/screen/status');
      expect(seen.body).toEqual({ profile: 'personal' });
      expect(seen.headers['x-browser-gate-key']).toBe(KEY);
      expect(verifyIdentity(seen.headers['x-vera-identity'])).toMatchObject({
        uid: 'user-ada',
        aud: 'escalation',
      });
    });

    it('maps a host refusal to 502 (never a 401 the page would read as a lost session), and 503 to 503', async () => {
      upstream.behaviour.status = {
        status: 401,
        body: { ok: false, code: 'bad-key', reason: 'no' },
      };
      const refused = await ticketFor('personal');
      expect(refused.status).toBe(502);
      expect(refused.body).toEqual({ code: 'bad-key', reason: 'no' });
      upstream.behaviour.status = {
        status: 503,
        body: { ok: false, code: 'down', reason: 'later' },
      };
      expect((await ticketFor('personal')).status).toBe(503);
      expect(tickets.size()).toBe(0);
    });

    it('maps an unreachable host to 502', async () => {
      process.env.BROWSER_GATE_URL = 'http://127.0.0.1:1';
      expect((await ticketFor('personal')).status).toBe(502);
    });

    it('an unsignable session is a 401 and nothing is sent upstream', async () => {
      delete process.env.VERA_IDENTITY_KEY;
      expect((await ticketFor('personal')).status).toBe(401);
      expect(upstream.seen.requests).toHaveLength(0);
      expect(tickets.size()).toBe(0);
    });
  });

  describe('the WebSocket', () => {
    it('bridges bytes both ways to the host and echoes the binary subprotocol', async () => {
      const { ws, status } = await open();
      expect(status).toBeUndefined();
      expect(ws.protocol).toBe('binary');
      await until(() => upstream.seen.sockets.length === 1);
      const [up] = upstream.seen.upgrades;
      expect(up.url).toBe('/head/screen/personal');
      expect(up.headers.origin).toBeUndefined();
      expect(up.headers['sec-websocket-protocol']).toBe('binary');

      const reply = new Promise((resolve) =>
        ws.once('message', (data, isBinary) => resolve({ data, isBinary })),
      );
      ws.send(Buffer.from([0x52, 0x46, 0x42, 0x00]));
      const got = await reply;
      expect(got.isBinary).toBe(true);
      expect([...got.data]).toEqual([...Buffer.from('echo:'), 0x52, 0x46, 0x42, 0x00]);

      const big = Buffer.alloc(512 * 1024, 7);
      const bigReply = new Promise((resolve) => ws.once('message', (data) => resolve(data)));
      ws.send(big);
      expect((await bigReply).length).toBe(5 + big.length);
    });

    it('sends the host the key and the signed identity of the user the ticket was issued to, never another', async () => {
      const adas = (await ticketFor('personal', ada)).body.ticket;
      await ticketFor('personal', bob);
      const { ws } = await connect('personal', adas);
      await until(() => upstream.seen.upgrades.length === 1);
      const [up] = upstream.seen.upgrades;
      expect(up.headers['x-browser-gate-key']).toBe(KEY);
      const claims = verifyIdentity(up.headers['x-vera-identity']);
      expect(claims).toMatchObject({
        uid: 'user-ada',
        email: 'ada@example.com',
        aud: 'escalation',
      });
      expect(JSON.stringify(claims)).not.toContain('bob');
      ws.close();
    });

    it('spends a ticket once: the second connect is a 403', async () => {
      const { body } = await ticketFor('personal');
      expect((await connect('personal', body.ticket)).ws).toBeDefined();
      expect((await connect('personal', body.ticket)).status).toBe(403);
    });

    it("refuses a ticket on another profile's socket, and burns it", async () => {
      const { body } = await ticketFor('personal');
      expect((await connect('seaview', body.ticket)).status).toBe(403);
      expect((await connect('personal', body.ticket)).status).toBe(403);
      expect(upstream.seen.upgrades).toHaveLength(0);
    });

    it('refuses an expired ticket', async () => {
      const { body } = await ticketFor('personal');
      const realNow = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(realNow + 21_000);
      expect((await connect('personal', body.ticket)).status).toBe(403);
      expect(upstream.seen.upgrades).toHaveLength(0);
    });

    it.each([
      ['no ticket', undefined],
      ['an empty ticket', ''],
      ['an unknown ticket', 'x'.repeat(43)],
    ])('refuses %s with a 403', async (_name, ticket) => {
      expect((await connect('personal', ticket)).status).toBe(403);
      expect(upstream.seen.upgrades).toHaveLength(0);
    });

    it('refuses a foreign Origin and a missing one, without spending the ticket', async () => {
      const { body } = await ticketFor('personal');
      expect(
        (await connect('personal', body.ticket, { origin: 'https://evil.example' })).status,
      ).toBe(403);
      expect(
        (await connect('personal', body.ticket, { origin: `http://${base}.evil.example` })).status,
      ).toBe(403);
      expect((await connect('personal', body.ticket, { origin: 'not a url' })).status).toBe(403);
      expect((await connect('personal', body.ticket, { origin: null })).status).toBe(403);
      expect(upstream.seen.upgrades).toHaveLength(0);
      expect((await connect('personal', body.ticket)).ws).toBeDefined();
    });

    it('answers 404 before the upgrade with the switch off', async () => {
      const { body } = await ticketFor('personal');
      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await connect('personal', body.ticket)).status).toBe(404);
    });

    it('closes the client with 4001 when the host ends the screen', async () => {
      const { ws } = await open();
      await until(() => upstream.seen.sockets.length === 1);
      upstream.seen.sockets[0].close(1000, 'handoff ended');
      expect(await ws.closed).toEqual({ code: 4001, reason: 'ended' });
    });

    it.each([403, 404])(
      'closes the client with 4002 when the host refuses the screen with %i',
      async (status) => {
        upstream.behaviour.screen = status;
        const { ws } = await open();
        expect(await ws.closed).toEqual({ code: 4002, reason: 'refused' });
      },
    );

    it('closes the client with 4002 when the host cannot be reached', async () => {
      const { body } = await ticketFor('personal');
      process.env.BROWSER_GATE_URL = 'http://127.0.0.1:1';
      const { ws } = await connect('personal', body.ticket);
      expect(await ws.closed).toEqual({ code: 4002, reason: 'refused' });
    });

    it('closes the host side when the client closes', async () => {
      const { ws } = await open();
      await until(() => upstream.seen.sockets.length === 1);
      const closed = new Promise((resolve) => upstream.seen.sockets[0].on('close', resolve));
      ws.close(1000);
      await closed;
      expect(upstream.seen.sockets[0].readyState).toBe(WebSocket.CLOSED);
    });

    it('a ticket held by an unsignable user reaches nothing upstream: 4002', async () => {
      const { ticket } = tickets.issue({ id: 'user-nomail' }, 'personal');
      const { ws } = await connect('personal', ticket);
      expect(await ws.closed).toEqual({ code: 4002, reason: 'refused' });
      expect(upstream.seen.upgrades).toHaveLength(0);
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('ignores every other upgrade path and leaves existing sockets alone', async () => {
      const other = new WebSocket(`ws://${base}/api/elsewhere`);
      clients.push(other);
      await new Promise((resolve) => {
        other.on('error', resolve);
        other.on('close', resolve);
      });
      expect(upstream.seen.upgrades).toHaveLength(0);
      expect(head.listenerCount('upgrade')).toBe(1);

      const seen = [];
      head.on('upgrade', (req, socket) => {
        seen.push(req.url);
        socket.destroy();
      });
      const second = new WebSocket(`ws://${base}/api/elsewhere`);
      clients.push(second);
      second.on('error', () => {});
      await until(() => seen.length === 1);
      expect(seen).toEqual(['/api/elsewhere']);
    });
  });

  describe('POST /:profile/timing', () => {
    const { logger } = require('@librechat/data-schemas');
    const report = (body, profile = 'personal') =>
      request(`http://${base}`)
        .post(`/api/tenant/screen/${profile}/timing`)
        .set('x-test-user', JSON.stringify(ada))
        .send(body);
    const timing = {
      started: true,
      grantedMs: 1800,
      socketMs: 1850,
      connectedMs: 1900,
      frameMs: 2310,
    };

    it('writes one line that says how long the screen took and where, and answers 204', async () => {
      const res = await report(timing);
      expect(res.status).toBe(204);
      expect(logger.info).toHaveBeenCalledWith(
        '[tenant/screen] personal live in 2310 ms (handoff started; granted 1800, socket 1850, connected 1900, frame 2310) for user user-ada',
      );
      expect(upstream.seen.requests).toHaveLength(0);
    });

    it('says when the handoff was already open', async () => {
      await report({ ...timing, started: false });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('handoff already open'));
    });

    it.each([
      [{}],
      [{ ...timing, started: 'yes' }],
      [{ ...timing, frameMs: -1 }],
      [{ ...timing, frameMs: 1.5 }],
      [{ ...timing, frameMs: '2310' }],
      [{ ...timing, frameMs: 11 * 60 * 1000 }],
      [{ started: true, grantedMs: 1, socketMs: 2, connectedMs: 3 }],
    ])('refuses the report %j and logs nothing', async (body) => {
      const res = await report(body);
      expect(res.status).toBe(400);
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('is answered only for a session that can be signed, so no unidentified report is logged', async () => {
      delete process.env.VERA_IDENTITY_KEY;
      expect((await report(timing)).status).toBe(401);
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('needs a signed-in user, and the switch on', async () => {
      mockSignedIn = false;
      expect((await report(timing)).status).toBe(401);
      mockSignedIn = true;
      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await report(timing)).status).toBe(404);
      expect(logger.info).not.toHaveBeenCalled();
    });
  });

  describe('POST /:profile/done', () => {
    const done = (profile = 'personal', user = ada) =>
      request(`http://${base}`)
        .post(`/api/tenant/screen/${profile}/done`)
        .set('x-test-user', JSON.stringify(user))
        .send({});

    it('proxies the person\'s "I am done" as the caller', async () => {
      const res = await done('personal', bob);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ closed: true });
      const [seen] = upstream.seen.requests;
      expect(seen.url).toBe('/head/screen/done');
      expect(seen.body).toEqual({ profile: 'personal' });
      expect(seen.headers['x-browser-gate-key']).toBe(KEY);
      expect(verifyIdentity(seen.headers['x-vera-identity'])).toMatchObject({
        uid: 'user-bob',
      });
    });

    it('carries a refusal as closed:false with its reason', async () => {
      upstream.behaviour.done = {
        status: 403,
        body: { ok: false, code: 'not-yours', reason: 'not your handoff' },
      };
      const res = await done();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ closed: false, reason: 'not your handoff' });
    });

    it('maps an unreachable host to 502 and requires a session', async () => {
      process.env.BROWSER_GATE_URL = 'http://127.0.0.1:1';
      const down = await done();
      expect(down.status).toBe(502);
      expect(down.body.closed).toBe(false);
      mockSignedIn = false;
      expect((await done()).status).toBe(401);
    });

    it('answers 404 with the switch off and 401 with an unsignable session', async () => {
      delete process.env.VERA_IDENTITY_KEY;
      expect((await done()).status).toBe(401);
      expect(upstream.seen.requests).toHaveLength(0);
      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await done()).status).toBe(404);
    });
  });

  describe('POST /:profile/fit and /unfit', () => {
    const post = (path, body, profile = 'personal', user = ada) =>
      request(`http://${base}`)
        .post(`/api/tenant/screen/${profile}/${path}`)
        .set('x-test-user', JSON.stringify(user))
        .send(body);

    it('asks the host to size the window as the caller and says whether it did', async () => {
      const res = await post('fit', { width: 1440, height: 800 }, 'personal', bob);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ fitted: true, width: 1440, height: 800 });
      const [seen] = upstream.seen.requests;
      expect(seen.url).toBe('/head/screen/fit');
      expect(seen.body).toEqual({ profile: 'personal', width: 1440, height: 800 });
      expect(verifyIdentity(seen.headers['x-vera-identity'])).toMatchObject({
        uid: 'user-bob',
      });
    });

    it('carries a refusal as fitted:false and never sends a size that is not whole numbers', async () => {
      upstream.behaviour.fit = {
        status: 404,
        body: { ok: false, code: 'no-handoff', reason: 'no handoff of yours' },
      };
      expect((await post('fit', { width: 1440, height: 800 })).body).toEqual({
        fitted: false,
        reason: 'no handoff of yours',
      });
      const bad = await post('fit', { width: '1440', height: 800 });
      expect(bad.status).toBe(400);
      expect(upstream.seen.requests).toHaveLength(1);
    });

    it('puts the window back on unfit, and needs a session', async () => {
      const res = await post('unfit', {});
      expect(res.body).toEqual({ restored: true });
      expect(upstream.seen.requests[0].url).toBe('/head/screen/unfit');
      mockSignedIn = false;
      expect((await post('unfit', {})).status).toBe(401);
    });
  });
});
