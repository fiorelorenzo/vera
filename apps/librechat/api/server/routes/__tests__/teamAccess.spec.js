/**
 * TENANT-ONLY. Who reaches a thing shared with a team (docs/develop/identity.md, "Teams as a principal"): a project at both levels, a
 * shared chat and an artifact, against a real database and the real rules, a guest and a person account held to their lists by the
 * real gate. Nothing can write a grant to a team yet, so the rows are written by hand.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const passport = require('passport');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { tenantStorage, createModels, isSharedChatProject } = require('@librechat/data-schemas');
const { AccessRoleIds, ResourceType, PrincipalType } = require('librechat-data-provider');

/* A database of its own on a loaded machine outlasts the default. */
jest.setTimeout(180_000);

const mockUsers = new Map();
const mockSignIn = (req, next) => {
  const user = mockUsers.get(req.headers['x-user']);
  if (!user) {
    return null;
  }
  req.user = user;
  require('@librechat/data-schemas').tenantStorage.run(
    { tenantId: user.tenantId, userId: user.id },
    next,
  );
  return user;
};

jest.mock('~/server/middleware/requireJwtAuth', () => (req, res, next) => {
  if (!mockSignIn(req, next)) {
    res.status(401).end();
  }
});
jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  if (!mockSignIn(req, next)) {
    next();
  }
});
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn(async () => ({})) }));
jest.mock('~/models', () => {
  const actual = jest.requireActual('~/models');
  return {
    ...actual,
    markSharedLinkSeen: jest.fn((...args) => actual.markSharedLinkSeen(...args)),
  };
});
jest.mock('~/server/middleware/limiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    createForkLimiters: () => ({ forkIpLimiter: pass, forkUserLimiter: pass }),
    createShareLimiters: () => ({ shareIpLimiter: pass, shareUserLimiter: pass }),
  };
});

const TENANT = {
  owner: 'root@example.com',
  teams: { name: 'Acme' },
  member: { grants: [] },
  roles: [{ name: 'sales', admin: false, members: ['ada@example.com'], grants: ['sharing'] }],
};

const JWT_SECRET = 'a-jwt-secret-for-the-tests';

/** A request as `user`: the bearer the gate reads, and who the routes' own check (replaced above) takes it for. */
const send = (user, method, url) =>
  request(app)
    [method](url)
    .set('x-user', user.id)
    .set('authorization', `Bearer ${jwt.sign({ id: user.id }, JWT_SECRET)}`);

let mongoServer;
let models;
let methods;
let app;
let artifacts;
let saved;
/** By name: every account of the matrix. */
let people;
/** By name: the made teams and the installation's own. */
let teams;
/** By name: the things shared. */
let things;

const tenant = (tenantId, run, userId) => tenantStorage.run({ tenantId, userId }, run);
const as = (user, run) => tenant(user.tenantId, run, user.id);

async function account(name, role = 'USER', extra = {}, tenantId = 'alpha') {
  const _id = new mongoose.Types.ObjectId();
  const record = {
    _id,
    name,
    email: `${name.toLowerCase()}@example.com`,
    role,
    tenantId,
    ...extra,
  };
  await models.User.collection.insertOne(record);
  const user = { ...record, id: _id.toString() };
  mockUsers.set(user.id, user);
  return user;
}

const makeTeam = async (name, tenantId = 'alpha') => {
  const _id = new mongoose.Types.ObjectId();
  await models.VeraTeam.collection.insertOne({ _id, kind: 'made', name, tenantId });
  return _id;
};
const join = (teamId, user, tenantId = 'alpha') =>
  models.VeraMembership.collection.insertOne({
    teamId,
    userId: user._id,
    roles: ['member'],
    joinedAt: new Date(),
    tenantId,
  });

/** A grant to a team, as the writer of a later change will leave it. */
const teamGrant = (resourceType, resourceId, teamId, permBits = 1, accessRoleId) =>
  methods.findRoleByIdentifier(accessRoleId).then((role) =>
    models.AclEntry.collection.insertOne({
      principalType: PrincipalType.TEAM,
      principalModel: 'VeraTeam',
      principalId: teamId,
      resourceType,
      resourceId: new mongoose.Types.ObjectId(String(resourceId)),
      permBits,
      roleId: role?._id,
      grantedAt: new Date(),
      tenantId: 'alpha',
    }),
  );

async function project(owner, name, teamId, level) {
  const made = await as(owner, () => methods.createChatProject(owner.id, { name }));
  await teamGrant(
    ResourceType.PROJECT,
    made._id,
    teamId,
    level === 'editor' ? 3 : 1,
    level === 'editor' ? AccessRoleIds.PROJECT_EDITOR : AccessRoleIds.PROJECT_VIEWER,
  );
  return String(made._id);
}

async function sharedChat(owner, title, teamId) {
  const link = await as(owner, async () => {
    const conversationId = `${title}-${owner.id}`;
    await models.Conversation.create({ conversationId, user: owner.id, title, endpoint: 'openAI' });
    await models.Message.create({
      conversationId,
      user: owner.id,
      messageId: `${conversationId}-1`,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: `what ${title} holds`,
      isCreatedByUser: true,
    });
    const made = await methods.createSharedLink(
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
      made._id,
      role.permBits,
      undefined,
      undefined,
      role._id,
    );
    return made;
  });
  await teamGrant(ResourceType.SHARED_LINK, link._id, teamId, 1, AccessRoleIds.SHARED_LINK_VIEWER);
  return link;
}

function artifact(slug, owner, share) {
  const dir = path.join(artifacts, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>sketch</h1>');
  fs.writeFileSync(
    path.join(dir, 'artifact.json'),
    JSON.stringify({
      slug,
      title: slug,
      createdAt: '2026-10-19T08:00:00Z',
      userId: owner.id,
      share: { everyone: false, users: [], ...share },
    }),
  );
}

/** What `user` reaches: the level of each project, the shared chats listed and opened, and the artifacts. */
async function reach(user) {
  const { readManifest, listArtifacts } = require('~/server/services/publishedArtifacts');
  const level = async (id) =>
    (await as(user, () => methods.getChatProject(user.id, id)))?.access ?? null;
  const listed = (await send(user, 'get', '/api/share/with-me/chats')).body;
  const opens = async (link) =>
    (await send(user, 'get', `/api/share/${link.shareId}`)).status === 200;
  return as(user, async () => ({
    view: await level(things.viewProject),
    edit: await level(things.editProject),
    home: await level(things.homeProject),
    chats: (listed.chats ?? []).map((chat) => chat.title).sort(),
    opensTeamChat: await opens(things.teamChat),
    opensHomeChat: await opens(things.homeChat),
    teamArtifact: (await readManifest('for-the-team', user))?.role ?? null,
    homeArtifact: (await readManifest('for-everybody', user))?.role ?? null,
    listed: (await listArtifacts(user)).items.map((item) => item.slug).sort(),
  }));
}

/** The reach of a member of the made team who is of the installation too. */
const ALL = {
  view: 'viewer',
  edit: 'editor',
  home: 'viewer',
  chats: ['Home notes', 'Team notes'],
  opensTeamChat: true,
  opensHomeChat: true,
  teamArtifact: 'reader',
  homeArtifact: 'reader',
  listed: ['for-everybody', 'for-the-team'],
};
const NONE = {
  view: null,
  edit: null,
  home: null,
  chats: [],
  opensTeamChat: false,
  opensHomeChat: false,
  teamArtifact: null,
  homeArtifact: null,
  listed: [],
};
/** Of the installation, in no made team. */
const HOME_ONLY = {
  ...NONE,
  home: 'viewer',
  chats: ['Home notes'],
  opensHomeChat: true,
  homeArtifact: 'reader',
  listed: ['for-everybody'],
};
/**
 * In the made team and in no role of the installation: what the principals of such an account resolve to. The chats are what the gate
 * then serves, and a person account is served none.
 */
const TEAM_ONLY = {
  ...ALL,
  home: null,
  chats: [],
  opensTeamChat: false,
  opensHomeChat: false,
  homeArtifact: null,
  listed: ['for-the-team'],
};
/** A guest in the made team: the link opens to them, and the list of what was shared is not on a guest's list. */
const GUEST_MEMBER = { ...TEAM_ONLY, opensTeamChat: true };

beforeAll(async () => {
  /* A query that names no person or team is refused, as an installation may set it. */
  process.env.VERA_OWNER_REFUSE = 'true';
  saved = {
    JWT_SECRET: process.env.JWT_SECRET,
    TENANT_ACCESS: process.env.TENANT_ACCESS,
    TENANT_ARTIFACTS_DIR: process.env.TENANT_ARTIFACTS_DIR,
  };
  artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'team-artifacts-'));
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
  process.env.TENANT_ARTIFACTS_DIR = artifacts;
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  models = createModels(mongoose);
  methods = require('~/models');
  /* A shared link waits for its lock's index, which a loaded machine may not have built by the first test. */
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  passport.use('jwt', require('~/strategies/jwtStrategy')());
  app = express();
  app.use(express.json());
  app.use(require('~/server/middleware/guestSession').guestGate);
  app.use('/api/share', require('../share'));
});

afterAll(async () => {
  delete process.env.VERA_OWNER_REFUSE;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(artifacts, { recursive: true, force: true });
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
  /* Emptied, not dropped: a dropped index builds again, and a shared link waits for the lock's. */
  await Promise.all(
    Object.values(mongoose.connection.collections).map((each) => each.deleteMany({})),
  );
  mockUsers.clear();
  await methods.seedDefaultRoles();
  await tenant('alpha', () => methods.ensureHomeTeam());
  await tenant('beta', () => methods.ensureHomeTeam());
  const home = (await models.VeraTeam.collection.findOne({ kind: 'home', tenantId: 'alpha' }))._id;
  teams = {
    home,
    made: await makeTeam('Rebase'),
    closed: await makeTeam('Gone'),
    foreign: await makeTeam('Elsewhere', 'beta'),
  };
  await models.VeraTeam.collection.updateOne(
    { _id: teams.closed },
    { $set: { closedAt: new Date() } },
  );
  people = {
    ada: await account('Ada', 'sales'),
    bea: await account('Bea'),
    lee: await account('Lee'),
    jo: await account('Jo'),
    cat: await account('Cat'),
    hal: await account('Hal'),
    boss: await account('Boss', 'ADMIN'),
    end: await account('End', 'USER', { accessEndedAt: new Date() }),
    exp: await account('Exp', 'USER', { guestExpiresAt: new Date(Date.now() - 1000) }),
    gil: await account('Gil', 'GUEST', { guestExpiresAt: new Date(Date.now() + 600_000) }),
    pat: await account('Pat', 'PERSON'),
    far: await account('Far', 'PERSON'),
    gus: await account('Gus', 'GUEST', { guestExpiresAt: new Date(Date.now() + 600_000) }),
  };
  for (const name of ['bea', 'lee', 'end', 'exp', 'pat', 'gus']) {
    await join(teams.made, people[name]);
  }
  await join(teams.closed, people.cat);
  /* A membership of an open team of another installation, filed here, and one of this team filed there. */
  await join(teams.foreign, people.far);
  await join(teams.made, people.far, 'beta');
  things = {
    viewProject: await project(people.ada, 'Read', teams.made, 'viewer'),
    editProject: await project(people.ada, 'Write', teams.made, 'editor'),
    homeProject: await project(people.ada, 'All', teams.home, 'viewer'),
    teamChat: await sharedChat(people.ada, 'Team notes', teams.made),
    homeChat: await sharedChat(people.ada, 'Home notes', teams.home),
  };
  /* The closed and the foreign team are granted the same things: nothing of it may open. */
  for (const teamId of [teams.closed, teams.foreign]) {
    await teamGrant(
      ResourceType.PROJECT,
      things.viewProject,
      teamId,
      1,
      AccessRoleIds.PROJECT_VIEWER,
    );
    await teamGrant(
      ResourceType.SHARED_LINK,
      things.teamChat._id,
      teamId,
      1,
      AccessRoleIds.SHARED_LINK_VIEWER,
    );
  }
  fs.rmSync(artifacts, { recursive: true, force: true });
  artifact('for-the-team', people.ada, {
    teams: [teams.made, teams.closed, teams.foreign].map(String),
  });
  artifact('for-everybody', people.ada, { teams: [String(teams.home)] });
});

describe('a thing shared with a team', () => {
  it.each([
    ['a member of the team', 'bea', ALL],
    ['an account of the installation in no made team', 'hal', HOME_ONLY],
    ['an administrator who is not a member', 'boss', HOME_ONLY],
    ['somebody in a closed team only', 'cat', HOME_ONLY],
    ['an account whose access ended', 'end', NONE],
    ['an account whose days ran out', 'exp', NONE],
    ['a guest', 'gil', NONE],
    ['what the principals of a person account in the team resolve to', 'pat', TEAM_ONLY],
    ['a guest who is a member of the team', 'gus', GUEST_MEMBER],
    ['somebody whose memberships cross installations', 'far', NONE],
  ])('reaches %s as far as that account is let', async (_who, name, expected) => {
    expect(await reach(people[name])).toEqual(expected);
  });

  it('stops at the next request for somebody who left, and starts for somebody who joined later', async () => {
    const { lee, jo } = people;
    expect(await reach(lee)).toEqual(ALL);
    expect(await reach(jo)).toEqual(HOME_ONLY);

    await models.VeraMembership.collection.deleteOne({ userId: lee._id });
    await join(teams.made, jo);

    expect(await reach(lee)).toEqual(HOME_ONLY);
    expect(await reach(jo)).toEqual(ALL);
  });

  it('gives nothing once the installation has no teams', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, teams: undefined });
    expect(await reach(people.bea)).toEqual(NONE);
  });

  it('counts as shared, so that a voice asks before writing there', async () => {
    await expect(
      tenant('alpha', () => isSharedChatProject(mongoose, things.viewProject)),
    ).resolves.toBe(true);
  });

  it('records that a member of the team opened the shared chat', async () => {
    const { bea } = people;
    await send(bea, 'get', `/api/share/${things.teamChat.shareId}`).expect(200);
    const { markSharedLinkSeen } = require('~/models');
    await Promise.all(markSharedLinkSeen.mock.results.map((result) => result.value));
    const { body } = await send(bea, 'get', '/api/share/with-me/chats');

    expect(body.chats.find((chat) => chat.title === 'Team notes').seen).toBe(true);
  });

  it('keeps being served only while its owner may share', async () => {
    const { bea, ada } = people;
    await models.User.updateOne({ _id: ada._id }, { $set: { email: 'gone@example.com' } });

    const { body } = await send(bea, 'get', '/api/share/with-me/chats');
    expect(body.chats).toEqual([]);
    await send(bea, 'get', `/api/share/${things.teamChat.shareId}`).expect(404);
  });

  it('computes a person account’s team, and refuses them the door to what it names', async () => {
    const { pat } = people;
    const principals = await as(pat, () => methods.getUserPrincipals({ userId: pat.id }));
    expect(principals.map((each) => each.principalType)).toEqual(['user', 'team']);
    for (const url of [`/api/share/${things.teamChat.shareId}`, '/api/share/with-me/chats']) {
      const { status, body } = await send(pat, 'get', url);
      expect([status, body.code]).toEqual([403, 'PERSON_FORBIDDEN']);
    }
  });

  it('is named with the team’s name in the list of who may see it', async () => {
    const { getResourcePermissions } = require('~/server/controllers/PermissionsController');
    const { ada } = people;
    const read = async (resourceType, resourceId) => {
      let body;
      await as(ada, () =>
        getResourcePermissions(
          { params: { resourceType, resourceId: String(resourceId) }, user: ada },
          { status: () => ({ json: (value) => (body = value) }) },
        ),
      );
      return body.principals.filter((each) => each.type === 'team').map((each) => each.name);
    };

    /* The closed team gives nothing, and another installation's team is not this one's to name. */
    await expect(read(ResourceType.PROJECT, things.viewProject)).resolves.toEqual(['Rebase']);
    await expect(read(ResourceType.PROJECT, things.homeProject)).resolves.toEqual(['Acme']);
    await expect(read(ResourceType.SHARED_LINK, things.teamChat._id)).resolves.toEqual(['Rebase']);
  });
});
