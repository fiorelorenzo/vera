const express = require('express');
const request = require('supertest');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const email = req.headers['x-test-user'];
    if (!email) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { email };
    return next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));

jest.mock('~/server/services/tenantAccess', () => ({
  can: (user, capability) => user.email.startsWith('owner') || capability === 'settings.read',
}));
jest.mock('~/server/services/machines', () => ({
  listAllMachines: async () => [
    { id: 'laptop', userId: 'u1', name: 'Laptop', hostname: 'ada.local', services: { code: true } },
    { id: 'tablet', userId: 'u1', name: 'Tablet', services: { code: false } },
    { id: 'old', userId: 'u1', name: 'Old', revokedAt: '2026-11-01', services: { code: true } },
  ],
}));

const app = express().use('/api/tenant/code', require('../tenantCode'));
const realFetch = global.fetch;
const asked = [];

beforeEach(() => {
  asked.length = 0;
  process.env.TENANT_CODE_URL = 'http://code.test';
  process.env.CODE_SERVICE_KEY = 'head-key';
  global.fetch = async (url, options) => {
    asked.push({ url, key: options.headers.authorization, body: JSON.parse(options.body) });
    return Response.json({ run: 'r2' }, { status: 409 });
  };
});

afterAll(() => {
  global.fetch = realFetch;
  delete process.env.TENANT_CODE_URL;
  delete process.env.CODE_SERVICE_KEY;
});

describe('the cards of Vera Code for a signed-in person', () => {
  it('asks the service in the name of the session, whatever the body says, and passes its answer on', async () => {
    const answer = await request(app)
      .post('/api/tenant/code/runs/APP-1/stop')
      .set('x-test-user', 'ada@example.com')
      .send({ run: 'r1', email: 'sam@example.com' });
    expect([answer.status, answer.body]).toEqual([409, { run: 'r2' }]);
    expect(asked).toEqual([
      {
        url: 'http://code.test/head/stop',
        key: 'Bearer head-key',
        body: { card: 'APP-1', run: 'r1', email: 'ada@example.com' },
      },
    ]);
  });

  it('asks nothing for a stranger, a card that is no name, or with Vera Code off', async () => {
    expect((await request(app).get('/api/tenant/code/filed')).status).toBe(401);
    const bad = await request(app)
      .get('/api/tenant/code/runs/a%2F..')
      .set('x-test-user', 'ada@example.com');
    expect(bad.status).toBe(400);
    delete process.env.CODE_SERVICE_KEY;
    const off = await request(app)
      .get('/api/tenant/code/filed')
      .set('x-test-user', 'ada@example.com');
    expect(off.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('names the paired machines to who manages people, and to nobody else', async () => {
    global.fetch = async () =>
      Response.json({
        trackers: [{ id: 'lin', ok: true }],
        runners: [
          {
            id: 'u1/laptop',
            online: true,
            running: 1,
            seenAt: '2026-12-01T10:00:00Z',
            memoryMb: 16000,
            capacity: 16,
            followsSettings: true,
          },
        ],
      });
    const all = await request(app)
      .get('/api/tenant/code/setup')
      .set('x-test-user', 'owner@example.com');
    expect(all.body.machines).toEqual([
      {
        key: 'u1/laptop',
        name: 'Laptop',
        online: true,
        running: 1,
        seenAt: '2026-12-01T10:00:00Z',
        memoryMb: 16000,
        ceiling: null,
        unable: null,
      },
    ]);
    const reader = await request(app)
      .get('/api/tenant/code/setup')
      .set('x-test-user', 'ada@example.com');
    expect(reader.body).toEqual({ trackers: [{ id: 'lin', ok: true }], machines: null });
  });
});

describe('the queue of Vera Code', () => {
  const view = { queue: [], working: [], atOnce: { held: 0, limit: 2 }, all: false };

  beforeEach(() => {
    process.env.TENANT_SETTINGS_URL = 'http://settings.test';
    process.env.TENANT_SETTINGS_API_KEY = 'settings-key';
    global.fetch = async (url, options) => {
      asked.push({ url, body: JSON.parse(options.body) });
      return Response.json(view);
    };
  });

  afterAll(() => {
    delete process.env.TENANT_SETTINGS_URL;
    delete process.env.TENANT_SETTINGS_API_KEY;
  });

  const queueOf = (email) => request(app).get('/api/tenant/code/queue').set('x-test-user', email);

  it('is asked in the name of the session, whatever the query says, and says who may change the limit', async () => {
    const person = await queueOf('ada@example.com').query({ email: 'owner@example.com' });
    expect(person.body).toEqual({ ...view, canSetLimit: false });
    expect(asked).toEqual([
      { url: 'http://code.test/head/queue', body: { email: 'ada@example.com' } },
    ]);
    expect((await queueOf('owner@example.com')).body.canSetLimit).toBe(true);
    delete process.env.TENANT_SETTINGS_URL;
    expect((await queueOf('owner@example.com')).body.canSetLimit).toBe(false);
  });

  it('puts a card first in the name of the session, and takes its link the same way', async () => {
    const card = 'personal-linear:acme/app#12';
    await request(app)
      .post('/api/tenant/code/queue/first')
      .set('x-test-user', 'ada@example.com')
      .send({ card, on: true, email: 'owner@example.com' });
    await request(app)
      .post('/api/tenant/code/queue/link')
      .set('x-test-user', 'ada@example.com')
      .send({ card });
    expect(asked).toEqual([
      { url: 'http://code.test/head/first', body: { card, on: true, email: 'ada@example.com' } },
      { url: 'http://code.test/head/link', body: { card, email: 'ada@example.com' } },
    ]);
  });

  it('asks nothing for a stranger or for a change that names no card or no direction', async () => {
    expect((await request(app).get('/api/tenant/code/queue')).status).toBe(401);
    for (const body of [{ on: true }, { card: 'APP-1' }, { card: 'x'.repeat(301), on: true }]) {
      const answer = await request(app)
        .post('/api/tenant/code/queue/first')
        .set('x-test-user', 'ada@example.com')
        .send(body);
      expect(answer.status).toBe(400);
    }
    expect(asked).toEqual([]);
  });
});
