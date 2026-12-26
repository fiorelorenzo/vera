const http = require('http');
const express = require('express');
const request = require('supertest');

let mockSignedIn = true;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantPostgresTest');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use('/api/tenant/connectors/postgres', router);

const KEY = `settings-${'k'.repeat(24)}`;
const originalEnv = { ...process.env };
const CONNECTION = Buffer.from('{"host":"db.example.com"}').toString('base64');

/** The host's Settings service, stood in for: it answers the catalog as the test says, and records who asked. */
function startUpstream() {
  const seen = [];
  const behaviour = { status: 200, body: { entries: [] } };
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(behaviour.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(behaviour.body));
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

describe('POST /api/tenant/connectors/postgres/test', () => {
  let upstream;
  let probe;
  const post = (body = { connection: CONNECTION, readOnly: true }) =>
    request(app).post('/api/tenant/connectors/postgres/test').send(body);

  beforeEach(async () => {
    mockSignedIn = true;
    probe = jest.fn().mockResolvedValue({ ok: true, tools: 2, call: { ok: true, count: 1 } });
    router.probe = probe;
    upstream = await startUpstream();
    process.env.TENANT_SETTINGS_URL = `${upstream.url}/`;
    process.env.TENANT_SETTINGS_API_KEY = KEY;
    Object.assign(process.env, IDENTITY_ENV);
  });
  afterEach(() => {
    upstream.server.close();
    process.env = { ...originalEnv };
  });

  it('needs a session, and is the apps 404 without a Settings service', async () => {
    mockSignedIn = false;
    await post().expect(401);
    mockSignedIn = true;
    delete process.env.TENANT_SETTINGS_URL;
    await post().expect(404);
    expect(probe).not.toHaveBeenCalled();
  });

  it('asks the Settings service whether this person may add a catalog connector, with the signed identity, and only then runs the probe', async () => {
    const res = await post().expect(200);
    expect(res.body).toEqual({ ok: true, tools: 2, call: { ok: true, count: 1 } });
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0].url).toBe('/v1/connectors/catalog');
    expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(upstream.seen[0].headers['x-vera-identity']).toMatch(/^v2\./);
    expect(probe).toHaveBeenCalledWith({ connection: CONNECTION, readOnly: true });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers the services refusal as 403 and runs nothing', async () => {
    upstream.behaviour.status = 403;
    const res = await post().expect(403);
    expect(res.body).toMatchObject({ ok: false, code: 'forbidden' });
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not run the probe when the service cannot be asked', async () => {
    upstream.behaviour.status = 500;
    await post().expect(502);
    upstream.server.close();
    process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:9';
    await post().expect(502);
    expect(probe).not.toHaveBeenCalled();
  });

  it('refuses a body that is not a base64 connection, and a readOnly that is not a boolean', async () => {
    for (const body of [
      {},
      { connection: '' },
      { connection: 'not base64!' },
      { connection: 5 },
      { connection: 'A'.repeat(30000) },
      { connection: CONNECTION, readOnly: 'yes' },
    ]) {
      const res = await post(body).expect(400);
      expect(res.body).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(probe).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);
  });

  it('lets a person run one check at a time', async () => {
    let finish;
    probe.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const first = new Promise((resolve) => post().end((_error, res) => resolve(res)));
    const started = new Promise((resolve) => {
      const wait = () => (probe.mock.calls.length > 0 ? resolve() : setTimeout(wait, 5));
      wait();
    });
    await started;
    const second = await post().expect(429);
    expect(second.body).toMatchObject({ ok: false, code: 'busy' });
    finish({ ok: true });
    expect((await first).status).toBe(200);
    probe.mockResolvedValue({ ok: true });
    await post().expect(200);
  });

  it('answers a failed probe as a verdict, never as an error that carries what it said', async () => {
    probe.mockRejectedValue(new Error('host db.example.com refused'));
    const res = await post().expect(200);
    expect(res.body).toEqual({ ok: false, code: 'failed', reason: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toContain('db.example.com');
  });
});
