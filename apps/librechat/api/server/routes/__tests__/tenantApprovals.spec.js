const http = require('http');
const express = require('express');
const request = require('supertest');

let mockUser = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
let mockSignedIn = true;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantApprovals');

const app = express();
app.use('/api/tenant/approvals', router);

const KEY = 'settings-key-0001';
const IDENTITY_KEY = 'i'.repeat(40);
const originalEnv = { ...process.env };

/** The host's Settings service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = [];
  const behaviour = {
    status: 200,
    body: { settings: { mode: 'yolo' }, effective: { mode: 'yolo' }, cap: { maxMode: null } },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(behaviour.status, { 'content-type': 'application/json', 'set-cookie': 'x=1' });
      res.end(typeof behaviour.body === 'string' ? behaviour.body : JSON.stringify(behaviour.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

describe('/api/tenant/approvals', () => {
  let upstream;
  beforeEach(async () => {
    mockSignedIn = true;
    mockUser = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
    upstream = await startUpstream();
    process.env.TENANT_SETTINGS_URL = `${upstream.url}/`;
    process.env.TENANT_SETTINGS_API_KEY = KEY;
    process.env.ASSISTANT_IDENTITY_KEY = IDENTITY_KEY;
  });
  afterEach(() => {
    upstream.server.close();
    process.env = { ...originalEnv };
  });

  it('answers 404 when the deployment has no Settings service, before it asks who is calling', async () => {
    delete process.env.TENANT_SETTINGS_URL;
    mockSignedIn = false;
    await request(app).get('/api/tenant/approvals').expect(404);
    process.env.TENANT_SETTINGS_URL = upstream.url;
    delete process.env.TENANT_SETTINGS_API_KEY;
    await request(app).get('/api/tenant/approvals').expect(404);
  });

  it('needs a session', async () => {
    mockSignedIn = false;
    await request(app).get('/api/tenant/approvals').expect(401);
    await request(app).put('/api/tenant/approvals').send({ mode: 'write' }).expect(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it("reads the person's own settings: the key and the signed identity for the settings audience, never their own credentials", async () => {
    const res = await request(app)
      .get('/api/tenant/approvals')
      .set('Authorization', 'Bearer a-session-token')
      .set('Cookie', 'refreshToken=secret')
      .expect(200);
    expect(res.body.effective).toEqual({ mode: 'yolo' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
    const [call] = upstream.seen;
    expect(`${call.method} ${call.url}`).toBe('GET /v1/approvals');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers.cookie).toBeUndefined();
    const [version, claims] = call.headers['x-assistant-identity'].split('.');
    expect(version).toBe('v1');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      uid: 'user-1',
      email: 'ada@example.com',
      aud: 'settings',
    });
  });

  it('changes them with a body rebuilt from the four fields the service reads, and nothing else is sent: not a user id, not a field of its own', async () => {
    await request(app)
      .put('/api/tenant/approvals')
      .send({
        mode: 'always-ask',
        ask: ['git push*'],
        allow: null,
        restrictedFolders: ['~/secrets'],
        userId: 'user-2',
        email: 'eve@example.com',
        role: 'ADMIN',
      })
      .expect(200);
    const [call] = upstream.seen;
    expect(`${call.method} ${call.url}`).toBe('PUT /v1/approvals');
    expect(JSON.parse(call.body)).toEqual({
      mode: 'always-ask',
      ask: ['git push*'],
      allow: null,
      restrictedFolders: ['~/secrets'],
    });
    const [, claims] = call.headers['x-assistant-identity'].split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString()).uid).toBe('user-1');
  });

  it('refuses a body that is not a change before it is forwarded', async () => {
    const bad = [
      [{}, 'bad_body'],
      [[], 'bad_body'],
      [{ userId: 'user-2' }, 'bad_body'],
      [{ mode: 'reckless' }, 'bad_mode'],
      [{ ask: 'git push' }, 'bad_ask'],
      [{ allow: [1] }, 'bad_allow'],
      [{ restrictedFolders: ['x'.repeat(301)] }, 'bad_restrictedFolders'],
      [{ ask: Array.from({ length: 41 }, (_, i) => `c${i}`) }, 'bad_ask'],
    ];
    for (const [body, code] of bad) {
      const res = await request(app).put('/api/tenant/approvals').send(body).expect(400);
      expect(res.body.code).toBe(code);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers 404 outside the two routes, by method and by path, and sends nothing', async () => {
    await request(app).post('/api/tenant/approvals').send({ mode: 'write' }).expect(404);
    await request(app).delete('/api/tenant/approvals').expect(404);
    await request(app).get('/api/tenant/approvals/other').expect(404);
    await request(app).put('/api/tenant/approvals/other').send({ mode: 'write' }).expect(404);
    expect(upstream.seen).toHaveLength(0);
  });

  it("passes the service's refusal through with its status and body: a role's cap is a 422 the screen shows", async () => {
    upstream.behaviour.status = 422;
    upstream.behaviour.body = {
      ok: false,
      code: 'capped',
      message: 'your role allows write at most',
    };
    const res = await request(app).put('/api/tenant/approvals').send({ mode: 'yolo' }).expect(422);
    expect(res.body).toEqual({
      ok: false,
      code: 'capped',
      message: 'your role allows write at most',
    });
  });

  it('says so when the service answers something unreadable or does not answer', async () => {
    upstream.behaviour.body = 'not json';
    await request(app).get('/api/tenant/approvals').expect(502);
    upstream.server.close();
    const res = await request(app).get('/api/tenant/approvals').expect(502);
    expect(res.body.code).toBe('unreachable');
  });
});
