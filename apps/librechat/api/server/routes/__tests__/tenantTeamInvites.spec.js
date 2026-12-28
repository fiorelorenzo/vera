/** TENANT-ONLY: invitations into a team over the routes and the mail's link: what they make, and what they never tell. */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    req.user = global.inviteUsers[req.headers['x-as']];
    return req.user ? next() : res.status(401).end();
  },
}));
jest.mock('~/server/services/tenantMail', () => ({
  ...jest.requireActual('~/server/services/tenantMail'),
  mailOn: () => true,
}));
jest.mock('~/server/services/tenantAccountMail', () => ({
  defaultAccountMail: () => ({ teamInvite: global.teamInviteMail }),
}));
jest.mock('~/server/services/tenantErasure', () => ({ isErasingAddress: async () => false }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));

const ACCESS = {
  owner: 'owner@example.com',
  agents: 'central',
  teams: {},
  member: { grants: [] },
  roles: [
    { name: 'askers', members: ['ada@example.com'], grants: ['teams.invite'] },
    { name: 'openers', members: ['bob@example.com'], grants: ['teams.invite.new'] },
  ],
};

let server;
let app;
let db;
let invites;
const users = {};
global.inviteUsers = users;
const mails = [];
global.teamInviteMail = jest.fn(async (mail) => {
  mails.push(mail);
});
/** The mail is not waited for: lets what was started run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));
const as = (who, method, url) => request(app)[method](`/teams${url}`).set('x-as', who);

async function account(name, role = 'USER') {
  const made = await mongoose.models.User.create({
    name,
    email: `${name}@example.com`,
    provider: 'local',
    role,
  });
  users[name] = { id: String(made._id), _id: made._id, email: made.email, role };
  return users[name];
}

/** A team made by hand: nobody of the installation can make a second one. */
async function teamOf(owner) {
  return String((await db.createTeam(`${owner}'s`, users[owner].id))._id);
}

/* Loaded before any hook: compiling the built packages for the first time, on a busy machine, takes longer than a hook's time. */
require('@librechat/data-schemas').createModels(mongoose);
db = require('~/models');
app = express();
app.use('/teams', require('../tenantTeams'));
invites = require('~/server/services/tenantInvites').defaultInvites();

beforeAll(async () => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  process.env.ALLOW_EMAIL_LOGIN = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await account('ada');
  await account('bob');
  await account('cyn', 'PERSON');
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => mails.splice(0));

it('tells an inviter of people with accounts nothing of whether an address has one', async () => {
  const team = await teamOf('ada');
  const seen = [];
  for (const email of ['cyn@example.com', 'nobody@example.com']) {
    const sent = await as('ada', 'post', `/${team}/invitations`).send({ email });
    const again = await as('ada', 'post', `/${team}/invitations`).send({ email });
    const listed = (await as('ada', 'get', `/${team}`)).body.invitations;
    const row = listed.find((each) => each.email === email);
    const cancelled = await as('ada', 'delete', `/${team}/invitations/${row.id}`);
    const shape = (body) => Object.keys(body.invitation).sort();
    seen.push({
      statuses: [sent.status, again.status, cancelled.status],
      shapes: [shape(sent.body), shape(again.body), Object.keys(row).sort()],
      roles: row.roles,
      /* The same days to run, whoever the address is. */
      days: Math.round((new Date(row.endsAt) - new Date(row.sentAt)) / 86_400_000),
    });
  }
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0].statuses).toEqual([201, 201, 204]);
  await settled();
  expect(mails.map((mail) => mail.email)).toEqual(['cyn@example.com', 'cyn@example.com']);
});

it('counts every address alike towards the limit, and says when to come back', async () => {
  const team = await teamOf('ada');
  let answer;
  for (let at = 0; at < 12 && answer?.status !== 429; at += 1) {
    answer = await as('ada', 'post', `/${team}/invitations`).send({ email: `x${at}@example.com` });
  }
  expect(answer.status).toBe(429);
  expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
});

it('makes a person account from the link of a new address, once, and never asks an account for a password', async () => {
  const team = await teamOf('bob');
  await as('bob', 'post', `/${team}/invitations`).send({ email: 'new@example.com' }).expect(201);
  await as('bob', 'post', `/${team}/invitations`).send({ email: 'cyn@example.com' }).expect(201);
  await settled();
  const [fresh, known] = mails;

  const signIn = await invites.redeem({ token: known.token, password: 'a long password' });
  expect(signIn).toMatchObject({ status: 409, code: 'sign_in_to_accept' });
  expect(await invites.inspect(fresh.token)).toMatchObject({
    kind: 'team',
    hasAccount: false,
    people: 1,
    roles: [{ key: 'member', name: null }],
  });
  const made = await invites.redeem({
    token: fresh.token,
    password: 'a long password',
    name: 'New',
  });
  expect(made).toMatchObject({ ok: true, kind: 'team', email: 'new@example.com' });
  expect((await invites.redeem({ token: fresh.token, password: 'a long password' })).ok).toBe(
    false,
  );
  const created = await mongoose.models.User.findOne({ email: 'new@example.com' }).lean();
  expect(created.role).toBe('PERSON');
  expect((await db.listTeamMembers(team)).map((member) => String(member.userId))).toContain(
    String(created._id),
  );

  const waiting = (await as('cyn', 'get', '/invitations')).body.invitations;
  const mine = waiting.find((each) => each.team.id === team);
  expect(mine).toMatchObject({ people: 2, roles: [{ key: 'member', name: null }] });
  expect((await as('ada', 'post', `/invitations/${mine.id}/accept`)).status).toBe(410);
  expect((await as('cyn', 'post', `/invitations/${mine.id}/accept`)).body.team.id).toBe(team);
  expect((await as('cyn', 'get', `/${team}`)).status).toBe(200);
});

it('keeps a role a pending invitation carries, and refuses one the team has not', async () => {
  const team = await teamOf('bob');
  const role = (await as('bob', 'post', `/${team}/roles`).send({ name: 'Hosts', can: [] })).body
    .role.key;
  const invite = (roles) =>
    as('bob', 'post', `/${team}/invitations`).send({ email: 'host@example.com', roles });
  expect((await invite(['nothing'])).body.code).toBe('unknown_role');
  await invite([role]).expect(201);
  expect((await as('bob', 'delete', `/${team}/roles/${role}`)).body.code).toBe('role_held');
  await settled();
});

it('leaves a guest’s account a person’s, with no end and no machine of the time before', async () => {
  const guest = await mongoose.models.User.create({
    name: 'gwen',
    email: 'gwen@example.com',
    provider: 'local',
    role: 'GUEST',
    guestExpiresAt: new Date(Date.now() + 86_400_000),
  });
  await mongoose.models.Machine.create({
    user: String(guest._id),
    id: 'laptop',
    name: 'laptop',
    receives: { memory: true, skills: true, rules: true },
    keyHash: 'h',
    keyPrefix: 'vm_',
  });
  await require('~/server/services/tenantTeamInvites').takeGuest(String(guest._id), 'a long one');
  const account = await mongoose.models.User.findById(guest._id).lean();
  expect(account).toMatchObject({ role: 'PERSON' });
  expect(account.guestExpiresAt ?? null).toBeNull();
  const machine = await mongoose.models.Machine.findOne({ user: String(guest._id) }).lean();
  expect(machine.revokedAt).toBeInstanceOf(Date);
});

it('stops a pending invitation when its inviter may no longer invite', async () => {
  const team = await teamOf('bob');
  await as('bob', 'post', `/${team}/invitations`).send({ email: 'late@example.com' }).expect(201);
  await settled();
  process.env.TENANT_ACCESS = JSON.stringify({ ...ACCESS, roles: [ACCESS.roles[0]] });
  const used = await invites.redeem({ token: mails[0].token, password: 'a long password' });
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  expect(used).toMatchObject({ ok: false, code: 'ended' });
  expect(await mongoose.models.User.countDocuments({ email: 'late@example.com' })).toBe(0);
});
