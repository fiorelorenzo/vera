const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** LOR-944: `GET /api/machines/remote/settings`, what a machine is told besides its skills: which of the product's hooks are on for it. */

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (!raw) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const [id, email] = String(raw).split(':');
    req.user = { id, email, role: 'USER' };
    return next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({
  canSee: () => true,
  requireSection: () => (_req, _res, next) => next(),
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
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const machinesRemote = require('../machinesRemote');
const machinesRouter = require('../machines');
const { HookSettings, Machine } = require('~/db/models');
const { sha256 } = require('~/server/services/machines');

const ADA = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com' };
const SAM = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
const asUser = (user) => ({ 'x-test-user': `${user.id}:${user.email}` });
const ENV = { ...process.env };
const BOOT_TIMEOUT_MS = 120_000;
const KEY = `vm_${'a'.repeat(64)}`;
const OLD_KEY = `vm_${'b'.repeat(64)}`;
const authOf = (key) => ({ Authorization: `Bearer ${key}` });

let mongod;
let app;

const machine = (id, key, extra = {}) => ({
  user: ADA.id,
  id,
  name: id,
  receives: { memory: true, skills: true, rules: true, connectors: false },
  keyHash: sha256(key),
  keyPrefix: key.slice(0, 7),
  ...extra,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await mongoose.connection.db
    .collection('users')
    .insertMany(
      [ADA, SAM].map((user) => ({ _id: new mongoose.Types.ObjectId(user.id), email: user.email })),
    );
  await Machine.syncIndexes();
  await HookSettings.syncIndexes();
  app = express();
  app.use('/api/machines/remote', machinesRemote);
  app.use(express.json());
  app.use('/api/machines', machinesRouter);
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  process.env = ENV;
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Machine.deleteMany({});
  await HookSettings.deleteMany({});
});

describe('GET /settings', () => {
  it("answers the machine's switches, all on for an old machine", async () => {
    await Machine.collection.insertOne(machine('old-desk', OLD_KEY));
    await Machine.create(machine('desk', KEY));
    const old = await request(app).get('/api/machines/remote/settings').set(authOf(OLD_KEY));
    expect(old.status).toBe(200);
    expect(old.body.hooks).toEqual({
      'reflect-gate': true,
      'gmail-format-guard': true,
      'ui-render-reminder': true,
    });

    const switched = await request(app)
      .patch('/api/machines/desk/hooks')
      .set(asUser(ADA))
      .send({ hooks: { 'gmail-format-guard': false } });
    expect(switched.status).toBe(200);
    const asked = await request(app).get('/api/machines/remote/settings').set(authOf(KEY));
    expect(asked.body.hooks).toEqual({
      'reflect-gate': true,
      'gmail-format-guard': false,
      'ui-render-reminder': true,
    });
    /** Another machine of the same person keeps its own switches. */
    expect(
      (await request(app).get('/api/machines/remote/settings').set(authOf(OLD_KEY))).body.hooks[
        'gmail-format-guard'
      ],
    ).toBe(true);
  });

  it('needs a live key of a machine, and is a GET only', async () => {
    await Machine.create(machine('desk', KEY));
    await Machine.create(machine('gone', OLD_KEY, { revokedAt: new Date() }));
    const url = '/api/machines/remote/settings';
    const none = await request(app).get(url);
    expect(none.status).toBe(401);
    expect(none.body.code).toBe('MACHINE_KEY_REQUIRED');
    expect(
      (
        await request(app)
          .get(url)
          .set(authOf(`vm_${'c'.repeat(64)}`))
      ).status,
    ).toBe(401);
    expect((await request(app).get(url).set(authOf(OLD_KEY))).status).toBe(401);
    const post = await request(app).post(url).set(authOf(KEY)).send({});
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe('GET');
  });
});

describe('the hook settings (LOR-945)', () => {
  const put = (user, body) =>
    request(app).put('/api/machines/hook-settings').set(asUser(user)).send(body);
  const mailboxes = (...names) => ({ gmail: { typedClosingServers: names } });

  it("are the person's, stored once and served to each of their machines, null while there are none", async () => {
    await Machine.create(machine('desk', KEY));
    await Machine.create(machine('laptop', OLD_KEY));
    const none = await request(app).get('/api/machines/remote/settings').set(authOf(KEY));
    expect(none.body.hookSettings).toBeNull();
    expect((await request(app).get('/api/machines/hook-settings').set(asUser(ADA))).body).toEqual({
      gmail: { typedClosingServers: [] },
      updatedAt: null,
    });

    const saved = await put(ADA, mailboxes('google-ada', 'google-work', 'google-ada'));
    expect(saved.status).toBe(200);
    expect(saved.body.gmail.typedClosingServers).toEqual(['google-ada', 'google-work']);
    expect(
      (await request(app).get('/api/machines/hook-settings').set(asUser(ADA))).body.gmail,
    ).toEqual(mailboxes('google-ada', 'google-work').gmail);
    for (const key of [KEY, OLD_KEY]) {
      const asked = await request(app).get('/api/machines/remote/settings').set(authOf(key));
      expect(asked.body.hookSettings).toEqual(mailboxes('google-ada', 'google-work'));
    }
    /** A second save replaces the list, in the same row; another person's stay apart. */
    expect((await put(ADA, mailboxes('google-ada'))).body.gmail.typedClosingServers).toEqual([
      'google-ada',
    ]);
    expect(await HookSettings.countDocuments({ user: ADA.id })).toBe(1);
    expect(
      (await request(app).get('/api/machines/hook-settings').set(asUser(SAM))).body.gmail
        .typedClosingServers,
    ).toEqual([]);
  });

  it('PUT refuses a bad name or too many, and stores nothing', async () => {
    await put(ADA, mailboxes('google-ada'));
    for (const body of [
      mailboxes('Google Ada'),
      mailboxes('-lead'),
      mailboxes('a'.repeat(64)),
      mailboxes(''),
      mailboxes(5),
      mailboxes(...Array.from({ length: 21 }, (_, i) => `google-${i}`)),
      { gmail: { typedClosingServers: 'google-ada' } },
      { gmail: {} },
      {},
    ]) {
      expect((await put(ADA, body)).status).toBe(400);
    }
    expect(
      (await put(ADA, mailboxes(...Array.from({ length: 20 }, (_, i) => `google-${i}`)))).status,
    ).toBe(200);
    expect((await put(ADA, mailboxes())).status).toBe(200);
    expect((await HookSettings.findOne({ user: ADA.id }).lean()).gmail.typedClosingServers).toEqual(
      [],
    );
    const stored = await put(ADA, mailboxes('google-ada'));
    expect(stored.status).toBe(200);
    expect((await put(ADA, mailboxes('google-ada', 'Nope'))).body.code).toBe(
      'INVALID_HOOK_SETTINGS',
    );
    expect((await HookSettings.findOne({ user: ADA.id }).lean()).gmail.typedClosingServers).toEqual(
      ['google-ada'],
    );
  });

  it("adopt stores a machine's settings only when the person has none", async () => {
    await Machine.create(machine('desk', KEY));
    await Machine.create(machine('laptop', OLD_KEY));
    const adopt = (key, hookSettings) =>
      request(app)
        .post('/api/machines/remote/settings/adopt')
        .set(authOf(key))
        .send({ hookSettings });

    const first = await adopt(KEY, mailboxes('google-ada'));
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ adopted: true });
    expect((await HookSettings.findOne({ user: ADA.id }).lean()).gmail.typedClosingServers).toEqual(
      ['google-ada'],
    );

    /** The second offer, from another machine of the same person, changes nothing. */
    const second = await adopt(OLD_KEY, mailboxes('google-bob'));
    expect(second.body).toEqual({ adopted: false });
    expect((await HookSettings.findOne({ user: ADA.id }).lean()).gmail.typedClosingServers).toEqual(
      ['google-ada'],
    );
    /** Settings saved in the page are not replaced by an offer either, even an empty list. */
    await put(ADA, mailboxes());
    expect((await adopt(KEY, mailboxes('google-ada'))).body).toEqual({ adopted: false });
    expect((await HookSettings.findOne({ user: ADA.id }).lean()).gmail.typedClosingServers).toEqual(
      [],
    );
  });

  it('adopt needs a live key, a valid body and a POST', async () => {
    await Machine.create(machine('desk', KEY));
    const url = '/api/machines/remote/settings/adopt';
    expect(
      (
        await request(app)
          .post(url)
          .send({ hookSettings: mailboxes('google-ada') })
      ).status,
    ).toBe(401);
    for (const hookSettings of [mailboxes('Bad Name'), { gmail: {} }, undefined, 'x']) {
      expect((await request(app).post(url).set(authOf(KEY)).send({ hookSettings })).status).toBe(
        400,
      );
    }
    expect((await request(app).get(url).set(authOf(KEY))).status).toBe(405);
    expect(await HookSettings.countDocuments({})).toBe(0);
  });
});
