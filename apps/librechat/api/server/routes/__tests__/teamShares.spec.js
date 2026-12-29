/**
 * TENANT-ONLY. Giving a project or a shared chat to a team and taking it back, over the permissions routes and against a real database
 * (docs/develop/identity.md, "Teams as a principal"): who may, what is refused with nothing written, and what is recorded.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createTeamHoldings } = require('@librechat/api');
const { runAsSystem, tenantStorage, createModels } = require('@librechat/data-schemas');
const { AccessRoleIds, ResourceType, PrincipalType } = require('librechat-data-provider');

/* A database of its own on a loaded machine outlasts the default. */
jest.setTimeout(120_000);

const mockUsers = new Map();

jest.mock('~/server/middleware/requireJwtAuth', () => (req, res, next) => {
  const user = mockUsers.get(req.headers['x-user']);
  if (!user) {
    return res.status(401).end();
  }
  req.user = user;
  require('@librechat/data-schemas').tenantStorage.run(
    { tenantId: user.tenantId, userId: user.id },
    next,
  );
});
/* The gates against abuse, which judge the address and the browser a test request has neither of. */
const mockNotify = jest.fn(async () => null);
/* What the team routes reach beyond the database: no mail, and nobody being erased unless a test says who. */
const mockGoing = new Set();
jest.mock('~/server/services/tenantMail', () => ({
  ...jest.requireActual('~/server/services/tenantMail'),
  mailOn: () => false,
}));
jest.mock('~/server/services/tenantAccountMail', () => ({
  defaultAccountMail: () => ({ teamHandedOn: async () => {} }),
}));
jest.mock('~/server/services/tenantErasure', () => ({
  isErasingAddress: async (email) => mockGoing.has(email),
  erasingAddresses: async () => mockGoing,
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  shareNotify: (...args) => mockNotify(...args),
}));
jest.mock('~/server/middleware/checkBan', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/uaParser', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/services/Config', () => ({
  invalidateCodeEnvironmentConfigCache: jest.fn(async () => {}),
}));

const TENANT = {
  owner: 'root@example.com',
  teams: { name: 'Acme' },
  /* Dan is listed, so that a chat or a project may be shared with him by name. */
  member: { grants: ['sharing'], members: ['dan@example.com'] },
  roles: [
    { name: 'quiet', admin: false, members: ['quin@example.com', 'hush@example.com'], grants: [] },
  ],
};

let mongoServer;
let models;
let methods;
let app;
let saved;
let people;
let teams;
let things;

const tenant = (tenantId, run, userId) => tenantStorage.run({ tenantId, userId }, run);
const as = (user, run) => tenant(user.tenantId, run, user.id);

async function account(name, role = 'USER') {
  const _id = new mongoose.Types.ObjectId();
  const record = { _id, name, email: `${name.toLowerCase()}@example.com`, role, tenantId: 'alpha' };
  await models.User.collection.insertOne(record);
  const user = { ...record, id: _id.toString() };
  mockUsers.set(user.id, user);
  return user;
}

const join = (teamId, user, roles = ['member']) =>
  models.VeraMembership.collection.insertOne({
    teamId,
    userId: user._id,
    roles,
    joinedAt: new Date(),
    tenantId: 'alpha',
  });

async function makeTeam(name, extra = {}, tenantId = 'alpha') {
  const _id = new mongoose.Types.ObjectId();
  await models.VeraTeam.collection.insertOne({ _id, kind: 'made', name, tenantId, ...extra });
  return _id;
}

async function sharedChat(owner) {
  return as(owner, async () => {
    const conversationId = `notes-${owner.id}`;
    await models.Conversation.create({
      conversationId,
      user: owner.id,
      title: 'Notes',
      endpoint: 'openAI',
    });
    await models.Message.create({
      conversationId,
      user: owner.id,
      messageId: `${conversationId}-1`,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: 'what the notes hold',
      isCreatedByUser: true,
    });
    const link = await methods.createSharedLink(
      owner.id,
      conversationId,
      undefined,
      undefined,
      false,
      undefined,
      new Date(Date.now() + 60_000),
    );
    const role = await methods.findRoleByIdentifier(AccessRoleIds.SHARED_LINK_OWNER);
    await methods.grantPermission(
      PrincipalType.USER,
      owner.id,
      ResourceType.SHARED_LINK,
      link._id,
      role.permBits,
      undefined,
      undefined,
      role._id,
    );
    return link;
  });
}

const EDIT = AccessRoleIds.PROJECT_EDITOR;
const VIEW = AccessRoleIds.PROJECT_VIEWER;
const toTeam = (teamId, accessRoleId) => ({
  type: PrincipalType.TEAM,
  id: String(teamId),
  accessRoleId,
});

const put = (user, type, id, body) =>
  request(app).put(`/api/permissions/${type}/${id}`).set('x-user', user.id).send(body);
const give = (user, teamId, level = EDIT, id = things.project) =>
  put(user, ResourceType.PROJECT, id, { updated: [toTeam(teamId, level)] });
const takeBack = (user, teamId, type = ResourceType.PROJECT, id = things.project) =>
  put(user, type, id, { removed: [toTeam(teamId)] });

const rows = async (id = things.project) =>
  (
    await models.AclEntry.collection
      .find({ resourceId: new mongoose.Types.ObjectId(String(id)) })
      .toArray()
  )
    .filter((row) => row.principalType === 'team' || row.principalType === 'user')
    .filter((row) => row.permBits != null && String(row.principalId) !== people.ada.id)
    .map((row) => `${row.principalType} ${String(row.principalId)} ${row.permBits}`);
const audited = async () =>
  (await models.AuditLog.collection.find().toArray()).map(
    (entry) => `${entry.action} ${entry.metadata.principalType} ${entry.outcome}`,
  );
const level = (user) =>
  as(user, async () => (await methods.getChatProject(user.id, things.project))?.access ?? null);

beforeAll(async () => {
  /* A query that names no person or team is refused, as an installation may set it. */
  process.env.VERA_OWNER_REFUSE = 'true';
  saved = process.env.TENANT_ACCESS;
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  models = createModels(mongoose);
  methods = require('~/models');
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  app = express();
  app.use(express.json());
  app.use('/api/permissions', require('../accessPermissions'));
  app.use('/api/projects', require('../projects'));
  app.use('/api/tenant/teams', require('../tenantTeams'));
});

afterAll(async () => {
  delete process.env.VERA_OWNER_REFUSE;
  if (saved === undefined) {
    delete process.env.TENANT_ACCESS;
  } else {
    process.env.TENANT_ACCESS = saved;
  }
  await mongoose.disconnect();
  await mongoServer.stop();
});

async function seed() {
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
  await Promise.all(
    Object.values(mongoose.connection.collections).map((each) => each.deleteMany({})),
  );
  mockUsers.clear();
  mockGoing.clear();
  await methods.seedDefaultRoles();
  await methods.updateAccessPermissions('USER', { SHARED_LINKS: { CREATE: true, SHARE: true } });
  await tenant('alpha', () => methods.ensureHomeTeam());
  const home = (await models.VeraTeam.collection.findOne({ kind: 'home' }))._id;
  people = {
    ada: await account('Ada'),
    bea: await account('Bea'),
    cal: await account('Cal'),
    dan: await account('Dan'),
    quin: await account('Quin'),
  };
  teams = {
    home,
    made: await makeTeam('Rebase'),
    other: await makeTeam('Others'),
    strict: await makeTeam('Strict', { roles: [{ key: 'member', name: '', can: [] }] }),
    closed: await makeTeam('Gone', { closedAt: new Date() }),
    foreign: await makeTeam('Elsewhere', {}, 'beta'),
  };
  /* Ada runs the made team: a project given to it is the team's, and hers to run as its owner. */
  await join(teams.made, people.ada, ['owner']);
  for (const teamId of [teams.strict, teams.closed, teams.foreign]) {
    await join(teamId, people.ada);
  }
  await join(teams.made, people.bea);
  await join(teams.strict, people.cal);
  const project = await as(people.ada, () =>
    methods.createChatProject(people.ada.id, { name: 'Plan' }),
  );
  things = { project: String(project._id), chat: await sharedChat(people.ada) };
}

beforeEach(seed);

describe('giving a thing to a team', () => {
  it('writes one grant, changes its level in place, and records each', async () => {
    const { ada, bea } = people;
    const first = await give(ada, teams.made, VIEW);
    expect(first.status).toBe(200);
    expect(first.body.results.principals).toEqual([
      { type: 'team', id: String(teams.made), name: 'Rebase', accessRoleId: VIEW },
    ]);
    expect(await level(bea)).toBe('viewer');

    await give(ada, teams.made, EDIT).expect(200);
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
    expect(await level(bea)).toBe('editor');
    expect(await audited()).toEqual(['acl.granted team success', 'acl.granted team success']);
    await expect(
      models.VeraTeam.db.collection('tenantsharedprojects').countDocuments({ _id: things.project }),
    ).resolves.toBe(1);
  });

  it('lets any account of the installation give to the installation’s own team', async () => {
    const answer = await give(people.ada, teams.home);
    expect(answer.status).toBe(200);
    expect(answer.body.results.principals[0].name).toBe('Acme');
    expect(await level(people.dan)).toBe('editor');
  });

  it('gives a shared chat to read, and no other way', async () => {
    const { ada, bea } = people;
    const { _id } = things.chat;
    await put(ada, ResourceType.SHARED_LINK, _id, {
      updated: [toTeam(teams.made, EDIT)],
    }).expect(400);
    await put(ada, ResourceType.SHARED_LINK, _id, {
      updated: [toTeam(teams.made, AccessRoleIds.SHARED_LINK_VIEWER)],
    }).expect(200);
    expect(await rows(_id)).toEqual([`team ${teams.made} 1`]);
    const principals = await as(bea, () => methods.getUserPrincipals({ userId: bea.id }));
    await expect(
      as(bea, () => methods.hasPermission(principals, ResourceType.SHARED_LINK, _id, 1)),
    ).resolves.toBe(true);
  });

  it.each([
    ['a team they are not in', () => teams.other, 404],
    ['a team where no role of theirs puts things in', () => teams.strict, 403],
    ['a closed team', () => teams.closed, 404],
    ['a team of another installation', () => teams.foreign, 404],
    ['a team that is not there', () => new mongoose.Types.ObjectId(), 404],
  ])('refuses %s, and writes nothing of the request', async (_what, teamId, status) => {
    const { ada, dan } = people;
    const answer = await put(ada, ResourceType.PROJECT, things.project, {
      updated: [
        { type: PrincipalType.USER, id: dan.id, accessRoleId: VIEW },
        toTeam(teams.made, VIEW),
        toTeam(teamId(), VIEW),
      ],
    });
    expect(answer.status).toBe(status);
    expect(await rows()).toEqual([]);
    expect(await audited()).toEqual([]);
  });

  it('refuses whoever does not own the thing, though they are in the team', async () => {
    const { bea } = people;
    await give(bea, teams.made).expect(404);
    await put(bea, ResourceType.SHARED_LINK, things.chat._id, {
      updated: [toTeam(teams.made, AccessRoleIds.SHARED_LINK_VIEWER)],
    }).expect(403);
    expect(await rows()).toEqual([]);
    expect(await rows(things.chat._id)).toEqual([]);
  });

  it('asks the writer’s own questions of whoever reaches it by another door', async () => {
    const { teamShares } = require('~/server/services/tenantTeamShares');
    const { quin } = people;
    await join(teams.made, quin);
    const theirs = await as(quin, () => methods.createChatProject(quin.id, { name: 'Mine' }));
    const share = {
      req: { user: quin },
      resourceType: ResourceType.PROJECT,
      resourceId: String(theirs._id),
      teamId: String(teams.made),
      accessRoleId: VIEW,
    };
    await expect(as(quin, () => teamShares.grantToTeams([share]))).rejects.toMatchObject({
      code: 'sharing',
    });
    await expect(
      as(quin, () => teamShares.grantToTeams([{ ...share, resourceType: ResourceType.AGENT }])),
    ).rejects.toMatchObject({ code: 'team_not_for_this' });
    expect(await rows(theirs._id)).toEqual([]);
    const own = { ...share, req: { user: people.ada }, resourceId: things.project };
    /* A guest is in no team of the installation's, whatever it owns: asked of a writer that lets it share, since no guest may. */
    const { createTeamShares } = require('@librechat/api');
    const db = require('~/models');
    const lenient = createTeamShares({
      ...db,
      teamsOn: () => true,
      maySharing: () => true,
      homeName: () => 'Acme',
      noteSharedProject: async () => {},
    });
    await expect(
      as(people.ada, () =>
        lenient.grantToTeams([
          { ...own, req: { user: { ...people.ada, role: 'GUEST' } }, teamId: String(teams.home) },
        ]),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    /* The writer notes a shared project itself, for the door that is not the route: an erasure passes it on. */
    await as(people.ada, () => teamShares.grantToTeams([own]));
    await expect(
      models.VeraTeam.db.collection('tenantsharedprojects').countDocuments({ _id: things.project }),
    ).resolves.toBe(1);
    await models.AclEntry.collection.deleteMany({ principalType: 'team' });
    /* Somebody else's, asked of the writer itself: the route's own gates would have answered first. */
    const { bea } = people;
    await expect(
      as(bea, () =>
        teamShares.grantToTeams([{ ...share, req: { user: bea }, resourceId: things.project }]),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await rows()).toEqual([]);
  });

  it('refuses a person who left the team since the page offered it', async () => {
    const { ada } = people;
    await models.VeraMembership.collection.deleteOne({ userId: ada._id, teamId: teams.made });
    await give(ada, teams.made).expect(404);
    expect(await rows()).toEqual([]);
  });
});

describe('taking a thing back from a team', () => {
  beforeEach(async () => {
    await give(people.ada, teams.made).expect(200);
    await models.AuditLog.collection.deleteMany({});
  });

  it('is the owner’s for a chat, in the team or not, and needs no sharing', async () => {
    const { ada } = people;
    const { _id } = things.chat;
    await put(ada, ResourceType.SHARED_LINK, _id, {
      updated: [toTeam(teams.made, AccessRoleIds.SHARED_LINK_VIEWER)],
    }).expect(200);
    await models.VeraMembership.collection.deleteOne({ userId: ada._id, teamId: teams.made });
    await models.User.updateOne({ _id: ada._id }, { $set: { email: 'hush@example.com' } });
    ada.email = 'hush@example.com';
    await takeBack(ada, teams.made, ResourceType.SHARED_LINK, _id).expect(200);
    expect(await rows(_id)).toEqual([]);
  });

  it('is a member’s who may take things out, whose chats then leave the project', async () => {
    const { bea } = people;
    await as(bea, () =>
      models.Conversation.create({
        conversationId: 'beas',
        user: bea.id,
        title: 'Bea',
        endpoint: 'openAI',
        chatProjectId: things.project,
      }),
    );
    await takeBack(bea, teams.made).expect(200);
    expect(await rows()).toEqual([]);
    expect(await level(bea)).toBeNull();
    for (let tries = 0; tries < 50; tries += 1) {
      const chat = await models.Conversation.collection.findOne({ conversationId: 'beas' });
      if (chat.chatProjectId == null) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('the chat stayed in a project its person cannot open');
  });

  it('is nobody’s else, and a member who may not take things out is told so', async () => {
    const { cal, dan } = people;
    await takeBack(dan, teams.made).expect(404);
    await takeBack(cal, teams.made).expect(404);
    await join(teams.made, cal, ['guest-role-of-nothing']);
    await takeBack(cal, teams.made).expect(403);
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
    expect(await audited()).toEqual([]);
  });

  it('is the owner’s alone for the installation’s own team', async () => {
    const { ada, bea } = people;
    await give(ada, teams.home, VIEW).expect(200);
    await takeBack(bea, teams.home).expect(404);
    await takeBack(ada, teams.home).expect(200);
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
  });
});

describe('a shared chat taken back from a team', () => {
  const chatOff = (user) => takeBack(user, teams.made, ResourceType.SHARED_LINK, things.chat._id);
  const toChat = () =>
    put(people.ada, ResourceType.SHARED_LINK, things.chat._id, {
      updated: [toTeam(teams.made, AccessRoleIds.SHARED_LINK_VIEWER)],
    }).expect(200);

  beforeEach(toChat);

  it('is its owner’s, and a member’s who may take things out, and nobody else’s', async () => {
    const { ada, bea, cal, dan } = people;
    await chatOff(dan).expect(404);
    await chatOff(cal).expect(404);
    expect(await rows(things.chat._id)).toEqual([`team ${teams.made} 1`]);

    await chatOff(bea).expect(200);
    expect(await rows(things.chat._id)).toEqual([]);

    await toChat();
    await chatOff(ada).expect(200);
    expect(await rows(things.chat._id)).toEqual([]);
  });
});

describe('a take-out that names what it may not', () => {
  it('is nothing for a team the thing was not given to, whatever the member may do there', async () => {
    const { bea, cal } = people;
    await takeBack(bea, teams.made).expect(404);
    await join(teams.other, cal);
    await takeBack(cal, teams.other).expect(404);
    expect(await audited()).toEqual([]);
  });

  it('removes none of several where one is refused, the owner’s with the rest', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made).expect(200);
    await give(ada, teams.home).expect(200);
    const both = [`team ${teams.made} 3`, `team ${teams.home} 3`];

    await put(bea, ResourceType.PROJECT, things.project, {
      removed: [toTeam(teams.made), toTeam(teams.home)],
    }).expect(404);
    expect(await rows()).toEqual(both);

    /* Through the owner's gates, beside a grant that is refused: nothing of the request is done. */
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [toTeam(teams.other, VIEW)],
      removed: [toTeam(teams.made)],
    }).expect(404);
    expect(await rows()).toEqual(both);
  });

  it('takes an id written in capitals for the record it names', async () => {
    const { ada } = people;
    await give(ada, String(teams.made).toUpperCase(), VIEW).expect(200);
    expect(await rows()).toEqual([`team ${teams.made} 1`]);
    await takeBack(ada, String(teams.made).toUpperCase()).expect(200);
    expect(await rows()).toEqual([]);
  });

  it('takes back before it gives, so a request that fails part way leaves less open', async () => {
    const { ada } = people;
    await give(ada, teams.home).expect(200);
    const { teamShares } = require('~/server/services/tenantTeamShares');
    const failing = jest
      .spyOn(teamShares, 'grantToTeams')
      .mockRejectedValueOnce(new Error('the database went away'));
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [toTeam(teams.made, VIEW)],
      removed: [toTeam(teams.home)],
    }).expect(400);
    failing.mockRestore();
    expect(await rows()).toEqual([]);
  });
});

describe('what a member is offered to take out', () => {
  const offered = async (user) =>
    (
      await request(app)
        .get(`/api/permissions/project/${things.project}/teams`)
        .set('x-user', user.id)
        .expect(200)
    ).body.teams;

  it('is their own teams that hold the thing and let them, and nothing to anybody else', async () => {
    const { ada, bea, cal, dan } = people;
    await give(ada, teams.made).expect(200);
    await give(ada, teams.home).expect(200);
    await join(teams.made, cal, ['a-role-of-nothing']);

    expect(await offered(bea)).toEqual([
      { id: String(teams.made), name: 'Rebase', returnsTo: 'Ada' },
    ]);
    expect(await offered(cal)).toEqual([]);
    expect(await offered(dan)).toEqual([]);

    await put(ada, ResourceType.SHARED_LINK, things.chat._id, {
      updated: [
        { type: 'team', id: String(teams.made), accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER },
      ],
    }).expect(200);
    const chat = await request(app)
      .get(`/api/permissions/sharedLink/${things.chat._id}/teams`)
      .set('x-user', bea.id)
      .expect(200);
    expect(chat.body.teams).toEqual([{ id: String(teams.made), name: 'Rebase' }]);
  });
});

describe('a person added by name', () => {
  const named = (user, level) =>
    put(people.ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: user.id, accessRoleId: level }],
    });
  /** What is told goes out after the answer. */
  const told = async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return mockNotify.mock.calls.map(([user, push]) => [user.id, push]);
  };
  beforeEach(() => mockNotify.mockClear());

  it('is told once, with who and the thing’s name alone; not for a level change, a team or themselves', async () => {
    const { ada, dan } = people;
    await named(dan, AccessRoleIds.PROJECT_VIEWER).expect(200);
    expect(await told()).toEqual([
      [
        dan.id,
        { from: ada.id, by: 'Ada', name: expect.any(String), path: `/projects/${things.project}` },
      ],
    ]);

    mockNotify.mockClear();
    await named(dan, AccessRoleIds.PROJECT_EDITOR).expect(200);
    await give(ada, teams.made).expect(200);
    await named(ada, AccessRoleIds.PROJECT_EDITOR);
    expect(await told()).toEqual([]);
  });
});

describe('the instructions of a project given to a team', () => {
  const url = () => `/api/projects/${things.project}`;
  const read = async (user) =>
    (await request(app).get(url()).set('x-user', user.id).expect(200)).body;
  const write = (user, instructions, contextRevision) =>
    request(app)
      .put(`${url()}/instructions`)
      .set('x-user', user.id)
      .send({ instructions, contextRevision });
  const history = (user) =>
    request(app).get(`${url()}/instructions/history`).set('x-user', user.id);

  it('are its editors’ to change, each change kept with who made it, against the revision read', async () => {
    const { ada, bea, dan } = people;
    await give(ada, teams.made, EDIT).expect(200);
    const before = await read(bea);
    expect(before).toMatchObject({ access: 'editor', instructionsTeam: true });
    const revision = before.contextRevision ?? 0;

    const saved = await write(bea, 'Answer in Italian.', revision).expect(200);
    expect(saved.body).toMatchObject({ instructions: 'Answer in Italian.', access: 'editor' });
    expect((await read(ada)).instructions).toBe('Answer in Italian.');
    /* A second writer of the same revision is told, and changes nothing. */
    await write(ada, 'Answer in French.', revision).expect(409);
    await write(ada, 'Answer in French.', revision + 1).expect(200);

    /* The project keeps the revision alone: nothing of what it said before. */
    const record = await mongoose.models.ChatProject.collection.findOne({
      _id: new mongoose.Types.ObjectId(things.project),
    });
    expect(JSON.stringify(record)).not.toContain('Answer in Italian.');

    const kept = (await history(bea).expect(200)).body.history;
    expect(kept.map((change) => [change.by, change.mine, change.text])).toEqual([
      ['Ada', false, 'Answer in Italian.'],
      ['Bea', true, before.instructions ?? ''],
    ]);
    await history(dan).expect(404);
    await write(dan, 'Mine now.', revision + 2).expect(404);
  });

  it('keep the last ten changes, which go with the project', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made, EDIT).expect(200);
    const start = (await read(bea)).contextRevision ?? 0;
    for (let turn = 0; turn < 12; turn++) {
      await write(turn % 2 ? ada : bea, `Version ${turn}`, start + turn).expect(200);
    }

    const kept = (await history(bea).expect(200)).body.history;
    expect(kept.map((change) => change.text)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Version ${10 - index}`),
    );
    const rows = () => mongoose.models.VeraProjectVersion.collection.countDocuments();
    expect(await rows()).toBe(10);

    await request(app).delete(url()).set('x-user', ada.id).expect(200);
    expect(await rows()).toBe(0);
  });

  it('are not an editor’s by name, whatever their team may see, and their versions stay the owner’s', async () => {
    const { ada, bea, dan } = people;
    await give(ada, teams.made, VIEW).expect(200);
    /* An editor by name, who is in the team that only reads. */
    await mongoose.models.VeraMembership.collection.insertOne({
      tenantId: ada.tenantId,
      teamId: new mongoose.Types.ObjectId(teams.made),
      userId: new mongoose.Types.ObjectId(dan.id),
      roles: ['member'],
    });
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: AccessRoleIds.PROJECT_EDITOR }],
    }).expect(200);
    const held = await read(dan);
    expect(held.access).toBe('editor');
    expect(held).not.toHaveProperty('instructionsTeam');
    await write(dan, 'No.', held.contextRevision ?? 0).expect(403);

    await write(ada, 'Mine.', held.contextRevision ?? 0).expect(200);
    await history(dan).expect(404);
    const clear = (user) =>
      request(app).delete(`${url()}/instructions/history`).set('x-user', user.id);
    await clear(dan).expect(404);
    await clear(bea).expect(404);
    /* The last team goes: the versions stay, for the owner alone. */
    await takeBack(ada, teams.made).expect(200);
    expect((await history(ada).expect(200)).body).toMatchObject({ teamHeld: false });
    expect((await history(ada).expect(200)).body.history).toHaveLength(1);
    await clear(ada).expect(204);
    expect((await read(ada)).instructions).toBe('Mine.');
    expect((await history(ada).expect(200)).body.history).toEqual([]);
  });

  it('answer a conflict to the owner’s old write over a revision that moved, writing nothing', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made, EDIT).expect(200);
    const revision = (await read(ada)).contextRevision ?? 0;
    await write(bea, 'Theirs.', revision).expect(200);
    await request(app)
      .patch(url())
      .set('x-user', ada.id)
      .send({ name: 'Renamed', instructions: 'Stale.', contextRevision: revision })
      .expect(409);
    expect(await read(ada)).toMatchObject({ instructions: 'Theirs.', name: 'Plan' });
    expect((await history(ada).expect(200)).body.history).toHaveLength(1);
  });

  it('are the owner’s alone for a viewer of the team’s, and where the project is shared by name only', async () => {
    const { ada, bea, dan } = people;
    await give(ada, teams.made, VIEW).expect(200);
    expect((await read(bea)).access).toBe('viewer');
    await write(bea, 'No.', 0).expect(403);
    await history(bea).expect(404);

    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: AccessRoleIds.PROJECT_EDITOR }],
    }).expect(200);
    await takeBack(ada, teams.made).expect(200);
    /* Taken out of the team that owns it, it is private again: the named editor went with the team. */
    await request(app).get(url()).set('x-user', dan.id).expect(404);
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: AccessRoleIds.PROJECT_EDITOR }],
    }).expect(200);
    expect(await read(dan)).not.toHaveProperty('instructionsTeam');
    await write(dan, 'No.', (await read(dan)).contextRevision ?? 0).expect(403);
  });
});

describe('who may do what with a project a team owns', () => {
  const url = () => `/api/projects/${things.project}`;
  const projectId = () => new mongoose.Types.ObjectId(things.project);
  const status = async (user, method, path = '', body) =>
    (await request(app)[method](`${url()}${path}`).set('x-user', user.id).send(body)).status;
  const record = () => models.ChatProject.collection.findOne({ _id: projectId() });

  const granted = (principalType, principalId, permBits) => ({
    principalType,
    principalId,
    resourceType: 'project',
    resourceId: projectId(),
    permBits,
    tenantId: 'alpha',
  });
  /* The grants the record is seeded with, which a delete takes away. */
  let grants;

  /* Ada manages the team; the project came from Bea, a member of it; Dan is named to read it; Cal left; Eve's access ended. */
  async function owned() {
    const { ada, bea, cal, dan, quin } = people;
    const eve = await account('Eve');
    await models.VeraMembership.collection.updateOne(
      { teamId: teams.made, userId: ada._id },
      { $set: { roles: ['owner'] } },
    );
    await join(teams.made, eve, ['owner']);
    await models.User.collection.updateOne(
      { _id: eve._id },
      { $set: { accessEndedAt: new Date() } },
    );
    await join(teams.made, cal);
    await models.VeraMembership.collection.deleteOne({ teamId: teams.made, userId: cal._id });
    await models.ChatProject.collection.updateOne(
      { _id: projectId() },
      { $set: { user: bea.id, teamId: teams.made, instructions: 'Ours.' } },
    );
    grants = () =>
      models.AclEntry.collection.insertMany([
        granted('team', teams.made, 3),
        granted('user', dan._id, 1),
      ]);
    await grants();
    return { manager: ada, from: bea, viewer: dan, leaver: cal, outsider: quin, ended: eve };
  }

  /* Each verb on the record as it was seeded, so that one actor's change is not the next one's answer. */
  const VERBS = {
    open: (user) => status(user, 'get'),
    rename: (user) => status(user, 'patch', '', { name: 'Renamed' }),
    instruct: async (user) =>
      status(user, 'put', '/instructions', {
        instructions: `By ${user.name}.`,
        contextRevision: (await record()).contextRevision ?? 0,
      }),
    history: (user) => status(user, 'get', '/instructions/history'),
    clear: (user) => status(user, 'delete', '/instructions/history'),
    share: async (user) =>
      (await request(app).get(`/api/permissions/project/${things.project}`).set('x-user', user.id))
        .status,
    delete: async (user) => {
      const before = await record();
      const answer = await status(user, 'delete');
      const gone = (await record()) == null;
      if (gone) {
        await models.ChatProject.collection.insertOne(before);
        await grants();
      }
      return `${answer}${gone ? ' gone' : ''}`;
    },
  };

  it('is the manager’s to run and nobody’s by name, the person it came from included', async () => {
    const actors = await owned();
    const table = {};
    for (const [name, user] of Object.entries(actors)) {
      table[name] = {};
      for (const [verb, run] of Object.entries(VERBS)) {
        table[name][verb] = await run(user);
      }
    }
    const none = {
      open: 404,
      rename: 404,
      instruct: 404,
      history: 404,
      clear: 404,
      share: 404,
      delete: expect.stringMatching(/^\d+$/),
    };
    expect(table).toEqual({
      manager: {
        open: 200,
        rename: 200,
        instruct: 200,
        history: 200,
        clear: 204,
        share: 200,
        delete: '200 gone',
      },
      from: { ...none, open: 200, instruct: 200, history: 200 },
      viewer: { ...none, open: 200, instruct: 403 },
      leaver: none,
      outsider: none,
      ended: none,
    });
  });

  it('is listed by what each is to it, and no other person’s activity comes with it', async () => {
    const actors = await owned();
    await models.ChatProject.collection.updateOne(
      { _id: projectId() },
      { $set: { conversationCount: 7 } },
    );
    const listed = {};
    for (const [name, user] of Object.entries(actors)) {
      const answer = await request(app).get('/api/projects').set('x-user', user.id);
      const found = answer.body.projects.find((each) => each._id === things.project);
      listed[name] = found ? [found.access ?? 'manages', found.conversationCount] : null;
    }
    expect(listed).toEqual({
      manager: ['manages', 0],
      /* The record's own count is their chats'. */
      from: ['editor', 0],
      viewer: ['viewer', 0],
      leaver: null,
      outsider: null,
      ended: null,
    });
  });

  it('stays through the erasure of the account’s own projects, with its grants', async () => {
    const { from } = await owned();
    const kept = await as(from, () => methods.createChatProject(from.id, { name: 'Private' }));
    await runAsSystem(() => methods.deleteUserChatProjects(from.id));
    expect(await record()).toMatchObject({ user: from.id, teamId: teams.made });
    expect(await rows()).not.toEqual([]);
    expect(await models.ChatProject.collection.countDocuments({ _id: kept._id })).toBe(0);
  });
});

describe('a team’s project as it changes hands, stopped at each write and run again', () => {
  const WATCHED = new Set([
    'chatprojects',
    'veraprojectversions',
    'aclentries',
    'conversations',
    'verateams',
    'veramemberships',
    'verateamgives',
    'files',
  ]);
  const WRITES = [
    'insertOne',
    'insertMany',
    'updateOne',
    'updateMany',
    'deleteOne',
    'deleteMany',
    'findOneAndUpdate',
    'findOneAndDelete',
    'replaceOne',
    'bulkWrite',
  ];
  /* What says when, or names a record the seed made again: nothing a mover decides. */
  const UNSAID = new Set([
    'createdAt',
    'updatedAt',
    'grantedAt',
    'at',
    '__v',
    'contextRevision',
    'roleId',
    'joinedAt',
    'closedAt',
    'givenAt',
  ]);
  const succession = () => require('~/server/services/tenantTeamSuccession');
  const nobodyElse = { erasing: async () => new Set() };
  const projects = () => models.ChatProject.collection;
  const oid = (id) => new mongoose.Types.ObjectId(id);
  const record = (id = things.project) => projects().findOne({ _id: oid(id) });

  /** Runs `run`, its `at`th write to what a mover touches failing, and answers how many writes it came to. */
  async function cut(at, run) {
    let count = 0;
    const prototype = mongoose.mongo.Collection.prototype;
    const spies = WRITES.map((operation) => {
      const real = prototype[operation];
      return jest.spyOn(prototype, operation).mockImplementation(function (...args) {
        if (WATCHED.has(this.collectionName) && ++count === at) {
          return Promise.reject(new Error('cut'));
        }
        return real.apply(this, args);
      });
    });
    try {
      await run();
    } catch (error) {
      if (at === Infinity) {
        throw error;
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    return count;
  }

  /** What is there, with every seeded id by its name and nothing that says when. */
  async function state(names) {
    const found = {};
    const only = {
      aclentries: { resourceType: 'project' },
      conversations: { conversationId: 'filed' },
    };
    const inOrder = (row) => Object.fromEntries(Object.entries(row).sort());
    for (const name of WATCHED) {
      const rows = await mongoose.connection
        .collection(name)
        .find(only[name] ?? {})
        .toArray();
      found[name] = rows
        .map((row) =>
          JSON.stringify(
            inOrder(
              Object.fromEntries(
                Object.entries(row).filter(
                  ([key]) => !UNSAID.has(key) && (name === 'chatprojects' || key !== '_id'),
                ),
              ),
            ),
            (_key, value) =>
              typeof value === 'string' && names.has(value) ? names.get(value) : value,
          ),
        )
        .sort();
    }
    return found;
  }

  /*
   * A chat a stopped run left filed where its person cannot open it is taken out at their next list, which is also what keeps
   * the chat filed here from depending on when the detach of an earlier permissions write ran.
   */
  const listed = () => as(people.dan, () => methods.listChatProjects(people.dan.id));

  /**
   * `arrange` seeds and answers `run`, the change as whoever asked for it would ask again, and `names`. Every cut followed by a
   * second run must leave what one clean run leaves.
   */
  async function survivesEveryCut(arrange) {
    await seed();
    const clean = await arrange();
    const writes = await cut(Infinity, clean.run);
    await listed();
    const wanted = await state(clean.names);
    expect(writes).toBeGreaterThan(0);
    for (let at = 1; at <= writes; at++) {
      await seed();
      const again = await arrange();
      await cut(at, again.run);
      /* Asked again, as whoever asked would; a change already made may be answered as any other ask of theirs. */
      await again.run().catch(() => undefined);
      await listed();
      expect([at, await state(again.names)]).toEqual([at, wanted]);
    }
    return writes;
  }

  const names = (extra = {}) =>
    new Map(
      Object.entries({
        ...Object.fromEntries(Object.entries(people).map(([name, user]) => [name, user.id])),
        ...Object.fromEntries(Object.entries(teams).map(([name, id]) => [name, String(id)])),
        project: things.project,
        ...extra,
      }).map(([name, id]) => [id, name]),
    );

  /** Ada's project under a parent of hers, with a child, a tracker link, a named reader and an earlier instruction. */
  async function ofAda() {
    const { ada, dan } = people;
    const parent = await as(ada, () => methods.createChatProject(ada.id, { name: 'Parent' }));
    const child = await as(ada, () => methods.createChatProject(ada.id, { name: 'Child' }));
    await projects().updateOne(
      { _id: oid(things.project) },
      {
        $set: {
          parentProjectId: String(parent._id),
          trackerLinks: [{ server: 's', kind: 'linear', id: '1', name: 'Hers' }],
          file_ids: ['ada-file'],
        },
      },
    );
    await projects().updateOne({ _id: child._id }, { $set: { parentProjectId: things.project } });
    await models.Conversation.collection.insertOne({
      tenantId: 'alpha',
      conversationId: 'filed',
      user: dan.id,
      chatProjectId: things.project,
    });
    await models.VeraProjectVersion.collection.insertOne({
      tenantId: 'alpha',
      projectId: oid(things.project),
      user: ada.id,
      by: ada.id,
      at: new Date(),
      text: 'Before.',
    });
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: VIEW }],
    }).expect(200);
    return names({ parent: String(parent._id), child: String(child._id) });
  }

  /** The same project once it is the team's. */
  async function theTeams() {
    const known = await ofAda();
    await give(people.ada, teams.made, EDIT).expect(200);
    return known;
  }

  const ask = (response) =>
    response.then((answer) => {
      if (answer.status !== 200) {
        throw new Error(`answered ${answer.status}`);
      }
    });

  it('gives a project to a made team: the team’s, out of its person’s tree, without their links', async () => {
    await survivesEveryCut(async () => ({
      names: await ofAda(),
      run: () => ask(give(people.ada, teams.made, EDIT)),
    }));
    const given = await record();
    expect(given).toMatchObject({ teamId: teams.made, user: people.ada.id });
    expect(given).not.toHaveProperty('parentProjectId');
    expect(given).not.toHaveProperty('trackerLinks');
    expect(await projects().countDocuments({ parentProjectId: { $exists: true, $ne: null } })).toBe(
      0,
    );
  });

  it('gives nothing away for the installation’s own team', async () => {
    await give(people.ada, teams.home).expect(200);
    expect(await record()).not.toHaveProperty('teamId');
  });

  it('takes it out by a member: private again to whom it came from', async () => {
    await survivesEveryCut(async () => ({
      names: await theTeams(),
      run: () => ask(takeBack(people.bea, teams.made)),
    }));
    expect(await record()).toMatchObject({ user: people.ada.id });
    expect(await record()).not.toHaveProperty('teamId');
    expect(await rows()).toEqual([]);
  });

  it('closes its team: private to whoever closes it', async () => {
    await survivesEveryCut(async () => ({
      names: await theTeams(),
      run: () =>
        as(people.bea, async () => {
          const [holding] = createTeamHoldings(methods);
          await holding.move(String(teams.made), people.bea.id);
          await methods.closeTeam(String(teams.made));
        }),
    }));
    expect(await record()).toMatchObject({ user: people.bea.id });
    expect(await record()).not.toHaveProperty('teamId');
    expect(await rows()).toEqual([]);
    expect((await models.VeraProjectVersion.collection.findOne()).user).toBe(people.bea.id);
  });

  it('passes to whoever runs the team when whom it came from leaves', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      await join(teams.made, people.dan, ['owner']);
      await models.VeraMembership.collection.deleteOne({
        teamId: teams.made,
        userId: people.ada._id,
      });
      return {
        names: known,
        run: () =>
          runAsSystem(() =>
            succession().handOnProjects(String(teams.made), people.ada.id, nobodyElse),
          ),
      };
    });
    expect(await record()).toMatchObject({ user: people.dan.id, teamId: teams.made });
    expect((await models.VeraProjectVersion.collection.findOne()).user).toBe(people.dan.id);
  });

  it('closes its team by the route: the closer’s, asked again wherever it stops', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      await join(teams.made, people.dan, ['owner']);
      /* No chat here: the one filed is its own person's who closes, and the other movers hold what becomes of it. */
      await models.Conversation.collection.deleteMany({});
      await tenant('alpha', () =>
        methods.giveToTeam(String(teams.made), 'connector', 'tracker', people.ada.id),
      );
      return {
        names: known,
        run: () =>
          ask(
            request(app)
              .post(`/api/tenant/teams/${teams.made}/close`)
              .set('x-user', people.dan.id)
              .send({ name: 'Rebase' }),
          ),
      };
    });
    expect(await record()).toMatchObject({ user: people.dan.id });
    expect(await record()).not.toHaveProperty('teamId');
    expect(await models.VeraMembership.collection.countDocuments({ teamId: teams.made })).toBe(0);
    expect(await models.VeraTeamGive.collection.countDocuments()).toBe(0);
    expect(await methods.findTeam(String(teams.made))).toBeNull();
  });

  it('passes on as its person leaves by the team’s own route', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      await join(teams.made, people.dan, ['owner']);
      return {
        names: known,
        /* Asked by them again after a stop: once they are out, the route answers as for anybody not in the team. */
        run: async () => {
          const { status } = await request(app)
            .delete(`/api/tenant/teams/${teams.made}/members/${people.ada.id}`)
            .set('x-user', people.ada.id);
          if (status !== 204) {
            throw new Error(`answered ${status}`);
          }
        },
      };
    });
    expect(await record()).toMatchObject({ user: people.dan.id, teamId: teams.made });
    expect(
      await models.VeraMembership.collection.findOne({
        teamId: teams.made,
        userId: people.ada._id,
      }),
    ).toBeNull();
  });

  it('passes on before its person is erased', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      return {
        names: known,
        run: () => runAsSystem(() => succession().handOnProjectsOf(people.ada.id, nobodyElse)),
      };
    });
    expect(await record()).toMatchObject({ user: people.bea.id });
  });

  it('loses the files of an account deleted, and keeps an id another record still holds', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      await projects().updateOne(
        { _id: oid(things.project) },
        { $set: { file_ids: ['ada-file', 'both'] } },
      );
      await models.File.collection.insertMany(
        [
          [people.ada._id, 'ada-file'],
          [people.ada._id, 'both'],
          [people.bea._id, 'both'],
        ].map(([user, file_id]) => ({ tenantId: 'alpha', file_id, user })),
      );
      return {
        names: known,
        run: () => runAsSystem(() => methods.deleteFiles([], people.ada.id)),
      };
    });
    expect(await record()).toMatchObject({ file_ids: ['both'] });
  });

  it('goes with its person where nobody is left in the team, never to another', async () => {
    await survivesEveryCut(async () => {
      const known = await theTeams();
      await models.VeraMembership.collection.deleteMany({
        teamId: teams.made,
        userId: { $ne: people.ada._id },
      });
      return {
        names: known,
        run: () => runAsSystem(() => succession().handOnProjectsOf(people.ada.id, nobodyElse)),
      };
    });
    expect(await record()).toBeNull();
    expect(await models.VeraProjectVersion.collection.countDocuments()).toBe(0);
  });
});

describe('where a way out meets another, or nobody can take it', () => {
  const record = () =>
    models.ChatProject.collection.findOne({ _id: new mongoose.Types.ObjectId(things.project) });
  const succession = () => require('~/server/services/tenantTeamSuccession');
  const leave = (user, teamId = teams.made, who = user) =>
    request(app).delete(`/api/tenant/teams/${teamId}/members/${who.id}`).set('x-user', user.id);
  const end = (user) =>
    models.User.collection.updateOne({ _id: user._id }, { $set: { accessEndedAt: new Date() } });
  /* The erasure's own two steps: the projects, then the ownership of the teams. */
  const erased = (user) => {
    mockGoing.add(user.email);
    return runAsSystem(async () => {
      await succession().handOnProjectsOf(user.id);
      await succession().handOnTeams(user.id);
    });
  };

  /** Bea's project in the made team, which Ada owns. */
  async function beas() {
    const { bea } = people;
    await models.ChatProject.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(things.project) },
      { $set: { user: bea.id } },
    );
    await give(bea, teams.made, EDIT).expect(200);
  }

  it('passes on what came from a person as they leave by the route, asked again after a stop', async () => {
    const { ada, bea } = people;
    await beas();
    const stop = jest.spyOn(methods, 'handOnTeamProjects').mockRejectedValueOnce(new Error('cut'));
    await leave(bea).expect(500);
    stop.mockRestore();
    /* Still a member, so that asking again is theirs to do. */
    await leave(bea).expect(204);
    expect(await record()).toMatchObject({ user: ada.id, teamId: teams.made });
  });

  it('keeps the last owner and what came from them where they are', async () => {
    const { ada } = people;
    await give(ada, teams.made).expect(200);
    await leave(ada).expect(409);
    expect(await record()).toMatchObject({ user: ada.id });
  });

  it('leaves the record with somebody in the team when two leave at once', async () => {
    const { ada, bea, dan } = people;
    await beas();
    await join(teams.made, dan, ['administrator']);
    await Promise.all([leave(bea).expect(204), leave(dan).expect(204)]);
    expect(await record()).toMatchObject({ user: ada.id, teamId: teams.made });
  });

  it('waits with the team where its last people are only ended, private to none of them', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made, EDIT).expect(200);
    await end(bea);
    await erased(ada);
    expect(await record()).toMatchObject({ user: bea.id, teamId: teams.made });
    expect(await models.VeraTeam.collection.findOne({ _id: teams.made })).not.toHaveProperty(
      'closedAt',
    );
  });

  it('goes with a team that dies with its last person, whoever else is being erased', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made, EDIT).expect(200);
    mockGoing.add(bea.email);
    await erased(ada);
    expect(await record()).toBeNull();
  });

  it('returns a project only to whom is in the team still, and else to the taker', async () => {
    const { ada, bea } = people;
    await beas();
    await models.VeraMembership.collection.deleteOne({ teamId: teams.made, userId: bea._id });
    await takeBack(ada, teams.made).expect(200);
    expect(await record()).toMatchObject({ user: ada.id });
    expect(await record()).not.toHaveProperty('teamId');
  });

  it('passes on again what it handed to somebody who left while they were being chosen', async () => {
    const { ada, dan } = people;
    await beas();
    await join(teams.made, dan, ['owner']);
    const real = methods.handOnTeamProjects;
    const spy = jest
      .spyOn(methods, 'handOnTeamProjects')
      .mockImplementationOnce(async (...args) => {
        await models.VeraMembership.collection.deleteOne({ teamId: teams.made, userId: ada._id });
        return real(...args);
      });
    await leave(people.bea).expect(204);
    spy.mockRestore();
    expect(await record()).toMatchObject({ user: dan.id, teamId: teams.made });
  });

  it.each([
    ['a hand-on', (dan) => methods.handOnTeamProjects(String(teams.made), people.ada.id, dan)],
    ['another close', (dan) => methods.releaseTeamProjects(String(teams.made), dan)],
  ])(
    'leaves the earlier instructions with the record where a close beats %s',
    async (_who, late) => {
      const { ada, bea, dan } = people;
      await give(ada, teams.made, EDIT).expect(200);
      await models.VeraProjectVersion.collection.insertOne({
        tenantId: 'alpha',
        projectId: new mongoose.Types.ObjectId(things.project),
        user: ada.id,
        by: ada.id,
        at: new Date(),
        text: 'Before.',
      });
      const real = models.VeraProjectVersion.updateMany.bind(models.VeraProjectVersion);
      const spy = jest
        .spyOn(models.VeraProjectVersion, 'updateMany')
        .mockImplementationOnce(async (...args) => {
          await methods.releaseTeamProjects(String(teams.made), bea.id);
          return real(...args);
        });
      await runAsSystem(() => late(dan.id));
      spy.mockRestore();
      const { user } = await record();
      expect(user).toBe(bea.id);
      expect((await models.VeraProjectVersion.collection.findOne()).user).toBe(user);
    },
  );

  it('is not a person account’s to take out, though they run the team', async () => {
    const { ada, dan } = people;
    await give(ada, teams.made, EDIT).expect(200);
    await join(teams.made, dan, ['owner']);
    dan.role = 'PERSON';
    await takeBack(dan, teams.made).expect(404);
    const { body } = await request(app)
      .get(`/api/permissions/project/${things.project}/teams`)
      .set('x-user', dan.id)
      .expect(200);
    expect(body.teams).toEqual([]);
    expect(await record()).toMatchObject({ user: ada.id, teamId: teams.made });
  });

  it('removes nothing where somebody leaves and nobody is left to take it on', async () => {
    const { ada, bea } = people;
    await beas();
    await models.VeraMembership.collection.updateOne(
      { teamId: teams.made, userId: bea._id },
      { $set: { roles: ['owner'] } },
    );
    mockGoing.add(ada.email);
    await leave(bea).expect(204);
    expect(await record()).toMatchObject({ user: bea.id, teamId: teams.made });
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
  });

  it('hands over what was given while its team was closing', async () => {
    const { ada, bea } = people;
    await models.ChatProject.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(things.project) },
      { $set: { user: bea.id } },
    );
    const real = methods.releaseTeamProjects;
    const spy = jest
      .spyOn(methods, 'releaseTeamProjects')
      .mockImplementationOnce(async (...args) => {
        const moved = await real(...args);
        await give(bea, teams.made, EDIT).expect(200);
        return moved;
      });
    await request(app)
      .post(`/api/tenant/teams/${teams.made}/close`)
      .set('x-user', ada.id)
      .send({ name: 'Rebase' })
      .expect(200);
    spy.mockRestore();
    expect(await record()).toMatchObject({ user: ada.id });
    expect(await record()).not.toHaveProperty('teamId');
    expect(await rows()).toEqual([]);
  });

  it('gives a project to two teams in one save, the first made one becoming its owner', async () => {
    const { bea } = people;
    await join(teams.other, bea);
    await models.ChatProject.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(things.project) },
      { $set: { user: bea.id } },
    );
    await put(bea, ResourceType.PROJECT, things.project, {
      updated: [toTeam(teams.home, VIEW), toTeam(teams.made, EDIT), toTeam(teams.other, VIEW)],
    }).expect(200);
    expect(await record()).toMatchObject({ teamId: teams.made, user: bea.id });
    expect(await rows()).toEqual([
      `team ${teams.home} 1`,
      `team ${teams.made} 3`,
      `team ${teams.other} 1`,
    ]);
  });

  it('records every grant a take-out ends, not the team’s alone', async () => {
    const { ada, dan } = people;
    await give(ada, teams.made, EDIT).expect(200);
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: VIEW }],
    }).expect(200);
    await takeBack(ada, teams.made).expect(200);
    expect((await audited()).filter((each) => each.startsWith('acl.revoked')).sort()).toEqual([
      'acl.revoked team success',
      'acl.revoked user success',
    ]);
  });

  it('refuses the owning team’s removal together with anything else, writing nothing', async () => {
    const { ada, dan } = people;
    await give(ada, teams.made, EDIT).expect(200);
    const answer = await put(ada, ResourceType.PROJECT, things.project, {
      removed: [toTeam(teams.made)],
      updated: [{ type: 'user', id: dan.id, accessRoleId: VIEW }],
    }).expect(400);
    expect(answer.body.code).toBe('team_one_step');
    expect(await record()).toMatchObject({ teamId: teams.made });
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
  });

  it.each([
    [
      'the team is closed',
      () =>
        models.VeraTeam.collection.updateOne(
          { _id: teams.made },
          { $set: { closedAt: new Date() } },
        ),
    ],
    [
      'the giver is removed',
      () =>
        models.VeraMembership.collection.deleteOne({ teamId: teams.made, userId: people.ada._id }),
    ],
    [
      'the grant is taken back',
      () => models.AclEntry.collection.deleteMany({ principalType: 'team' }),
    ],
  ])('undoes a give when %s while it runs', async (_when, happens) => {
    const give$ = methods.giveProjectToTeam;
    const spy = jest.spyOn(methods, 'giveProjectToTeam').mockImplementationOnce(async (...args) => {
      await happens();
      return give$(...args);
    });
    await give(people.ada, teams.made, EDIT).expect(409);
    spy.mockRestore();
    expect(await record()).not.toHaveProperty('teamId');
    expect(await record()).toMatchObject({ user: people.ada.id });
    expect(await rows()).toEqual([]);
  });

  it('records what a give that undoes itself ends of the grants that were there', async () => {
    const { ada, dan } = people;
    await put(ada, ResourceType.PROJECT, things.project, {
      updated: [{ type: 'user', id: dan.id, accessRoleId: VIEW }],
    }).expect(200);
    const real = methods.giveProjectToTeam;
    const spy = jest.spyOn(methods, 'giveProjectToTeam').mockImplementationOnce(async (...args) => {
      await models.VeraMembership.collection.deleteOne({ teamId: teams.made, userId: ada._id });
      return real(...args);
    });
    await give(ada, teams.made, EDIT).expect(409);
    spy.mockRestore();
    expect((await audited()).filter((each) => each.startsWith('acl.revoked')).sort()).toEqual([
      'acl.revoked team success',
      'acl.revoked user success',
    ]);
  });

  it('does not give again what a take-out stopped after the record left, at the owner’s next read', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made, EDIT).expect(200);
    const stop = jest.spyOn(methods, 'deleteAclEntries').mockRejectedValueOnce(new Error('cut'));
    await takeBack(bea, teams.made).expect(500);
    stop.mockRestore();
    const { body } = await request(app)
      .get(`/api/permissions/project/${things.project}`)
      .set('x-user', ada.id)
      .expect(200);
    expect(await record()).not.toHaveProperty('teamId');
    expect(body.projectTeam).toEqual({ detaches: false });
  });

  it('finishes a give that stopped after its grant at the owner’s next read, and says whose it is', async () => {
    const { ada } = people;
    const spy = jest.spyOn(methods, 'giveProjectToTeam').mockRejectedValueOnce(new Error('cut'));
    await give(ada, teams.made, EDIT).expect(400);
    spy.mockRestore();
    expect(await record()).not.toHaveProperty('teamId');
    const { body } = await request(app)
      .get(`/api/permissions/project/${things.project}`)
      .set('x-user', ada.id)
      .expect(200);
    expect(await record()).toMatchObject({ teamId: teams.made });
    expect(body.projectTeam).toEqual({
      owning: { id: String(teams.made), name: 'Rebase', returnsTo: 'Ada' },
      detaches: false,
    });
  });
});

describe('with teams off', () => {
  it('refuses to give and a member’s take-out, and leaves the owner the list and the way back', async () => {
    const { ada, bea } = people;
    await give(ada, teams.home).expect(200);
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, teams: undefined });

    await give(ada, teams.made).expect(404);
    await takeBack(bea, teams.home).expect(404);
    expect(await rows()).toEqual([`team ${teams.home} 3`]);
    const { body } = await request(app)
      .get(`/api/permissions/project/${things.project}`)
      .set('x-user', ada.id)
      .expect(200);
    expect(body.principals.map((each) => [each.type, each.name])).toEqual([['team', 'Vera']]);

    await takeBack(ada, teams.home).expect(200);
    expect(await rows()).toEqual([]);
  });

  it('still names the owning team, and keeps its removal a step of its own', async () => {
    const { ada, dan } = people;
    await give(ada, teams.made, EDIT).expect(200);
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, teams: undefined });
    const { body } = await request(app)
      .get(`/api/permissions/project/${things.project}`)
      .set('x-user', ada.id)
      .expect(200);
    expect(body.projectTeam).toEqual({
      owning: { id: String(teams.made), name: 'Rebase', returnsTo: 'Ada' },
      detaches: false,
    });
    const answer = await put(ada, ResourceType.PROJECT, things.project, {
      removed: [toTeam(teams.made)],
      updated: [{ type: 'user', id: dan.id, accessRoleId: VIEW }],
    }).expect(400);
    expect(answer.body.code).toBe('team_one_step');
    expect(await rows()).toEqual([`team ${teams.made} 3`]);
  });

  it('still takes a deleted account’s files off a team’s project', async () => {
    const { ada } = people;
    await give(ada, teams.made).expect(200);
    const _id = new mongoose.Types.ObjectId(things.project);
    await models.ChatProject.collection.updateOne({ _id }, { $set: { file_ids: ['ada-file'] } });
    await models.File.collection.insertOne({
      tenantId: 'alpha',
      file_id: 'ada-file',
      user: ada._id,
    });
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, teams: undefined });
    await runAsSystem(() => methods.deleteFiles([], ada.id));
    expect((await models.ChatProject.collection.findOne({ _id })).file_ids).toEqual([]);
  });

  it('leaves a project a team owns to its maker, as before they gave it, and the team’s again after', async () => {
    const { ada, bea } = people;
    await give(ada, teams.made).expect(200);
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, teams: undefined });
    const url = `/api/projects/${things.project}`;
    await request(app).patch(url).set('x-user', ada.id).send({ name: 'Mine again' }).expect(200);
    const listed = await request(app).get('/api/projects').set('x-user', ada.id);
    expect(listed.body.projects.map((each) => each.name)).toEqual(['Mine again']);
    await request(app).get(url).set('x-user', bea.id).expect(404);
    process.env.TENANT_ACCESS = JSON.stringify(TENANT);
    const again = await request(app).get(url).set('x-user', ada.id).expect(200);
    expect(again.body).toMatchObject({ name: 'Mine again', teamId: String(teams.made) });
  });
});
