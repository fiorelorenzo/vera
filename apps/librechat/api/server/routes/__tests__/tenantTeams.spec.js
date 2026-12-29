/** TENANT-ONLY: two teams and the people of each, over the routes: what one team's people may see and change of the other. */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const user = global.teamsUsers[req.headers['x-as']];
    if (user === undefined) {
      return res.status(401).end();
    }
    req.user = user;
    return next();
  },
}));

const ACCESS = {
  owner: 'owner@example.com',
  agents: 'central',
  teams: { name: 'Home' },
  member: { grants: [] },
  roles: [
    { name: 'makers', members: ['ada@example.com', 'bob@example.com'], grants: ['teams.create'] },
  ],
};

/* Loaded before any hook: compiling the built packages for the first time, on a busy machine, takes longer than a hook's time. */
require('@librechat/data-schemas').createModels(mongoose);
const db = require('~/models');
const app = express();
app.use('/teams', require('../tenantTeams'));

let server;
const users = {};
global.teamsUsers = users;

const as = (who, method, url) => request(app)[method](`/teams${url}`).set('x-as', who);

beforeAll(async () => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  process.env.TENANT_TEAMS_SECOND_FOR_TESTS = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  for (const name of ['ada', 'bob', 'cyn', 'dan', 'eve']) {
    const account = await mongoose.models.User.create({
      name,
      email: `${name}@example.com`,
      provider: 'local',
      role: name === 'eve' ? 'PERSON' : 'USER',
    });
    users[name] = { id: String(account._id), _id: account._id, email: account.email };
    users[name].role = account.role;
  }
  await db.ensureHomeTeam();
  /* a database of its own to start, which on a busy machine takes longer than a test's time */
}, 60_000);

afterAll(async () => {
  delete process.env.TENANT_TEAMS_SECOND_FOR_TESTS;
  await mongoose.disconnect();
  await server.stop();
});

/** Puts `who` in the team as the invitations will. */
const join = (teamId, who, roles) =>
  mongoose.models.VeraMembership.create({ teamId, userId: users[who].id, roles });

describe('two teams', () => {
  let red;
  let blue;

  beforeAll(async () => {
    red = (await as('ada', 'post', '').send({ name: 'Red' })).body.team.id;
    blue = (await as('bob', 'post', '').send({ name: 'Blue' })).body.team.id;
    await join(red, 'cyn', ['member']);
    await join(red, 'dan', ['administrator']);
  });

  it('answers somebody outside a team as if there were none, whatever they ask', async () => {
    const calls = [
      ['get', `/${red}`],
      ['patch', `/${red}`, { name: 'Mine' }],
      ['post', `/${red}/close`, { name: 'Red' }],
      ['post', `/${red}/roles`, { name: 'x', can: [] }],
      ['patch', `/${red}/roles/member`, { can: [] }],
      ['delete', `/${red}/roles/member`],
      ['put', `/${red}/members/${users.cyn.id}`, { roles: ['owner'] }],
      ['delete', `/${red}/members/${users.cyn.id}`],
      ['delete', `/${red}/members/${users.bob.id}`],
    ];
    for (const [method, url, body] of calls) {
      const answer = await as('bob', method, url).send(body);
      expect([method, url, answer.status, answer.body.code]).toEqual([
        method,
        url,
        404,
        'not_found',
      ]);
    }
    const mine = (await as('bob', 'get', '')).body.teams.map((team) => team.name);
    expect(mine).toEqual(['Home', 'Blue']);
    expect((await as('ada', 'get', `/${red}`)).body.team.name).toBe('Red');
    expect((await as('ada', 'get', `/${blue}`)).status).toBe(404);
  });

  it('keeps a person account out of the installation’s team and lets it use the one it is in', async () => {
    const home = (await as('ada', 'get', '')).body.teams[0].id;
    expect((await as('eve', 'get', '')).body).toEqual({ teams: [], mayMake: false });
    expect((await as('eve', 'get', `/${home}`)).status).toBe(404);
    expect((await as('ada', 'patch', `/${home}`).send({ name: 'x' })).body.code).toBe('home_team');
    await join(blue, 'eve', ['member']);
    expect((await as('eve', 'get', `/${blue}`)).body.team.can).toEqual([
      'content.add',
      'content.take',
    ]);
  });

  it('leaves an ended account out of the installation’s people and marks it shut in a made team', async () => {
    const home = (await as('ada', 'get', '')).body.teams[0].id;
    const before = (await as('ada', 'get', `/${home}`)).body;
    const User = mongoose.models.User;
    await User.updateOne({ _id: users.cyn._id }, { $set: { accessEndedAt: new Date() } });
    try {
      const after = (await as('ada', 'get', `/${home}`)).body;
      expect(after.team.people).toBe(before.team.people - 1);
      expect(after.people.map((person) => person.userId)).not.toContain(users.cyn.id);
      const made = (await as('ada', 'get', `/${red}`)).body.people;
      const of = (who) => made.find((person) => person.userId === users[who].id);
      expect(of('cyn').shut).toBe(true);
      expect(of('dan').shut).toBeUndefined();

      /* Somebody who may neither add nor manage is told only that nothing can be counted. */
      const bare = await as('ada', 'post', `/${red}/roles`).send({ name: 'Readers', can: [] });
      await as('ada', 'put', `/${red}/members/${users.dan.id}`).send({
        roles: [bare.body.role.key],
      });
      const read = (await as('dan', 'get', `/${red}`)).body;
      expect(read.uncounted).toBe(true);
      expect(read.people.some((person) => 'shut' in person)).toBe(false);
      await as('ada', 'put', `/${red}/members/${users.dan.id}`).send({ roles: ['administrator'] });
      await as('ada', 'delete', `/${red}/roles/${bare.body.role.key}`);
    } finally {
      await User.updateOne({ _id: users.cyn._id }, { $unset: { accessEndedAt: 1 } });
    }
  });

  it('lists what a team was given to its members alone, with who may take it out', async () => {
    const { ChatProject, AclEntry, User } = mongoose.models;
    const project = await ChatProject.create({ name: 'Site', user: users.cyn.id });
    const gone = await ChatProject.create({ name: 'Closed for now', user: users.eve.id });
    for (const record of [project, gone]) {
      /* As the one writer leaves it: the model refuses a team's grant written any other way. */
      await AclEntry.collection.insertOne({
        principalType: 'team',
        principalModel: 'VeraTeam',
        principalId: new mongoose.Types.ObjectId(red),
        resourceType: 'project',
        resourceId: record._id,
        permBits: 1,
      });
    }
    await User.updateOne({ _id: users.eve._id }, { $set: { accessEndedAt: new Date() } });
    const listed = async (who) => (await as(who, 'get', `/${red}/things`)).body.things;
    try {
      const row = {
        kind: 'project',
        id: String(project._id),
        name: 'Site',
        path: `/projects/${project._id}`,
        from: 'cyn',
      };
      /* Ada holds `content.take` as the team's owner; Cyn has it as a member, and the project is hers besides. */
      expect(await listed('ada')).toEqual([{ ...row, mine: false, mayTake: true }]);
      expect(await listed('cyn')).toEqual([{ ...row, mine: true, mayTake: true }]);
      expect((await as('bob', 'get', `/${red}/things`)).status).toBe(404);

      /* A person account in the team is told the name, with nothing to open and nothing to take out. */
      await join(red, 'eve', ['member']);
      await User.updateOne({ _id: users.eve._id }, { $unset: { accessEndedAt: 1 } });
      const { path: _path, ...unopened } = row;
      expect((await listed('eve')).filter((thing) => thing.id === row.id)).toEqual([
        { ...unopened, mine: false, mayTake: false },
      ]);
      await mongoose.models.VeraMembership.deleteOne({ teamId: red, userId: users.eve.id });
    } finally {
      await User.updateOne({ _id: users.eve._id }, { $unset: { accessEndedAt: 1 } });
      await AclEntry.deleteMany({ principalId: red });
    }
  });

  it('says who a project the team owns goes back to: its maker while they may have it, else who asks', async () => {
    const { ChatProject, AclEntry, User } = mongoose.models;
    const project = await ChatProject.create({
      name: 'Owned',
      user: users.cyn.id,
      teamId: new mongoose.Types.ObjectId(red),
    });
    await AclEntry.collection.insertOne({
      principalType: 'team',
      principalModel: 'VeraTeam',
      principalId: new mongoose.Types.ObjectId(red),
      resourceType: 'project',
      resourceId: project._id,
      permBits: 1,
    });
    const listed = async () =>
      (await as('ada', 'get', `/${red}/things`)).body.things.find(
        (thing) => thing.id === String(project._id),
      );
    try {
      expect(await listed()).toMatchObject({ owned: true, from: 'cyn', returnsTo: 'cyn' });
      await User.updateOne({ _id: users.cyn._id }, { $set: { accessEndedAt: new Date() } });
      expect(await listed()).toMatchObject({ owned: true, from: 'cyn', returnsTo: 'ada' });
    } finally {
      await User.updateOne({ _id: users.cyn._id }, { $unset: { accessEndedAt: 1 } });
      await AclEntry.deleteMany({ principalId: red });
      await ChatProject.deleteOne({ _id: project._id });
    }
  });

  it('lets nobody give, change or take away a permission they lack', async () => {
    expect((await as('cyn', 'patch', `/${red}`).send({ name: 'x' })).status).toBe(403);
    const up = await as('dan', 'put', `/${red}/members/${users.cyn.id}`).send({ roles: ['owner'] });
    expect(up.body.code).toBe('beyond_own');
    const role = await as('dan', 'post', `/${red}/roles`).send({ name: 'closer', can: ['close'] });
    expect(role.body.code).toBe('beyond_own');
    expect((await as('dan', 'delete', `/${red}/members/${users.ada.id}`)).body.code).toBe(
      'beyond_own',
    );
    expect((await as('dan', 'post', `/${red}/close`).send({ name: 'Red' })).status).toBe(403);
  });

  it('adds up the roles of a person, the team’s own included', async () => {
    const made = await as('ada', 'post', `/${red}/roles`).send({ name: 'Hosts', can: ['members'] });
    expect(made.status).toBe(201);
    const roles = ['member', made.body.role.key];
    await as('ada', 'put', `/${red}/members/${users.cyn.id}`).send({ roles });
    expect((await as('cyn', 'get', `/${red}`)).body.team.can).toEqual([
      'content.add',
      'content.take',
      'members',
    ]);
    const held = await as('ada', 'delete', `/${red}/roles/${made.body.role.key}`);
    expect(held.body.code).toBe('role_held');
  });

  it('gives a team twenty roles of its own beside the built-in ones, and no more', async () => {
    const add = (name) => as('bob', 'post', `/${blue}/roles`).send({ name, can: [] });
    for (let i = 0; i < 20; i += 1) {
      expect((await add(`Role ${i}`)).status).toBe(201);
    }
    expect((await add('One more')).body.code).toBe('too_many');
  });

  it('never leaves a team without an owner, two leaving at once included', async () => {
    expect((await as('ada', 'delete', `/${red}/members/${users.ada.id}`)).body.code).toBe(
      'last_owner',
    );
    await as('ada', 'put', `/${red}/members/${users.dan.id}`).send({ roles: ['owner'] });
    await Promise.all([
      as('ada', 'delete', `/${red}/members/${users.ada.id}`),
      as('dan', 'delete', `/${red}/members/${users.dan.id}`),
    ]);
    const left = await db.listTeamMembers(red);
    expect(left.some((member) => member.roles.includes('owner'))).toBe(true);
  });

  it('refuses the next call of somebody who has left, and everybody’s once it is closed', async () => {
    await as('cyn', 'delete', `/${red}/members/${users.cyn.id}`).expect(204);
    expect((await as('cyn', 'get', `/${red}`)).status).toBe(404);
    expect((await as('bob', 'post', `/${blue}/close`).send({ name: 'blue' })).body.code).toBe(
      'name_mismatch',
    );
    const closed = await as('bob', 'post', `/${blue}/close`).send({ name: 'Blue' }).expect(200);
    expect(closed.body).toEqual({ moved: [] });
    expect((await as('bob', 'get', `/${blue}`)).status).toBe(404);
    expect((await as('eve', 'get', '')).body.teams).toEqual([]);
  });

  it('refuses a second team where no test allows one, and has none where the file has no teams', async () => {
    delete process.env.TENANT_TEAMS_SECOND_FOR_TESTS;
    expect((await as('ada', 'post', '').send({ name: 'Two' })).body.code).toBe('one_team_only');
    expect((await as('cyn', 'post', '').send({ name: 'Two' })).status).toBe(409);
    process.env.TENANT_ACCESS = JSON.stringify({ ...ACCESS, teams: undefined });
    expect((await as('ada', 'get', '')).status).toBe(404);
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    process.env.TENANT_TEAMS_SECOND_FOR_TESTS = 'true';
  });
});
