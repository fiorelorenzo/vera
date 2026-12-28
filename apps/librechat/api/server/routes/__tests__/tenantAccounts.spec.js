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
/** The head's note of who has a key of their own: a set per person, as the record keeps it. */
let mockNoted = new Set();
jest.mock('@librechat/api', () => ({
  spendsOwnKeyOnly: (user) => user?.role === 'PERSON',
  noteOwnKeyHolder: jest.fn(async (_uid, providers) => {
    const before = [...mockNoted];
    providers.forEach((provider) => mockNoted.add(provider));
    return before;
  }),
  forgetOwnKeyHolder: jest.fn(async (_uid, provider) => {
    mockNoted.delete(provider);
  }),
}));

const router = require('../tenantAccounts');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use('/api/tenant/accounts', router);

const KEY = 'settings-key-0001';
const originalEnv = { ...process.env };

/** The host's Settings service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = [];
  const behaviour = { status: 200, body: { proxy: { state: 'up' }, services: [], accounts: [] } };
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
      res.writeHead(behaviour.status, {
        'content-type': 'application/json',
        'set-cookie': 'x=1',
        'x-leak': 'y',
      });
      res.end(typeof behaviour.body === 'string' ? behaviour.body : JSON.stringify(behaviour.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

describe('/api/tenant/accounts', () => {
  let upstream;
  beforeEach(async () => {
    mockSignedIn = true;
    mockUser = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
    mockNoted = new Set();
    upstream = await startUpstream();
    process.env.TENANT_SETTINGS_URL = `${upstream.url}/`;
    process.env.TENANT_SETTINGS_API_KEY = KEY;
    Object.assign(process.env, IDENTITY_ENV);
  });
  afterEach(() => {
    upstream.server.close();
    process.env = { ...originalEnv };
  });

  it('answers 404 when the deployment has no Settings service, before it asks who is calling', async () => {
    delete process.env.TENANT_SETTINGS_URL;
    mockSignedIn = false;
    await request(app).get('/api/tenant/accounts').expect(404);
    process.env.TENANT_SETTINGS_URL = upstream.url;
    delete process.env.TENANT_SETTINGS_API_KEY;
    await request(app).get('/api/tenant/accounts').expect(404);
  });

  it('needs a session', async () => {
    mockSignedIn = false;
    await request(app).get('/api/tenant/accounts').expect(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it("forwards the key and the signed identity for the settings audience, never the person's own credentials", async () => {
    const res = await request(app)
      .get('/api/tenant/accounts')
      .set('Authorization', 'Bearer the-persons-own-token')
      .set('Cookie', 'refreshToken=secret')
      .expect(200);
    expect(res.body.proxy).toEqual({ state: 'up' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['x-leak']).toBeUndefined();
    const [call] = upstream.seen;
    expect(call.url).toBe('/v1/accounts');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers.cookie).toBeUndefined();
    const [version, claims] = call.headers['x-vera-identity'].split('.');
    expect(version).toBe('v2');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      uid: 'user-1',
      email: 'ada@example.com',
      aud: 'settings',
    });
  });

  it('lets a person account list, add and remove their own keys, under an identity of its own, and nothing else', async () => {
    mockUser = { id: 'user-2', email: 'pat@outside.test', role: 'PERSON' };
    await request(app).get('/api/tenant/accounts').expect(200);
    await request(app)
      .post('/api/tenant/accounts/keys')
      .send({ provider: 'vendor-openai', key: 'sk-pat' })
      .expect(200);
    await request(app).delete('/api/tenant/accounts/keys/vendor-openai').expect(200);
    await request(app).post('/api/tenant/accounts/sign-in').send({ service: 'claude' }).expect(404);
    await request(app).get('/api/tenant/accounts/choices').expect(404);
    expect(upstream.seen.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /v1/accounts',
      'POST /v1/accounts/keys',
      'DELETE /v1/accounts/keys/vendor-openai',
    ]);
    const [version, claims] = upstream.seen[0].headers['x-vera-identity'].split('.');
    expect(version).toBe('v3');
    const said = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(said).toMatchObject({ uid: 'user-2', address: 'pat@outside.test', aud: 'own-keys' });
    expect(said.email).toBeUndefined();
  });

  it('maps each head route to its service route and no other', async () => {
    await request(app).post('/api/tenant/accounts/sign-in').send({ service: 'claude' }).expect(200);
    await request(app)
      .post('/api/tenant/accounts/sign-in/complete')
      .send({ state: 'st_1', redirectUrl: 'http://localhost:54545/callback?code=a&state=st_1' })
      .expect(200);
    await request(app).get('/api/tenant/accounts/sign-in?state=st_1').expect(200);
    await request(app).delete('/api/tenant/accounts/sign-in?state=st_1').expect(200);
    await request(app).delete('/api/tenant/accounts/claude-ada%40example.com.json').expect(200);
    expect(upstream.seen.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /v1/accounts/sign-in',
      'POST /v1/accounts/sign-in/complete',
      'GET /v1/accounts/sign-in?state=st_1',
      'DELETE /v1/accounts/sign-in?state=st_1',
      'DELETE /v1/accounts/claude-ada%40example.com.json',
    ]);
  });

  it("reads and writes the signed-in person's own list, rebuilding the body and naming nobody else", async () => {
    await request(app).get('/api/tenant/accounts/jobs?person=bob%40example.com').expect(200);
    await request(app)
      .put('/api/tenant/accounts/jobs')
      .send({ job: 'titles', ref: 'claude/claude-opus-5', uid: 'u-bob' })
      .expect(200);
    await request(app).put('/api/tenant/accounts/jobs').send({ job: 'titles' }).expect(400);
    expect(upstream.seen.map((c) => `${c.method} ${c.url} ${c.body}`)).toEqual([
      'GET /v1/accounts/jobs ',
      'PUT /v1/accounts/jobs {"job":"titles","ref":"claude/claude-opus-5"}',
    ]);
  });

  it('answers 404 outside the allowlist, by method and by path, and sends nothing', async () => {
    await request(app).put('/api/tenant/accounts').expect(404);
    await request(app).post('/api/tenant/accounts').send({}).expect(404);
    await request(app).get('/api/tenant/accounts/claude-a.json').expect(404);
    await request(app).delete('/api/tenant/accounts/a/b').expect(404);
    await request(app).delete('/api/tenant/accounts/..%2F..%2Fsettings').expect(404);
    await request(app).delete('/api/tenant/accounts/%E0%A4%A').expect(404);
    await request(app).get('/api/tenant/accounts/sign-in/complete').expect(404);
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards the move confirmation, the access of an account, the choices and the next-account read, rebuilt from the fields the service reads', async () => {
    await request(app)
      .post('/api/tenant/accounts/sign-in/confirm')
      .send({ state: 'st_1', choice: 'move', uid: 'someone-else' })
      .expect(200);
    await request(app)
      .put('/api/tenant/accounts/claude-a%40example.com.json/access')
      .send({
        name: 'Team plan',
        grants: [{ who: 'ann@example.com', models: ['claude-opus-5'], prefix: 'uabc' }],
        prefix: 'uabc',
      })
      .expect(200);
    await request(app)
      .put('/api/tenant/accounts/claude-a.json/access')
      .send({ name: null, grants: [] })
      .expect(200);
    await request(app)
      .put('/api/tenant/accounts/claude-a.json/access')
      .send({ grants: [{ who: 'role:member', models: ['*'] }] })
      .expect(200);
    await request(app).get('/api/tenant/accounts/choices?uid=u2&prefix=uabc').expect(200);
    await request(app).get('/api/tenant/accounts/choices?person=ann%40example.com').expect(200);
    await request(app)
      .get('/api/tenant/accounts/next?service=codex&uid=u2&prefix=uabc')
      .expect(200);
    expect(upstream.seen.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /v1/accounts/sign-in/confirm',
      'PUT /v1/accounts/claude-a%40example.com.json/access',
      'PUT /v1/accounts/claude-a.json/access',
      'PUT /v1/accounts/claude-a.json/access',
      'GET /v1/accounts/choices',
      'GET /v1/accounts/choices?person=ann%40example.com',
      'GET /v1/accounts/next?service=codex',
    ]);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({ state: 'st_1', choice: 'move' });
    expect(JSON.parse(upstream.seen[1].body)).toEqual({
      name: 'Team plan',
      grants: [{ who: 'ann@example.com', models: ['claude-opus-5'] }],
    });
    expect(JSON.parse(upstream.seen[2].body)).toEqual({ name: null, grants: [] });
    expect(JSON.parse(upstream.seen[3].body)).toEqual({
      grants: [{ who: 'role:member', models: ['*'] }],
    });
  });

  it('no longer has a holders route', async () => {
    await request(app)
      .put('/api/tenant/accounts/claude-a.json/holders')
      .send({ people: ['ann@example.com'] })
      .expect(404);
    expect(upstream.seen).toHaveLength(0);
  });

  it('refuses a choice, grants, a person or a service it cannot forward, and never offers the route read a turn uses', async () => {
    await request(app)
      .post('/api/tenant/accounts/sign-in/confirm')
      .send({ state: 'st_1', choice: 'take' })
      .expect(400);
    await request(app)
      .post('/api/tenant/accounts/sign-in/confirm')
      .send({ choice: 'move' })
      .expect(400);
    const access = '/api/tenant/accounts/claude-a.json/access';
    const bad = [
      { grants: 'ann@example.com' },
      { grants: [{ who: 1, models: [] }] },
      { grants: [{ who: 'a@example.com', models: 'x' }] },
      { grants: [{ who: 'a@example.com', models: [1] }] },
      { grants: [{ who: 'a'.repeat(255), models: [] }] },
      { grants: [{ who: 'a@example.com', models: ['m'.repeat(201)] }] },
      { grants: [{ who: 'a@example.com', models: Array(201).fill('m') }] },
      { grants: Array(201).fill({ who: 'a@example.com', models: [] }) },
      { name: 7, grants: [] },
    ];
    for (const body of bad) {
      await request(app).put(access).send(body).expect(400);
    }
    await request(app).put('/api/tenant/accounts/a%2Fb/access').send({ grants: [] }).expect(404);
    await request(app)
      .get(`/api/tenant/accounts/choices?person=${'a'.repeat(255)}`)
      .expect(400);
    await request(app).get('/api/tenant/accounts/next?service=gemini').expect(400);
    await request(app).get('/api/tenant/accounts/next').expect(400);
    await request(app).get('/api/tenant/accounts/route?service=claude').expect(404);
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards the switch preference rebuilt from its three fields, and refuses what is not one', async () => {
    await request(app).get('/api/tenant/accounts/preferences?uid=u2').expect(200);
    await request(app)
      .put('/api/tenant/accounts/preferences')
      .send({ service: 'claude', autoSwitch: false, account: 'claude-a.json', uid: 'u2' })
      .expect(200);
    await request(app)
      .put('/api/tenant/accounts/preferences')
      .send({ service: 'codex', account: null })
      .expect(200);
    await request(app)
      .put('/api/tenant/accounts/preferences')
      .send({ service: 'gemini', autoSwitch: false })
      .expect(400);
    await request(app)
      .put('/api/tenant/accounts/preferences')
      .send({ service: 'claude', autoSwitch: 'no' })
      .expect(400);
    await request(app)
      .put('/api/tenant/accounts/preferences')
      .send({ service: 'claude', account: 'a/b' })
      .expect(400);
    expect(upstream.seen.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /v1/accounts/preferences',
      'PUT /v1/accounts/preferences',
      'PUT /v1/accounts/preferences',
    ]);
    expect(JSON.parse(upstream.seen[1].body)).toEqual({
      service: 'claude',
      autoSwitch: false,
      account: 'claude-a.json',
    });
    expect(JSON.parse(upstream.seen[2].body)).toEqual({ service: 'codex', account: null });
  });

  it('rebuilds the sign-in body from the service alone', async () => {
    await request(app)
      .post('/api/tenant/accounts/sign-in')
      .send({ service: 'codex', uid: 'someone-else', prefix: 'uabc' })
      .expect(200);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({ service: 'codex' });
    await request(app).post('/api/tenant/accounts/sign-in').send({ service: 'gemini' }).expect(400);
    await request(app).post('/api/tenant/accounts/sign-in').send({}).expect(400);
    expect(upstream.seen).toHaveLength(1);
  });

  it('rebuilds a completion from state and redirectUrl and refuses what is not usable', async () => {
    await request(app)
      .post('/api/tenant/accounts/sign-in/complete')
      .send({ state: 'st_1', redirectUrl: 'http://localhost/cb?code=1', extra: 'x' })
      .expect(200);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({
      state: 'st_1',
      redirectUrl: 'http://localhost/cb?code=1',
    });
    const bad = [
      { state: 'st_1' },
      { state: 'st_1', redirectUrl: '   ' },
      { state: 'st_1', redirectUrl: 5 },
      { state: 'st_1', redirectUrl: 'x'.repeat(5000) },
      { redirectUrl: 'http://localhost/cb' },
      { state: 'a b', redirectUrl: 'http://localhost/cb' },
    ];
    for (const body of bad) {
      await request(app).post('/api/tenant/accounts/sign-in/complete').send(body).expect(400);
    }
    expect(upstream.seen).toHaveLength(1);
  });

  it('forwards the state of a status read or a cancel only when it is a plain token', async () => {
    await request(app).get('/api/tenant/accounts/sign-in').expect(400);
    await request(app).delete('/api/tenant/accounts/sign-in?state=a%20b%26x').expect(400);
    await request(app).get('/api/tenant/accounts/sign-in?state=ok_1&other=1').expect(200);
    expect(upstream.seen.map((c) => c.url)).toEqual(['/v1/accounts/sign-in?state=ok_1']);
  });

  it('answers 401 and sends nothing when the session cannot be signed', async () => {
    delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
    await request(app).get('/api/tenant/accounts').expect(401);
    Object.assign(process.env, IDENTITY_ENV);
    mockUser = { id: 'user-1' };
    const res = await request(app).delete('/api/tenant/accounts/claude-a.json').expect(401);
    expect(res.body.code).toBe('identity_unavailable');
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards a person’s own API key and its removal, and no way to read a key back', async () => {
    await request(app)
      .post('/api/tenant/accounts/keys')
      .send({ provider: 'claude', key: 'sk-own', uid: 'u-bob' })
      .expect(200);
    await request(app).delete('/api/tenant/accounts/keys/claude').expect(200);
    await request(app).post('/api/tenant/accounts/keys').send({ provider: 'claude' }).expect(400);
    await request(app).delete('/api/tenant/accounts/keys/..%2Fx').expect(404);
    await request(app).get('/api/tenant/accounts/own-key?provider=claude').expect(404);
    await request(app).get('/api/tenant/accounts/own-key-holders').expect(404);
    await request(app).get('/api/tenant/accounts/keys').expect(404);
    expect(upstream.seen.map((c) => `${c.method} ${c.url} ${c.body}`)).toEqual([
      'POST /v1/accounts/keys {"provider":"claude","key":"sk-own"}',
      'DELETE /v1/accounts/keys/claude ',
    ]);
  });

  it('notes who keeps a key of their own, and only them', async () => {
    const add = (provider) =>
      request(app).post('/api/tenant/accounts/keys').send({ provider, key: 'sk-own' });

    upstream.behaviour.status = 422;
    await add('claude').expect(422);
    expect([...mockNoted]).toEqual([]);

    /* After a 5xx the service may have kept the key, so the head goes on asking about it. */
    upstream.behaviour.status = 500;
    await add('claude').expect(500);
    expect([...mockNoted]).toEqual(['claude']);

    /* A refused replacement leaves the key they had. */
    upstream.behaviour.status = 422;
    await add('claude').expect(422);
    expect([...mockNoted]).toEqual(['claude']);

    upstream.behaviour.status = 200;
    await request(app).delete('/api/tenant/accounts/keys/claude').expect(200);
    expect([...mockNoted]).toEqual([]);

    upstream.behaviour.body = { keys: { mine: [{ provider: 'gpt' }] } };
    await request(app).get('/api/tenant/accounts').expect(200);
    expect([...mockNoted]).toEqual(['gpt']);
  });

  it("passes the service's refusal through with its status", async () => {
    upstream.behaviour.status = 403;
    upstream.behaviour.body = { ok: false, code: 'forbidden', message: 'no' };
    const res = await request(app).delete('/api/tenant/accounts/claude-a.json').expect(403);
    expect(res.body).toEqual({ ok: false, code: 'forbidden', message: 'no' });
  });

  it('answers 502 when the service is not answering or says something unreadable', async () => {
    upstream.behaviour.body = 'not json';
    await request(app).get('/api/tenant/accounts').expect(502);
    upstream.server.close();
    await request(app).get('/api/tenant/accounts').expect(502);
  });
});
