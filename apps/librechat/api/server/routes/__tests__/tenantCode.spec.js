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
});
