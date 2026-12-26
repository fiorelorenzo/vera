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
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantTeamSkills');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use('/api/tenant/team-skills', router);

const KEY = 'skills-key-0001';
const originalEnv = { ...process.env };

/** The host's skills service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = [];
  const behaviour = { status: 200, body: { ok: true } };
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
      res.end(JSON.stringify(behaviour.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

describe('/api/tenant/team-skills', () => {
  let upstream;
  beforeEach(async () => {
    mockSignedIn = true;
    upstream = await startUpstream();
    process.env.TENANT_SKILLS_URL = `${upstream.url}/`;
    process.env.SKILLS_API_KEY = KEY;
    Object.assign(process.env, IDENTITY_ENV);
  });
  afterEach(() => {
    upstream.server.close();
    process.env = { ...originalEnv };
  });

  it('answers 404 when the deployment has no skills service, before it asks who is calling', async () => {
    delete process.env.TENANT_SKILLS_URL;
    mockSignedIn = false;
    await request(app).get('/api/tenant/team-skills').expect(404);
    process.env.TENANT_SKILLS_URL = upstream.url;
    delete process.env.SKILLS_API_KEY;
    await request(app).get('/api/tenant/team-skills').expect(404);
  });

  it('needs a session', async () => {
    mockSignedIn = false;
    await request(app).get('/api/tenant/team-skills').expect(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it("forwards the key and the signed identity for the skills audience, never the person's own credentials", async () => {
    const res = await request(app)
      .get('/api/tenant/team-skills')
      .set('Authorization', 'Bearer the-persons-own-token')
      .set('Cookie', 'refreshToken=secret')
      .expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
    const [call] = upstream.seen;
    expect(call.url).toBe('/v1/team/skills');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers.cookie).toBeUndefined();
    const [, claims] = call.headers['x-vera-identity'].split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      uid: 'user-1',
      email: 'ada@example.com',
      aud: 'skills',
    });
  });

  it("forwards only the service's team routes, by method and shape", async () => {
    await request(app).get('/api/tenant/team-skills/greeting-new-clients').expect(200);
    await request(app)
      .put('/api/tenant/team-skills/greeting-new-clients')
      .send({ description: 'Use when a client writes in.', body: 'Greet them.', why: 'agreed' })
      .expect(200);
    await request(app).delete('/api/tenant/team-skills/greeting-new-clients').expect(200);
    await request(app)
      .get('/api/tenant/team-skills/history?limit=5&name=greeting-new-clients&x=1')
      .expect(200);
    await request(app).post('/api/tenant/team-skills/undo').send({ commit: 'abcdef1' }).expect(200);
    for (const [method, path] of [
      ['post', ''],
      ['put', ''],
      ['get', '/Bad_Name'],
      ['get', '/a/b'],
      ['get', '/..'],
      ['put', '/history'],
      ['delete', '/history'],
      ['get', '/undo/x'],
      ['patch', '/greeting-new-clients'],
      ['get', `/${'a'.repeat(50)}`],
    ]) {
      await request(app)[method](`/api/tenant/team-skills${path}`).send({}).expect(404);
    }
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/team/skills/greeting-new-clients',
      'PUT /v1/team/skills/greeting-new-clients',
      'DELETE /v1/team/skills/greeting-new-clients',
      'GET /v1/team/history?limit=5&name=greeting-new-clients',
      'POST /v1/team/undo',
    ]);
    expect(JSON.parse(upstream.seen[1].body)).toEqual({
      description: 'Use when a client writes in.',
      body: 'Greet them.',
      why: 'agreed',
    });
  });

  it("passes the service's refusal, its status and its problems back", async () => {
    upstream.behaviour.status = 403;
    upstream.behaviour.body = {
      ok: false,
      code: 'forbidden',
      message: 'no',
      problems: [{ message: 'p' }],
    };
    const res = await request(app)
      .put('/api/tenant/team-skills/greeting-new-clients')
      .send({})
      .expect(403);
    expect(res.body.problems).toEqual([{ message: 'p' }]);
  });

  it('is a 502 with a fixed message when the service is down', async () => {
    upstream.server.close();
    const res = await request(app).get('/api/tenant/team-skills').expect(502);
    expect(res.body).toEqual({
      ok: false,
      code: 'unreachable',
      message: 'the skills service is not answering',
    });
  });
});
