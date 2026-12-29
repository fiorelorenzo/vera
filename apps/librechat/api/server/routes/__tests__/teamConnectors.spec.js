/**
 * TENANT-ONLY: a connector an administrator gives a team, over the routes, and what each request of its members then reaches.
 * The sign-in, the config middleware and the reach rule are the real ones: a scheduled run, an event's turn and a queued message
 * are the head asking itself with the trigger's bearer, a resumed turn is the person's own request.
 */
const express = require('express');
const request = require('supertest');
const passport = require('passport');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: jest.requireActual('~/server/middleware/requireJwtAuth'),
}));

const mockServers = {};
jest.mock('~/server/services/Config', () => ({
  getAppConfig: async () => ({ mcpConfig: mockServers }),
}));

const ACCESS = {
  owner: 'root@example.com',
  agents: 'central',
  teams: { name: 'Home', notGivable: { mine: 'owned', mail: 'account', skills: 'service' } },
  serverOwners: { mine: 'ada@example.com' },
  serviceServers: { skills: { section: 'skills' } },
  member: { grants: [], connectors: ['wiki'] },
  roles: [],
};

/* Loaded before any hook: compiling the built packages for the first time, on a busy machine, takes longer than a hook's time. */
require('@librechat/data-schemas').createModels(mongoose);
const db = require('~/models');
const { generateAgentTriggerToken } = require('@librechat/api');
const { canReachConnector } = require('~/server/services/tenantAccess');
const { signIdentity } = require('~/server/services/tenantIdentity');
const { IDENTITY_ENV, verifiedClaims } = require('../../../test/identity');
const jwtLogin = require('~/strategies/jwtStrategy');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
const configMiddleware = require('~/server/middleware/config/app');

/** The connectors the identity signed for `aud` names; nothing where none is signed (a person account is signed for few). */
const named = (user, aud) => {
  const value = signIdentity(user, { aud });
  return value ? verifiedClaims(value).connectors : undefined;
};

/** What the turn of a request reaches, and what its identity tells the Settings service and any other. */
const reached = (req, res) =>
  res.json({
    reaches: ['crm', 'tracker', 'wiki', 'mine'].filter((name) => canReachConnector(req.user, name)),
    settings: named(req.user, 'settings'),
    watch: named(req.user, 'watch'),
  });

const RUNS = {
  chat: { path: '/api/agents/chat/agents', token: 'session' },
  'a scheduled run or an event': { path: '/api/agents/chat/agents', token: 'trigger' },
  'a queued message delivered': { path: '/api/agents/chat/steer/deliver', token: 'trigger' },
  'a turn resumed after an approval': { path: '/api/agents/chat/resume', token: 'session' },
};

let server;
let app;
const users = {};
const originalEnv = { ...process.env };

const bearer = (who) => `Bearer ${jwt.sign({ id: users[who] }, process.env.JWT_SECRET)}`;

function turn(who, run = 'chat') {
  const { path, token } = RUNS[run];
  const call = request(app).post(path);
  return token === 'session'
    ? call.set('authorization', bearer(who))
    : call
        .set('authorization', `Bearer ${generateAgentTriggerToken(users[who])}`)
        .set('x-lc-agent-trigger', '1');
}

const reachedBy = async (who, run) => (await turn(who, run)).body.reaches;

const teams = (who, method, url) =>
  request(app)[method](`/teams${url}`).set('authorization', bearer(who));

const give = (team, name, who = 'root') => teams(who, 'put', `/${team}/connectors/${name}`);
const take = (team, name, who = 'root') => teams(who, 'delete', `/${team}/connectors/${name}`);

const join = (teamId, who) =>
  mongoose.models.VeraMembership.create({ teamId, userId: users[who], roles: ['member'] });
const leave = (teamId, who) =>
  mongoose.models.VeraMembership.deleteOne({ teamId, userId: users[who] });

const audited = async (action) =>
  (await mongoose.models.AuditLog.find({ action }).lean()).map((entry) => entry.metadata.ref);

let red;
let blue;

beforeAll(async () => {
  Object.assign(process.env, IDENTITY_ENV, {
    JWT_SECRET: 'a-secret-of-this-spec',
    TENANT_ACCESS: JSON.stringify(ACCESS),
    TENANT_TEAMS_SECOND_FOR_TESTS: 'true',
  });
  for (const name of ['crm', 'tracker', 'wiki', 'mine', 'mail', 'skills']) {
    mockServers[name] = {};
  }
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await mongoose.models.VeraTeamGive.init();
  for (const name of ['root', 'ada', 'bob', 'cyn', 'dan', 'eve']) {
    const account = await mongoose.models.User.create({
      name,
      email: `${name}@example.com`,
      provider: 'local',
      role: name === 'eve' ? 'PERSON' : 'USER',
    });
    users[name] = String(account._id);
  }
  passport.use('jwt', jwtLogin());
  app = express();
  app.use(express.json());
  for (const { path } of Object.values(RUNS)) {
    app.post(path, requireJwtAuth, configMiddleware, reached);
  }
  app.use('/teams', require('../tenantTeams'));
  await db.ensureHomeTeam();
  red = String((await db.createTeam('Red', users.ada))._id);
  blue = String((await db.createTeam('Blue', users.bob))._id);
  await join(red, 'eve');
  await join(red, 'cyn');
  await join(red, 'dan');
  await join(blue, 'dan');
}, 60_000);

afterAll(async () => {
  process.env = originalEnv;
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  await mongoose.models.VeraTeamGive.deleteMany({});
  await mongoose.models.AuditLog.collection.deleteMany({});
});

describe('giving a team a connector', () => {
  it('is for an administrator of the installation alone, the team’s owner included, and both ways are audited', async () => {
    expect((await give(red, 'crm', 'ada')).status).toBe(403);
    expect(await reachedBy('cyn')).toEqual(['wiki']);

    expect((await give(red, 'crm')).status).toBe(200);
    expect((await give(red, 'crm')).status).toBe(200);
    expect((await teams('root', 'get', `/${red}/connectors`)).body.connectors).toEqual([
      { name: 'crm', givenBy: users.root, givenAt: expect.any(String) },
    ]);

    expect((await take(red, 'crm', 'ada')).status).toBe(403);
    expect((await teams('ada', 'get', `/${red}/connectors`)).status).toBe(403);
    expect((await take(red, 'crm')).status).toBe(200);
    expect((await take(red, 'crm')).status).toBe(404);
    expect(await reachedBy('cyn')).toEqual(['wiki']);
    expect(await audited('team.given')).toEqual(['crm']);
    expect(await audited('team.taken')).toEqual(['crm']);
  });

  it('gives a person account in the team nothing, and lets it give nothing', async () => {
    await give(red, 'crm');
    expect(await reachedBy('eve')).toEqual([]);
    expect((await give(red, 'tracker', 'eve')).status).toBe(403);
    expect((await teams('eve', 'get', `/${red}/connectors`)).status).toBe(403);
  });

  it.each([
    ['mine', 409, 'owned'],
    ['mail', 409, 'account'],
    ['skills', 409, 'service'],
    ['nowhere', 404, 'unknown_connector'],
  ])('refuses %s, and says why', async (name, status, code) => {
    const answer = await give(red, name);
    expect([answer.status, answer.body.code]).toEqual([status, code]);
    expect(answer.body.message).toEqual(expect.any(String));
    expect(await db.listTeamGives([red])).toEqual([]);
  });

  it('refuses a give once an identity could not name everything given, and keeps the rest', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `service-${i}-${'x'.repeat(48)}`);
    for (const name of names) {
      mockServers[name] = {};
    }
    const answers = [];
    for (const name of names) {
      answers.push((await give(red, name)).status);
    }
    const given = (await db.listTeamGives([red])).map(({ ref }) => ref);
    expect(answers.filter((status) => status === 200)).toHaveLength(given.length);
    expect(answers.at(-1)).toBe(409);
    expect(Buffer.byteLength(JSON.stringify(given))).toBeLessThanOrEqual(1024);
    /* A connector already counted takes no more room. */
    expect((await give(blue, given[0])).status).toBe(200);
    const claims = (await turn('dan')).body.settings;
    expect(claims.sort()).toEqual([...given].sort());
    for (const name of names) {
      delete mockServers[name];
    }
  });

  it('is gone with the team that closes', async () => {
    const green = String((await db.createTeam('Green', users.ada))._id);
    await join(green, 'bob');
    await give(green, 'crm');
    expect(await reachedBy('bob')).toEqual(['crm', 'wiki']);
    await db.closeTeam(green);
    expect(await db.listTeamGives([green])).toEqual([]);
    expect(await reachedBy('bob')).toEqual(['wiki']);
  });
});

describe('what a request reaches', () => {
  beforeEach(async () => {
    await give(red, 'crm');
    await give(blue, 'tracker');
  });

  it('is what the person’s own teams give them: two teams, one person in both, nobody else', async () => {
    expect(await reachedBy('cyn')).toEqual(['crm', 'wiki']);
    expect(await reachedBy('bob')).toEqual(['tracker', 'wiki']);
    expect(await reachedBy('dan')).toEqual(['crm', 'tracker', 'wiki']);
    expect(await reachedBy('root')).not.toContain('mine');
    const { body } = await turn('cyn');
    expect(body.settings).toEqual(['crm']);
    expect(body.watch).toBeUndefined();
  });

  it.each(Object.keys(RUNS))('is read again for %s: who left has lost it', async (run) => {
    expect(await reachedBy('cyn', run)).toEqual(['crm', 'wiki']);
    await leave(red, 'cyn');
    try {
      const { body } = await turn('cyn', run);
      expect(body).toEqual({ reaches: ['wiki'] });
    } finally {
      await join(red, 'cyn');
    }
  });

  it('is what it was without teams where the installation has none, and the routes are not there', async () => {
    const { teams: _teams, ...without } = ACCESS;
    process.env.TENANT_ACCESS = JSON.stringify(without);
    try {
      expect((await turn('cyn')).body).toEqual({ reaches: ['wiki'] });
      expect((await give(red, 'crm')).status).toBe(404);
    } finally {
      process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    }
  });
});
