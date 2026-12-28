/**
 * TENANT-ONLY: the team routes and the mail's link on the table the client's double of them runs too
 * (`client/test/teamsContract.js`), over an in-memory database, so the screens' double and the head cannot drift.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  PEOPLE,
  LISTED,
  TEAM_NAME,
  SCENARIOS,
  runScenario,
} = require('../../../../client/test/teamsContract');

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  /* The head's own limit, started anew for each scenario: the table's scenarios share the inviters. */
  return {
    ...actual,
    createInviteLimit: () => {
      let limit = actual.createInviteLimit();
      global.restartInviteLimit = () => {
        limit = actual.createInviteLimit();
      };
      return (key) => limit(key);
    },
  };
});
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    req.user = global.contractUsers[req.headers['x-as']];
    return req.user ? next() : res.status(401).end();
  },
}));
jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  req.user = global.contractUsers[req.headers['x-as']];
  return next();
});
jest.mock('~/server/services/tenantMail', () => ({
  ...jest.requireActual('~/server/services/tenantMail'),
  mailOn: () => true,
}));
jest.mock('~/server/services/tenantAccountMail', () => ({
  defaultAccountMail: () => ({ teamInvite: async (mail) => global.contractMails.push(mail) }),
}));
jest.mock('~/server/services/tenantErasure', () => ({ isErasingAddress: async () => false }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));

const names = Object.keys(PEOPLE);
const emails = (keep) => names.filter(keep).map((name) => `${name}@example.com`);
const ACCESS = {
  owner: 'owner@example.com',
  agents: 'central',
  teams: { name: 'Home' },
  member: { grants: [] },
  roles: [
    { name: 'makers', members: emails((name) => PEOPLE[name].mayMake), grants: ['teams.create'] },
    {
      name: 'openers',
      members: emails((name) => PEOPLE[name].mayInvite === 'anybody'),
      grants: ['teams.invite.new'],
    },
    {
      name: 'askers',
      members: emails((name) => PEOPLE[name].mayInvite === 'accounts'),
      grants: ['teams.invite'],
    },
    { name: 'listed', members: [LISTED], grants: [] },
  ],
};

const users = {};
global.contractUsers = users;
global.contractMails = [];

/* Loaded before any hook: compiling the built packages for the first time, on a busy machine, takes longer than a hook's time. */
require('@librechat/data-schemas').createModels(mongoose);
const db = require('~/models');
const app = express();
app.use('/api/tenant/teams', require('../tenantTeams'));
app.use(
  '/api/tenant/invites',
  require('../tenantInvites').createRouter({
    signIn: async () => {},
    limiter: (_req, _res, next) => next(),
  }),
);

let server;

const adapter = {
  async world(owner) {
    global.restartInviteLimit();
    const team = String((await db.createTeam(TEAM_NAME, users[owner].id))._id);
    for (const [name, role] of [
      ['dan', 'administrator'],
      ['cyn', 'member'],
    ]) {
      await mongoose.models.VeraMembership.create({
        teamId: team,
        userId: users[name].id,
        roles: [role],
      });
    }
    return {
      team,
      home: String((await db.findHomeTeam())._id),
      ...Object.fromEntries(names.map((name) => [`user.${name}`, users[name].id])),
    };
  },
  async call(who, method, path, body) {
    let call = request(app)[method.toLowerCase()](path);
    if (who) {
      call = call.set('x-as', who);
    }
    const answer = await (body === undefined ? call : call.send(body));
    return { status: answer.status, body: answer.body, headers: answer.headers };
  },
  async token(email) {
    /* The mail is not waited for by the route: lets what was started run. */
    await new Promise((resolve) => setTimeout(resolve, 200));
    return global.contractMails.filter((mail) => mail.email === email).at(-1)?.token;
  },
};

beforeAll(async () => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  process.env.TENANT_TEAMS_SECOND_FOR_TESTS = 'true';
  process.env.ALLOW_EMAIL_LOGIN = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  for (const name of names) {
    const role = PEOPLE[name].person ? 'PERSON' : 'USER';
    const account = await mongoose.models.User.create({
      name,
      email: `${name}@example.com`,
      provider: 'local',
      role,
    });
    users[name] = { id: String(account._id), _id: account._id, email: account.email, name, role };
  }
  await db.ensureHomeTeam();
  /* a database of its own to start, which on a busy machine takes longer than a test's time */
}, 60_000);

afterAll(async () => {
  delete process.env.TENANT_TEAMS_SECOND_FOR_TESTS;
  await mongoose.disconnect();
  await server.stop();
});

it.each(SCENARIOS)(
  '$name',
  async (scenario) => {
    await runScenario(adapter, scenario, expect);
  },
  60_000,
);
