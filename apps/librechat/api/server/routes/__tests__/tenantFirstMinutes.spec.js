/**
 * The first minutes (`routes/tenantFirstMinutes.js` and the account-creation methods): who is put in them, what ends them, and
 * that only an account made with them has Vera's rounds off.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/models', () => {
  const mongoose = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(mongoose);
  return createMethods(mongoose);
});
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: async (req, res, next) => {
    req.user = await require('~/models').getUserById(req.headers['x-user'], '-password');
    req.user.id = String(req.user._id);
    next();
  },
}));
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = { modelSpecs: { list: [] } };
  next();
});

const db = require('~/models');
const router = require('../tenantFirstMinutes');
const { personWants } = require('~/server/services/initiative');

let server;
let app;
let count = 0;

const account = (extra = {}) => ({
  email: `person${++count}@example.com`,
  name: 'Ada Rossi',
  provider: 'local',
  ...extra,
});
const made = (extra) => db.createUser(account(extra), undefined, true, true);
const read = (user) => db.getUserById(String(user._id), 'personalization');
const as = (user) => ({
  get: () => request(app).get('/').set('x-user', String(user._id)),
  step: (step) => request(app).put('/').set('x-user', String(user._id)).send({ step }),
  end: () => request(app).delete('/').set('x-user', String(user._id)),
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  app = express();
  app.use(router);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
  delete process.env.TENANT_ACCESS;
  delete process.env.TENANT_FIRST_MINUTES;
});

beforeEach(async () => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [],
  });
  delete process.env.TENANT_FIRST_MINUTES;
  await mongoose.connection.db.dropDatabase();
});

describe('who is in the first minutes', () => {
  it('is an account made from now on, whichever way it was made, with her rounds off', async () => {
    const registered = await made();
    const { value: firstSignIn } = await db.createUserIfAbsent(account({ provider: 'openid' }));
    for (const user of [registered, firstSignIn]) {
      expect((await as(user).get()).body).toEqual({ step: 'look', ready: true, admin: false });
      expect(await personWants(String(user._id))).toBe(false);
    }
  });

  it('is never an account of before, which keeps its rounds and is never opened', async () => {
    const old = await mongoose.models.User.create(account());
    expect((await as(old).get()).body.step).toBeNull();
    expect((await as(old).step('look')).status).toBe(409);
    expect((await as(old).end()).status).toBe(204);
    expect((await read(old)).personalization.firstMinutes).toBeUndefined();
    expect(await personWants(String(old._id))).toBe(true);
  });

  it('is not a guest', async () => {
    const guest = await made({ role: 'GUEST', guestExpiresAt: new Date(Date.now() + 60_000) });
    expect((await as(guest).get()).status).toBe(404);
    expect((await read(guest)).personalization.firstMinutes).toBeUndefined();
  });

  it.each([
    ['without the tenant layer', () => delete process.env.TENANT_ACCESS],
    ['with TENANT_FIRST_MINUTES=false', () => (process.env.TENANT_FIRST_MINUTES = 'false')],
  ])('is nobody %s', async (_name, arrange) => {
    arrange();
    const user = await made();
    expect((await read(user)).personalization.firstMinutes).toBeUndefined();
    expect(await personWants(String(user._id))).toBe(true);
  });
});

describe('the screen a person is at', () => {
  it('is kept, and refused where it is none of the four', async () => {
    const user = await made();
    expect((await as(user).step('tools')).status).toBe(204);
    expect((await as(user).step('team')).status).toBe(400);
    expect((await as(user).step(undefined)).status).toBe(400);
    expect((await as(user).get()).body.step).toBe('tools');
  });

  it('is gone once they finish or leave, and nothing brings it back', async () => {
    const user = await made();
    expect((await as(user).end()).status).toBe(204);
    expect((await as(user).get()).body.step).toBeNull();
    expect((await as(user).step('look')).status).toBe(409);
    /* The rounds stay as they were: off until the person turns them on. */
    expect(await personWants(String(user._id))).toBe(false);
  });
});

it('tells an administrator that choosing the models is theirs', async () => {
  const owner = await made({ email: 'owner@example.com', role: 'ADMIN' });
  expect((await as(owner).get()).body.admin).toBe(true);
});
