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
  installationWork: (_reason, work) => work(),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const mockErasing = new Set();
jest.mock('~/server/services/tenantErasure', () => ({
  erasingAddresses: async () => mockErasing,
}));
jest.mock('~/server/services/tenantFileCounts', () => ({
  countFiles: jest.fn(async () => ({ local: 3, s3: 0, azure_blob: 0 })),
}));

const mockForgetFace = jest.fn();
jest.mock('~/server/services/tenantFace', () => ({
  forgetLiveFace: () => mockForgetFace(),
}));

const router = require('../tenantSettings');
const { signInTestCallback } = require('~/server/services/tenantSignInTest');
const tenantSignInTestLimiter = require('~/server/middleware/limiters/tenantSignInTestLimiter');
const { IDENTITY_ENV } = require('../../../test/identity');

const app = express();
app.use('/api/tenant/settings', router);
app.get(
  '/oauth/openid/callback',
  (req, _res, next) => {
    req.cookies = req.headers['x-test-cookie']
      ? { vera_signin_test: req.headers['x-test-cookie'] }
      : {};
    next();
  },
  tenantSignInTestLimiter,
  signInTestCallback,
  (_req, res) => res.status(418).send('the sign-in strategy'),
);

const KEY = 'settings-key-0001';
const originalEnv = { ...process.env };

/** The host's Settings service, stood in for: records what it was asked and answers as the test says. */
function startUpstream() {
  const seen = [];
  const behaviour = { status: 200, body: { ok: true }, type: 'application/json', raw: null };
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
        'content-type': behaviour.type,
        'set-cookie': 'x=1',
        'x-leak': 'y',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'content-disposition': 'inline; filename="logo.svg"',
      });
      res.end(
        behaviour.raw ??
          (typeof behaviour.body === 'string' ? behaviour.body : JSON.stringify(behaviour.body)),
      );
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, behaviour, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

describe('/api/tenant/settings', () => {
  let upstream;
  beforeEach(async () => {
    mockSignedIn = true;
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
    await request(app).get('/api/tenant/settings/state').expect(404);
    process.env.TENANT_SETTINGS_URL = upstream.url;
    delete process.env.TENANT_SETTINGS_API_KEY;
    await request(app).get('/api/tenant/settings/state').expect(404);
  });

  it('asks for the faces again after a change or an undo the service took, and only then', async () => {
    mockForgetFace.mockClear();
    await request(app).get('/api/tenant/settings/state').expect(200);
    upstream.behaviour.status = 422;
    await request(app).post('/api/tenant/settings/changes').send({ ops: [] }).expect(422);
    expect(mockForgetFace).not.toHaveBeenCalled();
    upstream.behaviour.status = 200;
    await request(app).post('/api/tenant/settings/changes').send({ ops: [] }).expect(200);
    await request(app).post('/api/tenant/settings/undo').send({ commit: 'abcdef1' }).expect(200);
    expect(mockForgetFace).toHaveBeenCalledTimes(2);
  });

  it("keeps what ties a sign-in test to the browser in a cookie of the callback's alone", async () => {
    upstream.behaviour.body = {
      id: 'a'.repeat(24),
      url: 'https://idp.example.com/a',
      binding: 'tie',
    };
    const res = await request(app).post('/api/tenant/settings/sign-in/test').send({}).expect(200);
    expect(res.body).toEqual({ id: 'a'.repeat(24), url: 'https://idp.example.com/a' });
    const [cookie] = res.headers['set-cookie'];
    expect(cookie).toMatch(/^vera_signin_test=tie;/);
    expect(cookie).toContain('Path=/oauth/openid/callback');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });

  it('hands a callback with a test state to the Settings service, and lets every other one sign in', async () => {
    await request(app).get('/oauth/openid/callback?state=of-a-sign-in&code=c').expect(418);
    expect(upstream.seen).toHaveLength(0);

    await request(app)
      .get('/oauth/openid/callback?state=vera-test.abc&code=c&iss=https%3A%2F%2Fidp.example.com')
      .set('x-test-cookie', 'tie')
      .expect(200);
    const [call] = upstream.seen;
    expect(call.url).toBe('/v1/sign-in/callback');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(call.body)).toEqual({
      state: 'vera-test.abc',
      code: 'c',
      iss: 'https://idp.example.com',
      binding: 'tie',
    });

    upstream.behaviour.status = 403;
    await request(app).get('/oauth/openid/callback?state=vera-test.abc&code=c').expect(403);
  });

  it('limits the test callbacks of one address, and never a sign-in', async () => {
    let last;
    for (let i = 0; i < 31; i += 1) {
      last = await request(app).get('/oauth/openid/callback?state=vera-test.abc&code=c');
    }
    expect(last.status).toBe(429);
    expect(upstream.seen.length).toBeLessThanOrEqual(30);
    await request(app).get('/oauth/openid/callback?state=of-a-sign-in&code=c').expect(418);
  });

  it('needs a session', async () => {
    mockSignedIn = false;
    await request(app).get('/api/tenant/settings/state').expect(401);
    expect(upstream.seen).toHaveLength(0);
  });

  it("forwards the key and the signed identity, never the person's own credentials", async () => {
    const res = await request(app)
      .get('/api/tenant/settings/state')
      .set('Authorization', 'Bearer the-persons-own-token')
      .set('Cookie', 'refreshToken=secret')
      .expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['x-leak']).toBeUndefined();
    const [call] = upstream.seen;
    expect(call.url).toBe('/v1/state');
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

  it("passes the service's picture headers on for the image route and for no other", async () => {
    const image = await request(app)
      .get('/api/tenant/settings/image?path=brand/logo.svg')
      .expect(200);
    expect(image.headers['x-content-type-options']).toBe('nosniff');
    expect(image.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    expect(image.headers['content-disposition']).toBe('inline; filename="logo.svg"');
    expect(image.headers['x-leak']).toBeUndefined();
    const state = await request(app).get('/api/tenant/settings/state').expect(200);
    expect(state.headers['content-security-policy']).toBeUndefined();
    expect(state.headers['content-disposition']).toBeUndefined();
  });

  it('refuses a change naming an address that is being erased, and forwards nothing', async () => {
    mockErasing.add('ada@example.com');
    try {
      const res = await request(app)
        .post('/api/tenant/settings/changes')
        .send({ ops: [{ op: 'set', path: ['roles', 0, 'members'], value: ['Ada@example.com'] }] })
        .expect(409);
      expect(res.body.code).toBe('erasing');
      expect(upstream.seen).toHaveLength(0);
    } finally {
      mockErasing.clear();
    }
  });

  it('forwards a change body as JSON and passes the status and the problems back', async () => {
    upstream.behaviour.status = 403;
    upstream.behaviour.body = {
      ok: false,
      code: 'forbidden',
      message: 'no',
      problems: [{ message: 'p' }],
    };
    const res = await request(app)
      .post('/api/tenant/settings/changes')
      .send({ ops: [{ op: 'set', path: ['welcome'], value: 'x' }] })
      .expect(403);
    expect(res.body.problems).toEqual([{ message: 'p' }]);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({
      ops: [{ op: 'set', path: ['welcome'], value: 'x' }],
    });
    expect(upstream.seen[0].headers['content-type']).toBe('application/json');
  });

  it('says how many files each store holds with a request that can change where they are kept, and with no other', async () => {
    const counts = JSON.stringify({ local: 3, s3: 0, azure_blob: 0 });
    await request(app).get('/api/tenant/settings/storage').expect(200);
    await request(app)
      .post('/api/tenant/settings/changes')
      .send({ ops: [{ op: 'set', path: ['storage', 'files', 'kind'], value: 's3' }] })
      .expect(200);
    await request(app).post('/api/tenant/settings/undo').send({ commit: 'abcdefg' }).expect(200);
    await request(app)
      .post('/api/tenant/settings/changes')
      .set('x-vera-files', '{"local":0}')
      .send({ ops: [{ op: 'set', path: ['welcome'], value: 'hi' }] })
      .expect(200);
    await request(app).post('/api/tenant/settings/storage/test').send({}).expect(200);
    await request(app)
      .post('/api/tenant/settings/changes')
      .send({ ops: [], credentials: [{ ref: 'FILES_AZURE_CONNECTION_STRING', action: 'set' }] })
      .expect(200);
    await request(app)
      .put('/api/tenant/settings/credentials/FILES_AZURE_CONNECTION_STRING')
      .send({ value: 'x' })
      .expect(200);
    expect(upstream.seen.map((r) => r.headers['x-vera-files'])).toEqual([
      counts,
      counts,
      counts,
      undefined,
      undefined,
      counts,
      counts,
    ]);
  });

  it("forwards only the service's routes, by method and shape", async () => {
    await request(app).get('/api/tenant/settings/credentials/LINEAR_KEY').expect(404);
    await request(app)
      .put('/api/tenant/settings/credentials/LINEAR_KEY')
      .send({ value: 'v' })
      .expect(200);
    await request(app).delete('/api/tenant/settings/credentials/LINEAR_KEY').expect(200);
    await request(app).get('/api/tenant/settings/jobs/20261019-abcdef').expect(200);
    await request(app).post('/api/tenant/settings/jobs/20261019-abcdef/retry').send({}).expect(200);
    for (const [method, path] of [
      ['get', '/healthz'],
      ['get', '/credentials/bad%20name'],
      ['put', '/changes'],
      ['get', '/history/short'],
      ['post', '/state'],
      ['delete', '/jobs/20261019-abcdef'],
      ['get', '/anything/else'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'PUT /v1/credentials/LINEAR_KEY',
      'DELETE /v1/credentials/LINEAR_KEY',
      'GET /v1/jobs/20261019-abcdef',
      'POST /v1/jobs/20261019-abcdef/retry',
    ]);
  });

  describe('the Connections page', () => {
    const accessWith = (sections) =>
      JSON.stringify({
        owner: 'owner@example.com',
        member: { grants: [], voices: ['*'], connectors: ['*'], sections },
        roles: [],
      });
    afterEach(() => {
      delete process.env.TENANT_ACCESS;
    });

    it("forwards a person's own connectors, their one change, its job and undo, and the browser sign-in routes, by method and shape", async () => {
      process.env.TENANT_ACCESS = accessWith(['connections']);
      const base = '/api/tenant/settings';
      await request(app).get(`${base}/connections`).expect(200);
      await request(app).get(`${base}/connections/browsers`).expect(200);
      await request(app)
        .post(`${base}/connections/changes`)
        .send({ ops: [], expectedRevision: 'r1' })
        .expect(200);
      await request(app).post(`${base}/connections/undo`).send({ commit: 'abcdef1' }).expect(200);
      await request(app).get(`${base}/connections/jobs/20261109-abcdef`).expect(200);
      await request(app).post(`${base}/browsers/support/accounts`).send({}).expect(200);
      await request(app)
        .post(`${base}/browsers/support/accounts/confirm`)
        .send({ host: 'example.com' })
        .expect(200);
      await request(app).patch(`${base}/browsers/support`).send({ label: 'Work' }).expect(200);
      for (const [method, path] of [
        ['put', '/connections'],
        ['post', '/connections'],
        ['get', '/connections/changes'],
        ['delete', '/connections/changes'],
        ['get', '/connections/undo'],
        ['get', '/connections/jobs/short'],
        ['post', '/connections/jobs/20261109-abcdef'],
        ['post', '/connections/checks/linear'],
        ['get', '/connections/other'],
        ['post', '/browsers/Bad_Name/accounts'],
        ['get', '/browsers/support/accounts'],
        ['patch', '/browsers/Bad_Name'],
      ]) {
        await request(app)[method](`${base}${path}`).send({}).expect(404);
      }
      expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /v1/connections',
        'GET /v1/connections/browsers',
        'POST /v1/connections/changes',
        'POST /v1/connections/undo',
        'GET /v1/connections/jobs/20261109-abcdef',
        'POST /v1/browsers/support/accounts',
        'POST /v1/browsers/support/accounts/confirm',
        'PATCH /v1/browsers/support',
      ]);
      expect(JSON.parse(upstream.seen[7].body)).toEqual({ label: 'Work' });
      expect(JSON.parse(upstream.seen[2].body)).toEqual({ ops: [], expectedRevision: 'r1' });
    });

    it('answers 403 and forwards nothing to a person whose role does not see the connections section', async () => {
      process.env.TENANT_ACCESS = accessWith(['files']);
      const res = await request(app).get('/api/tenant/settings/connections').expect(403);
      expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'connections' });
      await request(app)
        .post('/api/tenant/settings/connections/changes')
        .send({ ops: [] })
        .expect(403);
      expect(upstream.seen).toHaveLength(0);
    });
  });

  it('forwards the eight linked-account routes, with a server name or a 24 hex flow id, and nothing else under that path', async () => {
    const flow = '0123456789abcdef01234567';
    const base = '/api/tenant/settings/linked-accounts';
    await request(app).get(base).expect(200);
    await request(app).put(`${base}/telegram/key`).send({ apiId: '1', apiHash: 'a' }).expect(200);
    await request(app).post(`${base}/accounts`).send({ kind: 'whatsapp' }).expect(200);
    await request(app).delete(`${base}/accounts/whatsapp-ann`).expect(200);
    await request(app).post(`${base}/flows`).send({ kind: 'telegram' }).expect(200);
    await request(app).get(`${base}/flows/${flow}`).expect(200);
    await request(app)
      .post(`${base}/flows/${flow}/input`)
      .send({ field: 'code', value: '1' })
      .expect(200);
    await request(app).delete(`${base}/flows/${flow}`).expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/linked-accounts',
      'PUT /v1/linked-accounts/telegram/key',
      'POST /v1/linked-accounts/accounts',
      'DELETE /v1/linked-accounts/accounts/whatsapp-ann',
      'POST /v1/linked-accounts/flows',
      `GET /v1/linked-accounts/flows/${flow}`,
      `POST /v1/linked-accounts/flows/${flow}/input`,
      `DELETE /v1/linked-accounts/flows/${flow}`,
    ]);
    upstream.seen.length = 0;
    for (const [method, path] of [
      ['get', '/linked-accounts/accounts'],
      ['put', '/linked-accounts/accounts/whatsapp-ann'],
      ['delete', '/linked-accounts/accounts'],
      ['post', '/linked-accounts'],
      ['delete', '/linked-accounts'],
      ['get', '/linked-accounts/telegram/key'],
      ['post', '/linked-accounts/telegram/key'],
      ['put', '/linked-accounts/whatsapp/key'],
      ['get', '/linked-accounts/flows'],
      ['put', '/linked-accounts/flows'],
      ['get', `/linked-accounts/flows/${flow.toUpperCase()}`],
      ['get', `/linked-accounts/flows/${flow.slice(1)}`],
      ['get', `/linked-accounts/flows/${flow}0`],
      ['put', `/linked-accounts/flows/${flow}`],
      ['post', `/linked-accounts/flows/${flow}`],
      ['get', `/linked-accounts/flows/${flow}/input`],
      ['delete', `/linked-accounts/flows/${flow}/input`],
      ['post', `/linked-accounts/flows/${flow}/code`],
      ['post', `/linked-accounts/flows/${flow}/input/more`],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toEqual([]);
  });

  it('forwards the seven Google account routes, with a server name or a 24 hex flow id, and nothing else under that path', async () => {
    const flow = '0123456789abcdef01234567';
    const base = '/api/tenant/settings/google-accounts';
    await request(app).get(base).expect(200);
    await request(app).put(`${base}/client`).send({ server: 'gws-work', file: '{}' }).expect(200);
    await request(app).delete(`${base}/client/gws-work`).expect(200);
    await request(app).post(`${base}/sign-ins`).send({ server: 'gws-work' }).expect(200);
    await request(app).get(`${base}/sign-ins/${flow}`).expect(200);
    await request(app).post(`${base}/sign-ins/${flow}/address`).send({ address: 'x' }).expect(200);
    await request(app).delete(`${base}/sign-ins/${flow}`).expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/google-accounts',
      'PUT /v1/google-accounts/client',
      'DELETE /v1/google-accounts/client/gws-work',
      'POST /v1/google-accounts/sign-ins',
      `GET /v1/google-accounts/sign-ins/${flow}`,
      `POST /v1/google-accounts/sign-ins/${flow}/address`,
      `DELETE /v1/google-accounts/sign-ins/${flow}`,
    ]);
    upstream.seen.length = 0;
    for (const [method, path] of [
      ['post', '/google-accounts'],
      ['delete', '/google-accounts'],
      ['get', '/google-accounts/client'],
      ['post', '/google-accounts/client'],
      ['delete', '/google-accounts/client'],
      ['delete', '/google-accounts/client/gws-work/more'],
      ['delete', '/google-accounts/client/../x'],
      ['get', '/google-accounts/sign-ins'],
      ['put', '/google-accounts/sign-ins'],
      ['get', `/google-accounts/sign-ins/${flow.toUpperCase()}`],
      ['get', `/google-accounts/sign-ins/${flow.slice(1)}`],
      ['put', `/google-accounts/sign-ins/${flow}`],
      ['post', `/google-accounts/sign-ins/${flow}`],
      ['get', `/google-accounts/sign-ins/${flow}/address`],
      ['put', `/google-accounts/sign-ins/${flow}/address`],
      ['post', `/google-accounts/sign-ins/${flow}/address/more`],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toEqual([]);
  });

  it('forwards the browser, connector-test and model-test routes, with a profile name in the path', async () => {
    await request(app).get('/api/tenant/settings/browsers').expect(200);
    await request(app).post('/api/tenant/settings/browsers').send({ name: 'support' }).expect(200);
    await request(app)
      .post('/api/tenant/settings/browsers/support-inbox/cookies/preview')
      .send({ text: 'x' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/browsers/support-inbox/cookies')
      .send({ text: 'x' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/connectors/test')
      .send({ url: 'https://mcp.example.com/', key: 'k' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/models/test')
      .send({
        kind: 'openai-compatible',
        baseURL: 'https://llm.example.com/v1',
        model: 'm',
        key: 'k',
      })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/models/refresh')
      .send({ provider: 'openai' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/models/plan')
      .send({ service: 'claude' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/models/catalog')
      .send({ action: 'hide', provider: 'openai', models: ['gpt-x'] })
      .expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/browsers',
      'POST /v1/browsers',
      'POST /v1/browsers/support-inbox/cookies/preview',
      'POST /v1/browsers/support-inbox/cookies',
      'POST /v1/connectors/test',
      'POST /v1/models/test',
      'POST /v1/models/refresh',
      'POST /v1/models/plan',
      'POST /v1/models/catalog',
    ]);
    expect(JSON.parse(upstream.seen[4].body)).toEqual({
      url: 'https://mcp.example.com/',
      key: 'k',
    });
    expect(JSON.parse(upstream.seen[5].body)).toEqual({
      kind: 'openai-compatible',
      baseURL: 'https://llm.example.com/v1',
      model: 'm',
      key: 'k',
    });
    expect(JSON.parse(upstream.seen[6].body)).toEqual({ provider: 'openai' });
    expect(JSON.parse(upstream.seen[7].body)).toEqual({ service: 'claude' });
    expect(JSON.parse(upstream.seen[8].body)).toEqual({
      action: 'hide',
      provider: 'openai',
      models: ['gpt-x'],
    });
  });

  it('forwards the catalog, discover, proposal and classify routes of the connector wizards, and never the check route', async () => {
    await request(app).get('/api/tenant/settings/connectors/catalog').expect(200);
    await request(app)
      .post('/api/tenant/settings/connectors/discover')
      .send({ url: 'https://mcp.example.com/mcp', key: 'k' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/connectors/proposal')
      .send({ tools: [{ name: 'get_a', readOnly: null }] })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/connectors/tracker/classify')
      .send({ readTools: ['get_*'], expectedRevision: 'abc1234' })
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/connectors/tracker/check')
      .send({ ok: true })
      .expect(404);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/connectors/catalog',
      'POST /v1/connectors/discover',
      'POST /v1/connectors/proposal',
      'POST /v1/connectors/tracker/classify',
    ]);
    expect(JSON.parse(upstream.seen[1].body)).toEqual({
      url: 'https://mcp.example.com/mcp',
      key: 'k',
    });
    expect(JSON.parse(upstream.seen[3].body)).toEqual({
      readTools: ['get_*'],
      expectedRevision: 'abc1234',
    });
    expect(upstream.seen[3].headers['x-vera-identity']).toBeTruthy();
  });

  it('answers 404 for a connector name that is not one, and for any other connector route', async () => {
    for (const [method, path] of [
      ['post', '/connectors/bad%20name/classify'],
      ['post', '/connectors/-x/classify'],
      ['post', `/connectors/${'x'.repeat(65)}/classify`],
      ['get', '/connectors/tracker/classify'],
      ['post', '/connectors/tracker/other'],
      ['post', '/connectors/catalog'],
      ['get', '/connectors/discover'],
      ['get', '/connectors/proposal'],
      ['get', '/connectors/catalog/acme'],
      ['post', '/connectors/catalog/acme/logo'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("forwards a browser profile's removal by its name, and nothing else under a profile", async () => {
    await request(app).delete('/api/tenant/settings/browsers/support').expect(200);
    for (const name of ['Bad_Name', 'a', '1abc', 'x'.repeat(33), 'has.dot', '..']) {
      await request(app).delete(`/api/tenant/settings/browsers/${name}`).expect(404);
    }
    await request(app).delete('/api/tenant/settings/browsers/support/cookies').expect(404);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'DELETE /v1/browsers/support',
    ]);
  });

  it('does not forward the token form of the old connection, the round trips through GitHub, or what only the dispatch service calls', async () => {
    for (const [method, path] of [
      ['put', '/github'],
      ['delete', '/github'],
      ['post', '/github'],
      ['get', '/github/token'],
      ['post', '/github/app/start'],
      ['post', '/github/user/start'],
      ['post', '/github/callbacks/app'],
      ['post', '/github/callbacks/user'],
      ['post', '/github/access'],
      ['post', '/github/run-token'],
      ['post', '/github/clone-token'],
      ['post', '/github/skills-token'],
      ['post', '/github/pull-request'],
      ['get', '/github/app'],
      ['put', '/github/user'],
      ['put', '/repos'],
      ['put', '/repos/.hidden'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers 404 for a repository name that is not a repository name, and for any other repository route', async () => {
    for (const name of ['.hidden', '-dash', 'a'.repeat(101), 'has%20space', 'a%2Fb', '..']) {
      await request(app).delete(`/api/tenant/settings/repos/${name}`).expect(404);
    }
    for (const [method, path] of [
      ['get', '/repos/web-app'],
      ['put', '/repos'],
      ['delete', '/repos'],
      ['post', '/repos/web-app'],
      ['delete', '/repos/web-app/key'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('answers 404 for a profile name that is not a profile name, and for any other browser, connector or model route', async () => {
    for (const name of ['Bad_Name', 'a', '1abc', 'x'.repeat(33), 'has.dot', '..']) {
      await request(app)
        .post(`/api/tenant/settings/browsers/${name}/cookies`)
        .send({ text: 'x' })
        .expect(404);
      await request(app)
        .post(`/api/tenant/settings/browsers/${name}/cookies/preview`)
        .send({ text: 'x' })
        .expect(404);
    }
    for (const [method, path] of [
      ['get', '/browsers/support/cookies'],
      ['get', '/browsers/support'],
      ['delete', '/browsers'],
      ['put', '/browsers'],
      ['post', '/browsers/support/cookies/other'],
      ['post', '/browsers/support/profile'],
      ['get', '/connectors/test'],
      ['post', '/connectors'],
      ['post', '/connectors/other'],
      ['get', '/models/test'],
      ['post', '/models'],
      ['post', '/models/other'],
      ['post', '/models/test/extra'],
      ['get', '/models/refresh'],
      ['get', '/models/plan'],
      ['post', '/models/plan/extra'],
      ['get', '/models/catalog'],
      ['post', '/models/catalog/extra'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards the update routes by method, with the JSON body of a run, and keeps any other update path a 404', async () => {
    await request(app).get('/api/tenant/settings/updates').expect(200);
    await request(app).post('/api/tenant/settings/updates/check').send({}).expect(200);
    await request(app).post('/api/tenant/settings/updates/run').send({ to: '1.4.0' }).expect(200);
    await request(app).post('/api/tenant/settings/updates/rollback').send({}).expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/updates',
      'POST /v1/updates/check',
      'POST /v1/updates/run',
      'POST /v1/updates/rollback',
    ]);
    expect(JSON.parse(upstream.seen[2].body)).toEqual({ to: '1.4.0' });
    upstream.seen.length = 0;
    for (const [method, path] of [
      ['put', '/updates'],
      ['post', '/updates'],
      ['get', '/updates/run'],
      ['get', '/updates/check'],
      ['delete', '/updates/rollback'],
      ['get', '/updates/some-id'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards the backup routes by method, with the JSON body of a run and of a settings save, and keeps any other backup path a 404', async () => {
    await request(app).get('/api/tenant/settings/backups').expect(200);
    await request(app).post('/api/tenant/settings/backups/run').send({}).expect(200);
    await request(app)
      .put('/api/tenant/settings/backups/settings')
      .send({ dir: null, schedule: { every: 'week', keep: 7 } })
      .expect(200);
    await request(app).get('/api/tenant/settings/backups/key').expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /v1/backups',
      'POST /v1/backups/run',
      'PUT /v1/backups/settings',
      'GET /v1/backups/key',
    ]);
    expect(JSON.parse(upstream.seen[2].body)).toEqual({
      dir: null,
      schedule: { every: 'week', keep: 7 },
    });
    upstream.seen.length = 0;
    for (const [method, path] of [
      ['put', '/backups'],
      ['get', '/backups/run'],
      ['post', '/backups/settings'],
      ['post', '/backups/key'],
      ['delete', '/backups/some-copy'],
      ['get', '/backups/restore'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('forwards the installation check’s last result as a read and keeps every other method and path under it a 404', async () => {
    await request(app).get('/api/tenant/settings/health').expect(200);
    expect(upstream.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /v1/health']);
    upstream.seen.length = 0;
    for (const [method, path] of [
      ['post', '/health'],
      ['put', '/health'],
      ['delete', '/health'],
      ['get', '/health/now'],
    ]) {
      await request(app)[method](`/api/tenant/settings${path}`).send({}).expect(404);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('passes only the query names the service reads, as numbers', async () => {
    await request(app)
      .get('/api/tenant/settings/history?limit=5&skip=10&x=1&before=abc')
      .expect(200);
    expect(upstream.seen[0].url).toBe('/v1/history?limit=5&skip=10');
  });

  it('passes the path of a prompt, legal or brand file, and nothing else', async () => {
    await request(app).get('/api/tenant/settings/file?path=prompts/voice/chat.md&x=1').expect(200);
    await request(app).get('/api/tenant/settings/file?path=../../etc/passwd').expect(200);
    await request(app).get('/api/tenant/settings/image?path=brand/logos/acme.svg').expect(200);
    await request(app).get('/api/tenant/settings/image?path=build/avatars/acme.png').expect(200);
    expect(upstream.seen.map((s) => s.url)).toEqual([
      '/v1/file?path=prompts%2Fvoice%2Fchat.md',
      '/v1/file',
      '/v1/image?path=brand%2Flogos%2Facme.svg',
      '/v1/image',
    ]);
  });

  it('is a 502 with a fixed message when the service is down, and a fixed one when it answers rubbish', async () => {
    upstream.behaviour.body = '<html>not json';
    const rubbish = await request(app).get('/api/tenant/settings/state').expect(200);
    expect(rubbish.body.code).toBe('bad_gateway');
    upstream.server.close();
    const res = await request(app).get('/api/tenant/settings/state').expect(502);
    expect(res.body).toEqual({
      ok: false,
      code: 'unreachable',
      message: 'the Settings service is not answering',
    });
  });

  it('forwards the Access view and the approvals with the filters the service reads and no other query, and the withdrawal of one approval', async () => {
    const approval = `ap_${'a'.repeat(24)}`;
    await request(app)
      .get(
        '/api/tenant/settings/access?secret=deploy-token&person=kay@example.com&since=2026-12-01&limit=5&x=1&state=active',
      )
      .expect(200);
    await request(app)
      .get('/api/tenant/settings/access?secret=Bad%20Name&person=nobody')
      .expect(200);
    await request(app).get('/api/tenant/settings/lease-approvals?state=active&x=1').expect(200);
    await request(app)
      .post(`/api/tenant/settings/lease-approvals/${approval}/withdraw`)
      .send({})
      .expect(200);
    await request(app)
      .post('/api/tenant/settings/lease-approvals/ap_short/withdraw')
      .send({})
      .expect(404);
    await request(app).post('/api/tenant/settings/lease-approvals').send({}).expect(404);
    expect(upstream.seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /v1/access?limit=5&secret=deploy-token&person=kay%40example.com&since=2026-12-01&state=active',
      'GET /v1/access',
      'GET /v1/lease-approvals?state=active',
      `POST /v1/lease-approvals/${approval}/withdraw`,
    ]);
  });

  it('refuses a body over the limit', async () => {
    await request(app)
      .post('/api/tenant/settings/changes')
      .send({ pad: 'x'.repeat(5 * 1024 * 1024) })
      .expect(413);
    expect(upstream.seen).toHaveLength(0);
  });
  describe('logos', () => {
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(40),
    ]);

    it('passes a connector logo on as a picture, from the service, for the signed-in person, served inert', async () => {
      upstream.behaviour.type = 'image/png';
      upstream.behaviour.raw = PNG;
      const res = await request(app)
        .get('/api/tenant/settings/logos/connector/linear-studio')
        .expect(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
      expect(res.headers['content-disposition']).toBe('inline; filename="logo"');
      expect(res.headers['cache-control']).toBe('private, max-age=300');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['x-leak']).toBeUndefined();
      expect(Buffer.compare(res.body, PNG)).toBe(0);
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0].url).toBe('/v1/logos/connector/linear-studio');
      expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
      expect(upstream.seen[0].headers['x-vera-identity']).toBeTruthy();
    });

    it("passes a catalog connector's own logo on as a picture, served inert, and never asks for an id that is not one", async () => {
      upstream.behaviour.type = 'image/svg+xml';
      upstream.behaviour.raw = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
      const res = await request(app)
        .get('/api/tenant/settings/connectors/catalog/linear/logo')
        .expect(200);
      expect(res.headers['content-type']).toBe('image/svg+xml');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-disposition']).toBe('inline; filename="logo"');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(upstream.seen.map((s) => s.url)).toEqual(['/v1/connectors/catalog/linear/logo']);
      expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
      expect(upstream.seen[0].headers['x-vera-identity']).toBeTruthy();
      for (const id of ['Linear', 'a', '1x', '..%2Fstate', 'x'.repeat(32), 'has_underscore']) {
        await request(app).get(`/api/tenant/settings/connectors/catalog/${id}/logo`).expect(404);
      }
      expect(upstream.seen).toHaveLength(1);
      upstream.behaviour.status = 404;
      upstream.behaviour.type = 'application/json';
      upstream.behaviour.raw = null;
      await request(app).get('/api/tenant/settings/connectors/catalog/linear/logo').expect(404);
    });

    it("passes a site's logo of a browser profile on, an SVG as an SVG", async () => {
      upstream.behaviour.type = 'image/svg+xml';
      upstream.behaviour.raw = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
      const res = await request(app)
        .get('/api/tenant/settings/logos/site/main/github.com')
        .expect(200);
      expect(res.headers['content-type']).toBe('image/svg+xml');
      expect(upstream.seen[0].url).toBe('/v1/logos/site/main/github.com');
    });

    it.each([
      ['a page', 'text/html', Buffer.from('<html>login</html>')],
      ['JSON', 'application/json', Buffer.from('{"ok":true}')],
      ['an octet stream', 'application/octet-stream', PNG],
      ['a picture over the cap', 'image/png', Buffer.alloc(128 * 1024 + 1)],
      ['an empty picture', 'image/png', Buffer.alloc(0)],
    ])(
      'is a 404 when the service sends %s: the page draws a letter mark',
      async (_what, type, raw) => {
        upstream.behaviour.type = type;
        upstream.behaviour.raw = raw;
        const res = await request(app).get('/api/tenant/settings/logos/connector/linear-studio');
        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/json/);
      },
    );

    it('is a 404 when the service has no logo for that person, and when it cannot be reached', async () => {
      upstream.behaviour.status = 404;
      upstream.behaviour.type = 'application/json';
      await request(app).get('/api/tenant/settings/logos/connector/linear-studio').expect(404);
      upstream.server.close();
      await request(app).get('/api/tenant/settings/logos/site/main/github.com').expect(404);
    });

    it.each([
      '/api/tenant/settings/logos/connector/..%2Fstate',
      '/api/tenant/settings/logos/connector/a%20b',
      '/api/tenant/settings/logos/site/Main/github.com',
      '/api/tenant/settings/logos/site/main/GitHub.com',
      '/api/tenant/settings/logos/site/main/127.0.0.1:8080',
      '/api/tenant/settings/logos/site/main/a',
    ])('never asks the service for %s', async (url) => {
      await request(app).get(url).expect(404);
      expect(upstream.seen).toHaveLength(0);
    });

    it('needs a session', async () => {
      mockSignedIn = false;
      await request(app).get('/api/tenant/settings/logos/connector/linear-studio').expect(401);
      expect(upstream.seen).toHaveLength(0);
    });
  });
});
