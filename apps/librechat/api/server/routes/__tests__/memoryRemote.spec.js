const http = require('node:http');
const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const remoteMemory = require('../memoryRemote');

const TOKEN = `mk_${'0123456789abcdef'.repeat(4)}`;
const AUTH = `Bearer ${TOKEN}`;
const ENV = { ...process.env };
const BOOT_TIMEOUT_MS = 30_000;

let gate;
let seen;
let handler;
const app = express();
/** The body parser is mounted after the proxy, as in `index.js`: the proxy must receive the raw bytes. */
app.use('/api/memory/remote', remoteMemory);
app.use(express.json());

beforeAll(async () => {
  gate = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      handler(req, res);
    });
  });
  await new Promise((resolve) => gate.listen(0, '127.0.0.1', resolve));
  process.env.TENANT_MEMORY_GATE_URL = `http://127.0.0.1:${gate.address().port}`;
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  process.env = ENV;
  await new Promise((resolve) => gate.close(resolve));
});

beforeEach(() => {
  seen = [];
  handler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-gate': 'yes' });
    res.end('{"ok":true}');
  };
});

describe('/api/memory/remote', () => {
  it.each([
    ['/api/memory/remote/mcp/lorenzo/'],
    ['/api/memory/remote/mcp/lorenzo'],
    ['/api/memory/remote/v1/default/banks/lorenzo'],
    ['/api/memory/remote/v1/default/banks/lorenzo/memories/recall?x=1'],
  ])('relays %s for a key', async (url) => {
    const res = await request(app).get(url).set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['x-gate']).toBe('yes');
    expect(seen).toHaveLength(1);
  });

  it('normalises /mcp/<bank> to a trailing slash and keeps the query', async () => {
    await request(app).get('/api/memory/remote/mcp/lorenzo?a=b').set('Authorization', AUTH);
    expect(seen[0].url).toBe('/mcp/lorenzo/?a=b');
    await request(app)
      .get('/api/memory/remote/v1/default/banks/lorenzo/memories?limit=2')
      .set('Authorization', AUTH);
    expect(seen[1].url).toBe('/v1/default/banks/lorenzo/memories?limit=2');
  });

  it.each([
    ['/api/memory/remote/keys/lorenzo'],
    ['/api/memory/remote/cleanup'],
    ['/api/memory/remote/'],
    ['/api/memory/remote/mcp/'],
    ['/api/memory/remote/mcp/a/b/'],
    ['/api/memory/remote/v1/default/banks/'],
    ['/api/memory/remote/v1/default/other'],
    ['/api/memory/remote/mcp/..%2Fkeys/'],
    ['/api/memory/remote/v1/default/banks/lorenzo/../../../keys/x'],
  ])('is 404 for %s without contacting the gate', async (url) => {
    const res = await request(app).get(url).set('Authorization', AUTH);
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it.each([
    [undefined],
    ['Bearer gate-secret'],
    [`Bearer ${TOKEN.toUpperCase()}`],
    [`Bearer mk_${'a'.repeat(63)}`],
    [`Bearer ${TOKEN}0`],
    [`bearer ${TOKEN}`],
    [`Basic ${TOKEN}`],
  ])('is 401 for the Authorization %p without contacting the gate', async (auth) => {
    let req = request(app).get('/api/memory/remote/mcp/lorenzo/');
    if (auth !== undefined) {
      req = req.set('Authorization', auth);
    }
    const res = await req;
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('passes the method and the body through unchanged, even when it is not JSON', async () => {
    handler = (_req, res) => {
      res.writeHead(201, { 'content-type': 'text/plain' });
      res.end('made');
    };
    const body = '{"a": 1,\n  "b":"é"}';
    const res = await request(app)
      .post('/api/memory/remote/v1/default/banks/lorenzo/memories')
      .set('Authorization', AUTH)
      .set('Content-Type', 'application/json')
      .send(body);
    expect(res.status).toBe(201);
    expect(res.text).toBe('made');
    expect(seen[0].method).toBe('POST');
    expect(seen[0].body).toBe(body);
    expect(seen[0].headers.authorization).toBe(AUTH);
  });

  it('strips hop-by-hop headers, the host, the cookie, the identity, the tags and x-forwarded-*', async () => {
    await request(app)
      .get('/api/memory/remote/mcp/lorenzo/')
      .set('Authorization', AUTH)
      .set('Cookie', 'refreshToken=secret')
      .set('X-Assistant-Identity', 'someone')
      .set('X-Memory-Tags', 'a,b')
      .set('X-Forwarded-For', '1.2.3.4')
      .set('X-Forwarded-Host', 'evil')
      .set('Proxy-Authorization', 'x')
      .set('Keep-Alive', 'timeout=5')
      .set('Mcp-Session-Id', 'abc')
      .set('Accept', 'text/event-stream');
    const headers = seen[0].headers;
    for (const name of [
      'cookie',
      'x-assistant-identity',
      'x-memory-tags',
      'x-forwarded-for',
      'x-forwarded-host',
      'proxy-authorization',
      'keep-alive',
    ]) {
      expect(headers[name]).toBeUndefined();
    }
    expect(headers.host).toBe(new URL(process.env.TENANT_MEMORY_GATE_URL).host);
    expect(headers['mcp-session-id']).toBe('abc');
    expect(headers.accept).toBe('text/event-stream');
    expect(headers['accept-encoding']).toBe('identity');
  });

  it('streams an event stream event by event, before the gate has finished', async () => {
    let finish;
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('data: one\n\n');
      finish = () => {
        res.write('data: two\n\n');
        res.end();
      };
    };
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const events = [];
      const done = new Promise((resolve, reject) => {
        const req = http.get(
          {
            port: server.address().port,
            host: '127.0.0.1',
            path: '/api/memory/remote/mcp/lorenzo/',
            headers: { Authorization: AUTH, Accept: 'text/event-stream' },
          },
          (res) => {
            expect(res.headers['content-type']).toBe('text/event-stream');
            expect(res.headers['content-encoding']).toBeUndefined();
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              events.push(chunk);
              if (events.length === 1) {
                /** The first event arrived while the gate's answer is still open. */
                finish();
              }
            });
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
      });
      await done;
      expect(events.join('')).toBe('data: one\n\ndata: two\n\n');
      expect(events[0]).toBe('data: one\n\n');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('passes a gate refusal through with its status', async () => {
    handler = (_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":"not your bank"}');
    };
    const res = await request(app).get('/api/memory/remote/mcp/other/').set('Authorization', AUTH);
    expect([res.status, res.body]).toEqual([403, { error: 'not your bank' }]);
  });

  it('is 502 when the gate does not answer', async () => {
    const server = http.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    const saved = process.env.TENANT_MEMORY_GATE_URL;
    process.env.TENANT_MEMORY_GATE_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await request(app)
        .get('/api/memory/remote/mcp/lorenzo/')
        .set('Authorization', AUTH);
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
    } finally {
      process.env.TENANT_MEMORY_GATE_URL = saved;
    }
  });
});
