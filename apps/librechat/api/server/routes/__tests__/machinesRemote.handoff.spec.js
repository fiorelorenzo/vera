const http = require('node:http');
const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const ADA_KEY = `vm_${'a'.repeat(64)}`;
const BOB_KEY = `vm_${'b'.repeat(64)}`;
const NOBROWSER_KEY = `vm_${'c'.repeat(64)}`;
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const eve = { id: 'user-eve', email: 'eve@example.com' };
const KEYS = {
  [ADA_KEY]: { machine: { id: 'ada-laptop' }, user: ada },
  [BOB_KEY]: { machine: { id: 'bob-laptop' }, user: bob },
  [NOBROWSER_KEY]: { machine: { id: 'eve-laptop' }, user: eve },
};

jest.mock('~/server/services/machines', () => ({
  authenticateKey: jest.fn(async (key) => mockKeys()[key] ?? null),
  machineExists: jest.fn(async () => true),
  hiddenSection: () => null,
}));
const mockKeys = () => KEYS;
jest.mock('~/server/services/tenantAccess', () => ({
  can: (user, capability) => capability === 'browser.use' && user.id !== 'user-eve',
}));
jest.mock('~/server/middleware/limiters/machinePairLimiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    pairAddressLimiter: pass,
    pairTicketLimiter: pass,
    pollAddressLimiter: pass,
    pollTokenLimiter: pass,
  };
});
jest.mock('~/server/services/TenantDispatchClient', () => ({ machineHandoff: jest.fn() }));
jest.mock('~/server/services/TenantEscalationClient', () => ({ screenStatus: jest.fn() }));

const tenantDispatch = require('~/server/services/TenantDispatchClient');
const tenantEscalation = require('~/server/services/TenantEscalationClient');
const machinesRemote = require('../machinesRemote');

const GATE_KEY = 'gate-key-0001';
const IDENTITY_KEY = 'identity-key-0123456789-0123456789-abcdef';
const ENV = { ...process.env };

const claimsOf = (value) =>
  JSON.parse(Buffer.from(String(value).split('.')[1], 'base64url').toString());

/** What each person sees of the live service: the profiles their identity may reach, by the host's own name. */
const PROFILES = {
  'user-ada': [
    { name: 'work', handoffProfile: 'work-reg', running: true, handoff: false },
    { name: 'Odd_Name', handoffProfile: null, running: true, handoff: false },
  ],
  'user-bob': [{ name: 'bobs', handoffProfile: 'bobs-reg', running: true, handoff: false }],
};

let live;
let head;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

beforeAll(async () => {
  live = http.createServer((req, res) => {
    const identity = claimsOf(req.headers['x-assistant-identity'] ?? 'v1.e30.x');
    if (req.headers['x-browser-gate-key'] !== GATE_KEY || identity.aud !== 'browser-live') {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `event: state\ndata: ${JSON.stringify({ profiles: PROFILES[identity.uid] ?? [] })}\n\n`,
    );
  });
  const livePort = await listen(live);
  process.env.TENANT_BROWSER_LIVE_URL = `http://127.0.0.1:${livePort}`;
  process.env.TENANT_BROWSER_BROKER_URL = 'http://127.0.0.1:1';
  process.env.BROWSER_GATE_KEY = GATE_KEY;
  process.env.ASSISTANT_IDENTITY_KEY = IDENTITY_KEY;
  const app = express();
  app.use('/api/machines/remote', machinesRemote);
  head = http.createServer(app);
  await listen(head);
});

afterAll(async () => {
  process.env = ENV;
  for (const server of [live, head]) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

beforeEach(() => {
  tenantDispatch.machineHandoff.mockReset();
  tenantEscalation.screenStatus.mockReset();
});

const BASE = '/api/machines/remote/browser';
const call = (method, path, key, body) => {
  const req = request(head)[method](`${BASE}${path}`);
  if (key) {
    req.set('Authorization', `Bearer ${key}`);
  }
  return body === undefined ? req : req.send(body);
};

describe('POST /api/machines/remote/browser/<profile>/handoff', () => {
  it('asks dispatch as the machine and its person, for the profile the host names, and answers what dispatch granted', async () => {
    tenantDispatch.machineHandoff.mockResolvedValue({
      granted: true,
      deadline: '2026-11-22T12:00:00.000Z',
    });
    const res = await call('post', '/work-reg/handoff', ADA_KEY, {
      reason: 'Sign in to Google',
      page: 'https://accounts.example.com/login',
      timeoutMin: 5,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ granted: true, deadline: '2026-11-22T12:00:00.000Z' });
    expect(tenantDispatch.machineHandoff).toHaveBeenCalledTimes(1);
    expect(tenantDispatch.machineHandoff).toHaveBeenCalledWith(ada, {
      profile: 'work-reg',
      machine: 'ada-laptop',
      name: 'request_handoff',
      args: {
        reason: 'Sign in to Google',
        page: 'https://accounts.example.com/login',
        timeoutMin: 5,
      },
    });
  });

  it("passes dispatch's refusal through in its words", async () => {
    const reason = 'the browser handoff is in use right now, try again in a few minutes';
    tenantDispatch.machineHandoff.mockResolvedValue({ granted: false, reason });
    const res = await call('post', '/work-reg/handoff', ADA_KEY, { reason: 'Sign in' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ granted: false, reason });
  });

  it("is refused for another person's profile and for one that does not exist, and asks dispatch nothing", async () => {
    expect((await call('post', '/bobs-reg/handoff', ADA_KEY, { reason: 'x' })).status).toBe(404);
    expect((await call('post', '/work-reg/handoff', BOB_KEY, { reason: 'x' })).status).toBe(404);
    expect((await call('post', '/nothing/handoff', ADA_KEY, { reason: 'x' })).status).toBe(404);
    expect(tenantDispatch.machineHandoff).not.toHaveBeenCalled();
  });

  it('is refused without a key, with a key of no machine, and for a person without browser.use', async () => {
    expect((await call('post', '/work-reg/handoff', undefined, { reason: 'x' })).status).toBe(401);
    expect(
      (await call('post', '/work-reg/handoff', `vm_${'f'.repeat(64)}`, { reason: 'x' })).status,
    ).toBe(401);
    const noBrowser = await call('post', '/work-reg/handoff', NOBROWSER_KEY, { reason: 'x' });
    expect(noBrowser.status).toBe(403);
    expect(noBrowser.body.code).toBe('BROWSER_NOT_GRANTED');
    expect(tenantDispatch.machineHandoff).not.toHaveBeenCalled();
  });

  it('refuses a request that is not well formed before dispatch is asked', async () => {
    for (const body of [
      {},
      { reason: '' },
      { reason: 'x'.repeat(501) },
      { reason: 'x', page: 'file:///etc/passwd' },
      { reason: 'x', page: 42 },
      { reason: 'x', timeoutMin: 0 },
      { reason: 'x', timeoutMin: 61 },
      { reason: 'x', timeoutMin: '5' },
    ]) {
      const res = await call('post', '/work-reg/handoff', ADA_KEY, body);
      expect([res.status, res.body.code]).toEqual([400, 'INVALID_HANDOFF']);
      expect(typeof res.body.reason).toBe('string');
    }
    expect(tenantDispatch.machineHandoff).not.toHaveBeenCalled();
  });

  it("says so for a profile whose name dispatch's handoff surface does not take", async () => {
    const res = await call('post', '/Odd_Name/handoff', ADA_KEY, { reason: 'x' });
    expect([res.status, res.body.code]).toEqual([400, 'INVALID_HANDOFF']);
    expect(tenantDispatch.machineHandoff).not.toHaveBeenCalled();
  });

  it('is a 502 when dispatch cannot be reached, a 503 when the person cannot be signed, a 400 with the words of a tool error', async () => {
    tenantDispatch.machineHandoff.mockRejectedValueOnce(new Error('dispatch down'));
    expect((await call('post', '/work-reg/handoff', ADA_KEY, { reason: 'x' })).status).toBe(502);
    tenantDispatch.machineHandoff.mockRejectedValueOnce(
      Object.assign(new Error('no signed identity'), { unidentified: true }),
    );
    expect((await call('post', '/work-reg/handoff', ADA_KEY, { reason: 'x' })).status).toBe(503);
    tenantDispatch.machineHandoff.mockRejectedValueOnce(
      Object.assign(new Error('page must be an http(s) URL'), { toolError: true }),
    );
    const words = await call('post', '/work-reg/handoff', ADA_KEY, { reason: 'x' });
    expect([words.status, words.body.reason]).toEqual([400, 'page must be an http(s) URL']);
  });
});

describe('GET /api/machines/remote/browser/<profile>/handoff', () => {
  it("answers whether the person's own handoff on the profile is open, as the escalation service knows it", async () => {
    tenantEscalation.screenStatus.mockResolvedValue({
      status: 200,
      body: { ok: true, open: true, heldBy: 'machine', deadline: '2026-11-22T12:00:00.000Z' },
    });
    const res = await call('get', '/work-reg/handoff', ADA_KEY);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      open: true,
      heldBy: 'machine',
      deadline: '2026-11-22T12:00:00.000Z',
      now: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    });
    expect(tenantEscalation.screenStatus).toHaveBeenCalledWith(ada, { profile: 'work-reg' });
    tenantEscalation.screenStatus.mockResolvedValue({
      status: 200,
      body: { ok: true, open: false, heldBy: null, deadline: null },
    });
    expect((await call('get', '/work-reg/handoff', ADA_KEY)).body).toMatchObject({
      open: false,
      heldBy: null,
      deadline: null,
    });
  });

  it("is refused for another person's profile, and a failing escalation service is a 502", async () => {
    expect((await call('get', '/bobs-reg/handoff', ADA_KEY)).status).toBe(404);
    expect(tenantEscalation.screenStatus).not.toHaveBeenCalled();
    tenantEscalation.screenStatus.mockRejectedValue(new Error('down'));
    expect((await call('get', '/work-reg/handoff', ADA_KEY)).status).toBe(502);
    tenantEscalation.screenStatus.mockResolvedValue({ status: 403, body: null });
    expect((await call('get', '/work-reg/handoff', ADA_KEY)).status).toBe(502);
  });
});

describe('DELETE /api/machines/remote/browser/<profile>/handoff', () => {
  it('closes the handoff this machine opened, as this machine', async () => {
    tenantDispatch.machineHandoff.mockResolvedValue({ closed: true, profile: 'work-reg' });
    const res = await call('delete', '/work-reg/handoff', ADA_KEY);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ closed: true, profile: 'work-reg' });
    expect(tenantDispatch.machineHandoff).toHaveBeenCalledWith(ada, {
      profile: 'work-reg',
      machine: 'ada-laptop',
      name: 'end_handoff',
      args: {},
    });
  });

  it("says why when it could not, and never reaches another person's profile", async () => {
    tenantDispatch.machineHandoff.mockResolvedValue({
      closed: false,
      reason: 'no handoff is open',
    });
    expect((await call('delete', '/work-reg/handoff', ADA_KEY)).body).toEqual({
      closed: false,
      reason: 'no handoff is open',
    });
    tenantDispatch.machineHandoff.mockClear();
    expect((await call('delete', '/bobs-reg/handoff', ADA_KEY)).status).toBe(404);
    expect(tenantDispatch.machineHandoff).not.toHaveBeenCalled();
  });
});

it('answers 404 to any other method on a handoff, before the key is looked at', async () => {
  expect((await call('put', '/work-reg/handoff', ADA_KEY, {})).status).toBe(404);
  expect((await call('patch', '/work-reg/handoff', undefined, {})).status).toBe(404);
});
