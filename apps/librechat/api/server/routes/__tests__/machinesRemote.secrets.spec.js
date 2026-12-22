const http = require('node:http');
const express = require('express');
const request = require('supertest');

/** The keys a connected machine may read, set and list through the relay; every decision is the Settings service's, the relay only carries it. */

const ADA_KEY = `vm_${'a'.repeat(64)}`;
const BOB_KEY = `vm_${'b'.repeat(64)}`;
const REVOKED_KEY = `vm_${'e'.repeat(64)}`;
const ada = { id: 'user-ada', email: 'Ada@Example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const KEYS = {
  [ADA_KEY]: { machine: { id: 'ada-devbox', receives: { memory: true } }, user: ada },
  [BOB_KEY]: { machine: { id: 'bob-laptop', receives: {} }, user: bob },
};
const mockKeys = () => KEYS;
const mockState = { revoked: new Set() };
const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));
jest.mock('~/server/services/machines', () => ({
  authenticateKey: jest.fn(async (key) =>
    mockState.revoked.has(key) ? null : (mockKeys()[key] ?? null),
  ),
  machineExists: jest.fn(async () => true),
  hiddenSection: () => null,
}));
const mockMachineLease = jest.fn();
jest.mock('~/server/services/TenantEscalationClient', () => ({
  machineLease: (...args) => mockMachineLease(...args),
}));
jest.mock('~/server/services/tenantAccess', () => ({ can: () => true }));
jest.mock('~/server/middleware/limiters/machinePairLimiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    pairAddressLimiter: pass,
    pairTicketLimiter: pass,
    pollAddressLimiter: pass,
    pollTokenLimiter: pass,
  };
});
jest.mock('~/db/models', () => ({ User: {}, Machine: {}, MachinePairing: {} }));

const machinesRemote = require('../machinesRemote');

const SETTINGS_KEY = `settings-${'k'.repeat(24)}`;
const IDENTITY_KEY = 'identity-key-0123456789-0123456789-abcdef';
const ENV = { ...process.env };
/** A value that must reach the machine that asked and nothing else: not a log line, not a header, not another route. */
const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-logged`;

const claimsOf = (value) =>
  JSON.parse(Buffer.from(String(value).split('.')[1], 'base64url').toString());

let settings;
let seen;
let answer;
let head;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

beforeAll(async () => {
  settings = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const claims = claimsOf(req.headers['x-vera-identity'] ?? 'v1.e30.x');
      seen.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        claims,
        body: text === '' ? null : JSON.parse(text),
      });
      if (req.headers.authorization !== `Bearer ${SETTINGS_KEY}` || claims.aud !== 'settings') {
        res.writeHead(401).end();
        return;
      }
      const reply = answer(req, claims);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  const port = await listen(settings);
  process.env.TENANT_SETTINGS_URL = `http://127.0.0.1:${port}`;
  process.env.TENANT_SETTINGS_API_KEY = SETTINGS_KEY;
  process.env.VERA_IDENTITY_KEY = IDENTITY_KEY;
  const app = express();
  app.use('/api/machines/remote', machinesRemote);
  head = http.createServer(app);
  await listen(head);
});

afterAll(async () => {
  process.env = ENV;
  await new Promise((resolve) => settings.close(resolve));
  await new Promise((resolve) => head.close(resolve));
});

beforeEach(() => {
  seen = [];
  mockState.revoked = new Set();
  Object.values(mockLogger).forEach((fn) => fn.mockClear());
  answer = () => ({ status: 200, body: {} });
});

const base = '/api/machines/remote/secrets';
const get = (path, key = ADA_KEY) =>
  request(head).get(`${base}${path}`).set('Authorization', `Bearer ${key}`);
const put = (path, body, key = ADA_KEY) =>
  request(head).put(`${base}${path}`).set('Authorization', `Bearer ${key}`).send(body);

describe('GET /secrets', () => {
  it('lists the names granted to this machine for its person, asking the Settings service as that person', async () => {
    answer = () => ({
      status: 200,
      body: { secrets: [{ name: 'pitchbox-env', type: 'env', note: null, path: '~/p/.env' }] },
    });
    const res = await get('').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      secrets: [{ name: 'pitchbox-env', type: 'env', note: null, path: '~/p/.env' }],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: '/v1/machine/secrets?machineId=ada-devbox',
      authorization: `Bearer ${SETTINGS_KEY}`,
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
    });
  });

  it('refuses a missing or unknown key and a revoked machine, and asks the Settings service nothing', async () => {
    await request(head).get(base).expect(401);
    expect((await get('', `vm_${'f'.repeat(64)}`).expect(401)).body).toEqual({
      code: 'MACHINE_KEY_INVALID',
    });
    mockState.revoked.add(ADA_KEY);
    expect((await get('').expect(401)).body).toEqual({ code: 'MACHINE_KEY_INVALID' });
    expect(seen).toHaveLength(0);
  });

  it('answers what the Settings service cannot: 404 when the install has none, 502 when it fails or answers something else', async () => {
    const address = process.env.TENANT_SETTINGS_URL;
    answer = () => ({ status: 500, body: { message: 'secret detail' } });
    const failed = await get('').expect(502);
    expect(failed.body).toEqual({ code: 'SECRETS_UNAVAILABLE' });
    answer = () => ({ status: 200, body: { not: 'a list' } });
    await get('').expect(502);
    delete process.env.TENANT_SETTINGS_URL;
    expect((await get('').expect(404)).body).toEqual({ code: 'SECRETS_NOT_CONFIGURED' });
    process.env.TENANT_SETTINGS_URL = address;
  });

  it('serves only GET on the list', async () => {
    const res = await request(head)
      .delete(base)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .expect(405);
    expect(res.headers.allow).toBe('GET');
    expect(seen).toHaveLength(0);
  });
});

describe('GET /secrets/:name', () => {
  it('answers the value of a key granted to this machine, never cached, asking as this machine and this person', async () => {
    answer = () => ({
      status: 200,
      body: { name: 'linear-vortex', type: 'token', path: null, value: VALUE },
    });
    const res = await get('/linear-vortex').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ name: 'linear-vortex', type: 'token', path: null, value: VALUE });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/secrets/linear-vortex/read',
      authorization: `Bearer ${SETTINGS_KEY}`,
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
      body: { machineId: 'ada-devbox', owner: 'ada@example.com' },
    });
  });

  it('never logs a value: not on success, not when the service fails, not when it answers something else', async () => {
    answer = () => ({ status: 200, body: { name: 'k', type: 'token', path: null, value: VALUE } });
    await get('/k').expect(200);
    answer = () => ({ status: 500, body: { value: VALUE } });
    await get('/k').expect(502);
    answer = () => ({ status: 200, body: { value: 42 } });
    await get('/k').expect(502);
    const logged = JSON.stringify(Object.values(mockLogger).map((fn) => fn.mock.calls));
    expect(logged).not.toContain(VALUE);
  });

  it('relays a refusal with its code, so a key that is not granted is a 404 and one with no value a 409', async () => {
    answer = () => ({
      status: 404,
      body: { ok: false, code: 'not_found', message: 'there is no such key for this machine' },
    });
    const missing = await get('/pitchbox-env', BOB_KEY).expect(404);
    expect(missing.body).toEqual({
      code: 'NOT_FOUND',
      message: 'there is no such key for this machine',
    });
    expect(seen[0].body).toEqual({ machineId: 'bob-laptop', owner: 'bob@example.com' });
    answer = () => ({
      status: 409,
      body: { code: 'not_set', message: 'this key has no value yet' },
    });
    expect((await get('/linear-vortex').expect(409)).body.code).toBe('NOT_SET');
    answer = () => ({ status: 403, body: { code: 'forbidden', message: 'not the installation' } });
    expect((await get('/linear-vortex').expect(403)).body.code).toBe('FORBIDDEN');
  });

  it('refuses a revoked machine exactly as the connector relay does, before the Settings service is asked', async () => {
    mockState.revoked.add(REVOKED_KEY);
    KEYS[REVOKED_KEY] = KEYS[ADA_KEY];
    await get('/linear-vortex', REVOKED_KEY).expect(401);
    mockState.revoked.add(ADA_KEY);
    expect((await get('/linear-vortex').expect(401)).body).toEqual({ code: 'MACHINE_KEY_INVALID' });
    expect(seen).toHaveLength(0);
  });

  it('answers 404 to a name that cannot be a key, whoever asks, and 405 to any method but GET and PUT', async () => {
    await get('/Bad_Name').expect(404);
    await request(head).get(`${base}/Bad_Name`).expect(404);
    await get('/a/b').expect(404);
    const res = await request(head)
      .delete(`${base}/linear-vortex`)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .expect(405);
    expect(res.headers.allow).toBe('GET, PUT');
    await request(head).get(`${base}/linear-vortex`).expect(401);
    expect(seen).toHaveLength(0);
  });
});

describe('PUT /secrets/:name', () => {
  it('sets a value as this machine and person, and passes only what a value takes', async () => {
    answer = () => ({ status: 201, body: { name: 'stripe-pitchbox', created: true, set: true } });
    const res = await put('/stripe-pitchbox', {
      value: VALUE,
      note: 'Stripe test key',
      type: 'token',
    }).expect(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ name: 'stripe-pitchbox', created: true, set: true });
    expect(seen[0]).toMatchObject({
      method: 'PUT',
      url: '/v1/secrets/stripe-pitchbox',
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
      body: { value: VALUE, note: 'Stripe test key', type: 'token', machineId: 'ada-devbox' },
    });
    expect(JSON.stringify(Object.values(mockLogger).map((fn) => fn.mock.calls))).not.toContain(
      VALUE,
    );
  });

  it('takes the machine id from the key and never from the body, and refuses a body with any other field', async () => {
    answer = () => ({ status: 200, body: { name: 'k', created: false, set: true } });
    await put('/k', { value: 'v', machineId: 'bob-laptop' }).expect(400);
    await put('/k', { value: 'v', owner: 'bob@example.com' }).expect(400);
    await request(head)
      .put(`${base}/k`)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .send([1])
      .expect(400);
    expect(seen).toHaveLength(0);
    await put('/k', { value: 'v' }).expect(200);
    expect(seen[0].body).toEqual({ value: 'v', machineId: 'ada-devbox' });
  });

  it('relays the refusal of a person who does not hold secrets.write, and of a machine the name is not granted to', async () => {
    answer = () => ({
      status: 403,
      body: { code: 'forbidden', message: 'this account does not hold secrets.write' },
    });
    expect((await put('/k', { value: 'v' }, BOB_KEY).expect(403)).body.code).toBe('FORBIDDEN');
    answer = () => ({
      status: 404,
      body: { code: 'not_found', message: 'there is no such key for this machine' },
    });
    await put('/k', { value: 'v' }).expect(404);
  });

  it('refuses a revoked machine before reading its body, and a body too large', async () => {
    mockState.revoked.add(ADA_KEY);
    await put('/k', { value: 'v' }).expect(401);
    expect(seen).toHaveLength(0);
    mockState.revoked.clear();
    await put('/k', { value: 'x'.repeat(70_000) }).expect(413);
    expect(seen).toHaveLength(0);
  });

  it('takes a value of the size the Settings service takes (16 KB, which JSON escaping may enlarge)', async () => {
    answer = () => ({ status: 200, body: { name: 'k', created: false, set: true } });
    await put('/k', { value: 'line\n'.repeat(3000) }).expect(200);
    expect(seen[0].body.value).toHaveLength(15000);
  });
});

/** A key is read under a short lease the secrets broker makes, which the machine gives back when its command ended. */
describe('POST /secrets/:name/lease and DELETE /secrets/leases/:id', () => {
  const LEASE = `ls_${'1'.repeat(24)}`;
  const post = (path, body, key = ADA_KEY) =>
    request(head).post(`${base}${path}`).set('Authorization', `Bearer ${key}`).send(body);
  const del = (path, key = ADA_KEY) =>
    request(head).delete(`${base}${path}`).set('Authorization', `Bearer ${key}`);

  it('asks the Settings service for a lease as this machine and person, and answers the value with the lease, never cached', async () => {
    answer = () => ({
      status: 200,
      body: {
        name: 'linear-vortex',
        type: 'token',
        path: null,
        value: VALUE,
        lease: { id: LEASE, expiresAt: '2026-12-04T10:02:00.000Z' },
      },
    });
    const res = await post('/linear-vortex/lease', { ttlSec: 30 }).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.lease).toEqual({ id: LEASE, expiresAt: '2026-12-04T10:02:00.000Z' });
    expect(res.body.value).toBe(VALUE);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/machine/secrets/linear-vortex/lease',
      authorization: `Bearer ${SETTINGS_KEY}`,
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
      body: { ttlSec: 30, machineId: 'ada-devbox', owner: 'ada@example.com' },
    });
    expect(JSON.stringify(Object.values(mockLogger).map((fn) => fn.mock.calls))).not.toContain(
      VALUE,
    );
  });

  it('takes the machine id and the person from the key and never from the body, and nothing but a time', async () => {
    answer = () => ({ status: 200, body: {} });
    await post('/k/lease', { machineId: 'bob-laptop' }).expect(400);
    await post('/k/lease', { owner: 'bob@example.com' }).expect(400);
    await post('/k/lease', { ttlSec: 'soon' }).expect(400);
    expect(seen).toHaveLength(0);
    await post('/k/lease', {}).expect(502);
    expect(seen[0].body).toEqual({ machineId: 'ada-devbox', owner: 'ada@example.com' });
  });

  it('answers 502 to a lease the Settings service made without a value or an id, and relays its refusals, a limit included', async () => {
    answer = () => ({ status: 200, body: { value: VALUE } });
    await post('/k/lease', {}).expect(502);
    answer = () => ({
      status: 404,
      body: { code: 'not_found', message: 'there is no such key for this caller' },
    });
    expect((await post('/k/lease', {}).expect(404)).body.code).toBe('NOT_FOUND');
    answer = () => ({
      status: 429,
      body: { code: 'too_many', message: 'this caller holds 32 leases already' },
    });
    expect((await post('/k/lease', {}).expect(429)).body.code).toBe('TOO_MANY');
  });

  it('refuses a revoked machine before the Settings service is asked or a body read, and a name that cannot be a key', async () => {
    mockState.revoked.add(ADA_KEY);
    await post('/k/lease', {}).expect(401);
    await del(`/leases/${LEASE}`).expect(401);
    expect(seen).toHaveLength(0);
    mockState.revoked.clear();
    await post('/Bad_Name/lease', {}).expect(404);
    await request(head).post(`${base}/k/lease`).send({}).expect(401);
  });

  it('gives a lease back as this machine and person, and refuses an id that cannot be one', async () => {
    answer = () => ({
      status: 200,
      body: { released: true, lease: { id: LEASE, state: 'released' } },
    });
    const res = await del(`/leases/${LEASE}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.released).toBe(true);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: `/v1/machine/leases/${LEASE}/release`,
      claims: { uid: 'user-ada', email: 'ada@example.com', aud: 'settings' },
      body: { machineId: 'ada-devbox', owner: 'ada@example.com' },
    });
    await del('/leases/not-a-lease').expect(404);
    answer = () => ({ status: 404, body: { code: 'not_found', message: 'no such lease' } });
    await del(`/leases/${LEASE}`, BOB_KEY).expect(404);
  });

  it('serves one method on each', async () => {
    expect((await get(`/leases/${LEASE}`).expect(405)).headers.allow).toBe('DELETE');
    expect((await get('/k/lease').expect(405)).headers.allow).toBe('POST');
    expect(seen).toHaveLength(0);
  });
});

describe('a key that asks first', () => {
  const lease = () =>
    request(head)
      .post(`${base}/deploy-key/lease`)
      .set('Authorization', `Bearer ${ADA_KEY}`)
      .send({});

  it('is handed out only after the person said yes, and the head records nothing before', async () => {
    let approved = false;
    answer = (req) => {
      if (req.url.endsWith('/approve')) {
        approved = true;
        return { status: 200, body: { approved: true } };
      }
      return approved
        ? { status: 200, body: { name: 'deploy-key', value: VALUE, lease: { id: 'ls_1' } } }
        : { status: 409, body: { code: 'approval_required', message: 'this key asks first' } };
    };
    const id = `gate-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;

    mockMachineLease.mockResolvedValue({ status: 200, body: { status: 'pending', id } });
    const waiting = await lease();
    expect(waiting.status).toBe(409);
    expect(waiting.body).toMatchObject({ code: 'APPROVAL_REQUIRED', ask: id });

    mockMachineLease.mockResolvedValue({ status: 200, body: { status: 'denied', id } });
    expect((await lease()).status).toBe(403);
    expect(approved).toBe(false);

    mockMachineLease.mockResolvedValue({ status: 200, body: { status: 'approved', id } });
    const given = await lease();
    expect(given.status).toBe(200);
    expect(given.body.value).toBe(VALUE);
    expect(mockMachineLease).toHaveBeenLastCalledWith(ada, {
      machine: 'ada-devbox',
      name: undefined,
      secret: 'deploy-key',
    });
  });
});
