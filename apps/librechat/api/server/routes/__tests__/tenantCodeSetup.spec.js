const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');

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
jest.mock('@librechat/api', () => ({
  getBasePath: () => '',
  shouldUseSecureCookie: () => false,
}));
jest.mock('~/server/services/tenantAccess', () => ({
  can: (user, capability) => user.email.startsWith('owner') || capability === 'settings.write',
}));

const app = express().use(cookieParser()).use('/api/tenant/code', require('../tenantCodeSetup'));
const realFetch = global.fetch;
const asked = [];

beforeEach(() => {
  asked.length = 0;
  process.env.TENANT_CODE_URL = 'http://code.test';
  process.env.CODE_SERVICE_KEY = 'head-key';
  global.fetch = async (url, options) => {
    asked.push({ url, body: JSON.parse(options.body) });
    return Response.json({ url: 'https://linear.test/authorize' });
  };
});

afterAll(() => {
  global.fetch = realFetch;
  delete process.env.TENANT_CODE_URL;
  delete process.env.CODE_SERVICE_KEY;
});

const owner = (call) => call.set('x-test-user', 'owner@example.com');

describe('connecting Vera in Linear from Settings', () => {
  it('is an administrator’s, one capability is not enough', async () => {
    for (const call of [
      request(app).post('/api/tenant/code/linear/start').send({ installation: 'linear' }),
      request(app).post('/api/tenant/code/linear/finish').send({}),
      request(app).get('/api/tenant/code/checks'),
    ]) {
      const answer = await call.set('x-test-user', 'editor@example.com');
      expect(answer.status).toBe(403);
    }
    expect(asked).toEqual([]);
  });

  it('keeps the value that ties the trip to this browser in a cookie, and hands it back at the end', async () => {
    const started = await owner(request(app).post('/api/tenant/code/linear/start')).send({
      installation: 'linear',
      binding: 'mine',
    });
    const [cookie] = started.headers['set-cookie'];
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/tenant\/code\/linear/);
    const { binding, host } = asked[0].body;
    expect(host).toBe('127.0.0.1');
    expect(binding).toMatch(/^[0-9a-f]{64}$/);
    expect(started.body).not.toHaveProperty('binding');

    await owner(request(app).post('/api/tenant/code/linear/finish'))
      .set('Cookie', cookie)
      .send({ state: 'a'.repeat(48), code: 'abc', email: 'sam@example.com' });
    expect(asked[1]).toEqual({
      url: 'http://code.test/head/setup/linear/finish',
      body: { state: 'a'.repeat(48), code: 'abc', binding, email: 'owner@example.com' },
    });
  });

  it('answers Linear’s callback without a session by sending the answer to the page, and nothing else', async () => {
    const answer = await request(app).get(
      `/api/tenant/code/linear/callback?state=${'a'.repeat(48)}&code=abc&next=https://evil.test`,
    );
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe(
      `/settings?area=code#linear?state=${'a'.repeat(48)}&code=abc`,
    );
    expect(asked).toEqual([]);
  });
});
