process.env.TENANT_ISOLATION_STRICT = 'true';
/**
 * LOR-708: a skill of the head's own skills feature is personal. A member without `skills.create` cannot
 * create one (403), a person with it can, and nobody but its author resolves it: not in the list, not by id, not by name, not an
 * administrator, not a person it was shared with through the ACL, not the public.
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { tenantStorage } = require('@librechat/data-schemas');
const {
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
} = require('librechat-data-provider');

const TEST_TENANT = 'tenant-skills-personal';

jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn().mockResolvedValue({}),
  getAppConfig: jest.fn().mockResolvedValue({
    fileStrategy: 'local',
    paths: { uploads: '/tmp/uploads', images: '/tmp/images' },
  }),
}));

jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {
    fileStrategy: 'local',
    paths: { uploads: '/tmp/uploads', images: '/tmp/images' },
  };
  next();
});

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn().mockReturnValue({
    saveBuffer: jest.fn().mockResolvedValue('/uploads/test/file.txt'),
    getDownloadStream: jest.fn().mockResolvedValue({
      pipe: jest.fn(),
      on: jest.fn(),
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from('test content');
      },
    }),
  }),
}));

jest.mock('~/server/utils/getFileStrategy', () => ({
  getFileStrategy: jest.fn().mockReturnValue('local'),
}));

jest.mock('~/models', () => {
  const mongoose = require('mongoose');
  const { createMethods } = require('@librechat/data-schemas');
  const methods = createMethods(mongoose, {
    removeAllPermissions: async ({ resourceType, resourceId }) => {
      const AclEntry = mongoose.models.AclEntry;
      if (AclEntry) {
        await AclEntry.deleteMany({ resourceType, resourceId });
      }
    },
  });
  return {
    ...methods,
    getRoleByName: jest.fn(),
  };
});

jest.mock('~/server/middleware', () => {
  const actual = jest.requireActual('~/server/middleware');
  const { tenantStorage } = require('@librechat/data-schemas');

  return {
    requireJwtAuth: (req, _res, next) => {
      const tenantId = req.tenantId ?? req.user?.tenantId;
      if (!tenantId) {
        next();
        return;
      }
      tenantStorage.run({ tenantId }, async () => next());
    },
    canAccessSkillResource: actual.canAccessSkillResource,
  };
});

let app;
let mongoServer;
let Skill;
let SkillFile;
let AclEntry;
let AccessRole;
let User;
let testUsers;
let testRoles;
let currentTestUser;
let currentRequestTenantId;

function setTestUser(user) {
  currentTestUser = user;
}

function toRequestUser(user) {
  const raw = user.toObject ? user.toObject() : user;
  return {
    ...raw,
    id: user._id.toString(),
    _id: user._id,
    name: user.name,
    role: user.role,
    tenantId: user.tenantId,
  };
}

async function runInTenant(fn) {
  return tenantStorage.run({ tenantId: TEST_TENANT }, fn);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  const dbModels = require('~/db/models');
  Skill = dbModels.Skill;
  SkillFile = dbModels.SkillFile;
  AclEntry = dbModels.AclEntry;
  AccessRole = dbModels.AccessRole;
  User = dbModels.User;

  await runInTenant(setupTestData);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (currentRequestTenantId) {
      req.tenantId = currentRequestTenantId;
    }
    if (currentTestUser) {
      req.user = toRequestUser(currentTestUser);
    }
    next();
  });

  currentTestUser = testUsers.owner;
  app.use('/api/skills', require('./skills'));
});

afterEach(async () => {
  await runInTenant(async () => {
    await Skill.deleteMany({});
    await SkillFile.deleteMany({});
    await AclEntry.deleteMany({});
  });
  currentTestUser = testUsers.owner;
  currentRequestTenantId = undefined;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  delete process.env.TENANT_ISOLATION_STRICT;
  jest.clearAllMocks();
});

const ACCESS = {
  owner: 'personal-owner@example.com',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [
    { name: 'boss', admin: true, members: ['personal-boss@example.com'], grants: [] },
    {
      name: 'writers',
      members: ['personal-wren@example.com'],
      grants: ['skills.create'],
      voices: ['*'],
      connectors: ['*'],
    },
  ],
};

async function setupTestData() {
  const bits = {
    [AccessRoleIds.SKILL_OWNER]:
      PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
    [AccessRoleIds.SKILL_VIEWER]: PermissionBits.VIEW,
  };
  testRoles = {};
  for (const [accessRoleId, permBits] of Object.entries(bits)) {
    testRoles[accessRoleId] = await AccessRole.create({
      accessRoleId,
      name: accessRoleId,
      resourceType: ResourceType.SKILL,
      permBits,
      tenantId: TEST_TENANT,
    });
  }
  const person = (name, email) =>
    User.create({ name, email, role: SystemRoles.USER, tenantId: TEST_TENANT });
  testUsers = {
    owner: await person('Owner', ACCESS.owner),
    boss: await person('Boss', 'personal-boss@example.com'),
    wren: await person('Wren', 'personal-wren@example.com'),
    member: await person('Member', 'personal-member@example.com'),
  };

  // The role's own bits say yes to everyone: only the capability and the author rule can be what refuses.
  const { getRoleByName } = require('~/models');
  getRoleByName.mockImplementation((roleName) =>
    roleName === SystemRoles.USER || roleName === SystemRoles.ADMIN
      ? { permissions: { SKILLS: { USE: true, CREATE: true, SHARE: true, SHARE_PUBLIC: true } } }
      : null,
  );
}

const draft = (overrides = {}) => ({
  name: 'wrens-checklist',
  description: 'Use when Wren prepares a quote for a client and needs her own checklist.',
  body: '# Checklist',
  ...overrides,
});

const as = (user) => setTestUser(testUsers[user]);

/** The skill is Wren's; `shared` is what the ACL alone would give another person. */
async function wrenWritesOne() {
  as('wren');
  const created = await request(app).post('/api/skills').send(draft());
  expect(created.status).toBe(201);
  return created.body._id;
}

const names = (res) => res.body.skills.map((s) => s.name);
/** Another person never gets the skill: the ACL answers 403 for one it never granted, the author rule 404 for one it did. */
const refused = (res) => expect([403, 404]).toContain(res.status);

describe('personal skills with several users (LOR-708)', () => {
  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('refuses creating a skill to a person whose role does not hold skills.create, by every route that writes one', async () => {
    as('member');
    const created = await request(app).post('/api/skills').send(draft());
    expect(created.status).toBe(403);
    expect(created.body).toEqual({ code: 'CAPABILITY_NOT_GRANTED', capability: 'skills.create' });
    const imported = await request(app)
      .post('/api/skills/import')
      .attach('file', Buffer.from('# A skill'), {
        filename: 'a-skill.md',
        contentType: 'text/markdown',
      });
    expect(imported.status).toBe(403);
    expect(await runInTenant(async () => Skill.countDocuments({}))).toBe(0);
  });

  it('lets a role that grants it, the owner and the admin role create one', async () => {
    for (const [who, name] of [
      ['wren', 'wren-skill'],
      ['owner', 'owner-skill'],
      ['boss', 'boss-skill'],
    ]) {
      as(who);
      expect((await request(app).post('/api/skills').send(draft({ name }))).status).toBe(201);
    }
  });

  it('keeps a personal skill to its author: not listed, not readable by id, not editable, not deletable by anyone else', async () => {
    const id = await wrenWritesOne();
    as('wren');
    expect(names(await request(app).get('/api/skills'))).toEqual(['wrens-checklist']);
    expect((await request(app).get(`/api/skills/${id}`)).status).toBe(200);

    for (const who of ['member', 'boss', 'owner']) {
      as(who);
      expect(names(await request(app).get('/api/skills'))).toEqual([]);
      refused(await request(app).get(`/api/skills/${id}`));
      refused(await request(app).get(`/api/skills/${id}/files`));
      refused(await request(app).patch(`/api/skills/${id}`).send({ body: 'mine now' }));
      refused(await request(app).delete(`/api/skills/${id}`));
    }
    expect((await runInTenant(async () => Skill.findById(id).lean())).body).toBe('# Checklist');
  });

  it('does not widen it when the ACL shares it with a person or makes it public', async () => {
    const id = await wrenWritesOne();
    await runInTenant(async () => {
      for (const principal of [
        {
          principalType: PrincipalType.USER,
          principalModel: PrincipalModel.USER,
          principalId: testUsers.member._id,
        },
        { principalType: PrincipalType.PUBLIC },
      ]) {
        await AclEntry.create({
          ...principal,
          resourceType: ResourceType.SKILL,
          resourceId: id,
          permBits: PermissionBits.VIEW,
          roleId: testRoles[AccessRoleIds.SKILL_VIEWER]._id,
          grantedBy: testUsers.wren._id,
          tenantId: TEST_TENANT,
        });
      }
    });
    as('member');
    expect(names(await request(app).get('/api/skills'))).toEqual([]);
    expect((await request(app).get(`/api/skills/${id}`)).status).toBe(404);
    as('boss');
    expect(names(await request(app).get('/api/skills'))).toEqual([]);
  });

  it('does not resolve a personal skill for another person, by name or into a voice, and gives the author theirs in any voice', async () => {
    const id = await wrenWritesOne();
    // Shared through the ACL: the skill an agent allowlist or a model could name.
    await runInTenant(() =>
      AclEntry.create({
        principalType: PrincipalType.USER,
        principalModel: PrincipalModel.USER,
        principalId: testUsers.member._id,
        resourceType: ResourceType.SKILL,
        resourceId: id,
        permBits: PermissionBits.VIEW,
        roleId: testRoles[AccessRoleIds.SKILL_VIEWER]._id,
        grantedBy: testUsers.wren._id,
        tenantId: TEST_TENANT,
      }),
    );
    const {
      withDeploymentSkillIds,
      getSkillDbMethods,
    } = require('~/server/services/Endpoints/agents/skillDeps');
    const { resolveAgentScopedSkillIds } = require('@librechat/api');
    const acl = [new mongoose.Types.ObjectId(id)];
    const voice = { id: 'agent_voice', skills: [], skills_enabled: true, skills_scope: 'selected' };
    const resolve = async (who) => {
      const user = testUsers[who];
      const accessible = await runInTenant(() => withDeploymentSkillIds(acl, user));
      const scoped = resolveAgentScopedSkillIds({
        agent: voice,
        accessibleSkillIds: accessible,
        skillsCapabilityEnabled: true,
        ephemeralSkillsToggle: false,
      });
      const byName = await runInTenant(() =>
        getSkillDbMethods().getSkillByName('wrens-checklist', accessible),
      );
      return { accessible: accessible.map(String), scoped: scoped.map(String), byName };
    };

    const member = await resolve('member');
    expect(member.accessible).toEqual([]);
    expect(member.scoped).toEqual([]);
    expect(member.byName).toBeNull();

    const wren = await resolve('wren');
    expect(wren.accessible).toEqual([id]);
    expect(wren.scoped).toEqual([id]);
    expect(wren.byName?.name).toBe('wrens-checklist');
  });
});

describe('a personal skill and the names of the built in, team and learned skills (LOR-727)', () => {
  const {
    DeploymentSkillRegistry,
    getDeploymentSkillRegistry,
    setDeploymentSkillRegistry,
  } = require('@librechat/api');
  const original = getDeploymentSkillRegistry();
  const deployed = (name, meta) => ({
    _id: new mongoose.Types.ObjectId(),
    name,
    sourceMetadata: { deployment: true, directory: name, ...meta },
    files: [],
  });

  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    setDeploymentSkillRegistry(
      new DeploymentSkillRegistry(null, [
        deployed('using-memory', { root: 'shared' }),
        deployed('weekly-report', { root: 'team' }),
        deployed('owner-habit', { root: 'skills', ownerOnly: true }),
      ]),
    );
  });
  afterEach(() => {
    setDeploymentSkillRegistry(original);
    delete process.env.TENANT_ACCESS;
  });

  it('refuses a name a product or team skill has, with the reason, and writes nothing', async () => {
    as('wren');
    for (const name of ['using-memory', 'weekly-report']) {
      const res = await request(app).post('/api/skills').send(draft({ name }));
      expect(res.status).toBe(400);
      expect(res.body.issues[0]).toMatchObject({ field: 'name', code: 'NAME_TAKEN' });
    }
    expect(await runInTenant(async () => Skill.countDocuments({}))).toBe(0);
  });

  it('refuses renaming one of her own skills to such a name, and lets an ordinary rename through', async () => {
    const id = await wrenWritesOne();
    const current = await runInTenant(async () => Skill.findById(id).lean());
    const rename = (name) =>
      request(app).patch(`/api/skills/${id}`).send({ name, expectedVersion: current.version });
    expect((await rename('weekly-report')).status).toBe(400);
    expect((await rename('wrens-other-checklist')).status).toBe(200);
  });

  it('leaves the owner’s learned skills’ names free for another person, who never sees them', async () => {
    as('wren');
    expect(
      (
        await request(app)
          .post('/api/skills')
          .send(draft({ name: 'owner-habit' }))
      ).status,
    ).toBe(201);
  });
});

describe('personal skills over the skills service’s library (LOR-920)', () => {
  const answer = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  });
  const realFetch = global.fetch;
  let fetchMock;
  /** What the service says about the person's database skills; `list` is its answer to `GET /v1/library/skills`. */
  let copyComplete;

  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    // wired to the service the way a rendered head is: its address, the bearer, the people directory the head reads, the identity key
    process.env.TENANT_SKILLS_URL = 'http://127.0.0.1:8330';
    process.env.SKILLS_API_KEY = 'service-bearer';
    process.env.DEPLOYMENT_SKILLS_PEOPLE_DIR = '/people';
    process.env.ASSISTANT_IDENTITY_KEY = 'i'.repeat(48);
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat', agent_b: 'work' });
    copyComplete = false;
    fetchMock = jest.fn(async (url, init) => {
      const { pathname } = new URL(url);
      if (init.method === 'GET' && pathname === '/v1/library/skills') {
        return answer(200, { skills: [], databaseCopy: { complete: copyComplete } });
      }
      if (init.method === 'GET') {
        return answer(404, { ok: false, code: 'not_found', message: 'no such skill' });
      }
      return answer(200, { ok: true, action: 'create' });
    });
    global.fetch = fetchMock;
  });
  afterEach(() => {
    global.fetch = realFetch;
    for (const name of [
      'TENANT_ACCESS',
      'TENANT_SKILLS_URL',
      'SKILLS_API_KEY',
      'DEPLOYMENT_SKILLS_PEOPLE_DIR',
      'ASSISTANT_IDENTITY_KEY',
      'TENANT_VOICE_AGENTS',
    ]) {
      delete process.env[name];
    }
  });

  const writes = () => fetchMock.mock.calls.filter(([, init]) => init.method === 'PUT');
  const claimsOf = (init) =>
    JSON.parse(
      Buffer.from(init.headers['x-assistant-identity'].split('.')[1], 'base64url').toString(),
    );

  it('creates a skill in the library as the signed-in person, for every voice, and writes nothing to the database', async () => {
    as('wren');
    const res = await request(app)
      .post('/api/skills')
      .send({ ...draft(), author: 'someone-else', person: 'someone-else' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'wrens-checklist', author: String(testUsers.wren._id) });

    expect(writes()).toHaveLength(1);
    const [url, init] = writes()[0];
    expect(url).toBe('http://127.0.0.1:8330/v1/library/skills/wrens-checklist');
    expect(init.headers.authorization).toBe('Bearer service-bearer');
    expect(claimsOf(init)).toMatchObject({
      uid: String(testUsers.wren._id),
      email: 'personal-wren@example.com',
      aud: 'skills',
    });
    expect(JSON.parse(init.body)).toMatchObject({
      description: draft().description,
      body: '# Checklist',
      audience: { voices: ['chat', 'work'], agents: false },
      origin: 'authored',
    });
    expect(await runInTenant(async () => Skill.countDocuments({}))).toBe(0);
  });

  it('keeps the capability: a role without skills.create never reaches the service', async () => {
    as('member');
    expect((await request(app).post('/api/skills').send(draft())).status).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/skills/import')
          .attach('file', Buffer.from('# A skill'), 'a-skill.md')
      ).status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('imports a .md file and a zip with references into the library, and refuses another file type with a sentence', async () => {
    as('wren');
    const text = (name) => `---\nname: ${name}\ndescription: ${draft().description}\n---\n\nbody`;
    const md = await request(app)
      .post('/api/skills/import')
      .attach('file', Buffer.from(text('from-markdown')), 'from-markdown.md');
    expect(md.status).toBe(201);

    const JSZip = require('jszip');
    const zip = new JSZip();
    zip.file('SKILL.md', text('from-zip'));
    zip.file('references/notes.md', '# Notes');
    const archive = await request(app)
      .post('/api/skills/import')
      .attach('file', await zip.generateAsync({ type: 'nodebuffer' }), 'from-zip.zip');
    expect(archive.status).toBe(201);

    const sent = writes().map(([url, init]) => [url.split('/').pop(), JSON.parse(init.body)]);
    expect(sent.map(([name]) => name)).toEqual(['from-markdown', 'from-zip']);
    expect(sent[1][1].references).toEqual([{ name: 'notes.md', content: '# Notes' }]);

    const other = await request(app)
      .post('/api/skills/import')
      .attach('file', Buffer.from('plain'), 'notes.txt');
    expect(other.status).toBe(400);
    expect(other.body.error).toBe('Only .md, .zip, and .skill files are allowed');
    expect(writes()).toHaveLength(2);
    expect(await runInTenant(async () => Skill.countDocuments({}))).toBe(0);
  });

  it('keeps reading a person’s database skills until the service says they are copied, then reads them no more', async () => {
    // written before the library was wired: the database holds a skill of Wren and one of the boss
    delete process.env.TENANT_SKILLS_URL;
    const wrenId = await wrenWritesOne();
    as('boss');
    const bossId = (
      await request(app)
        .post('/api/skills')
        .send(draft({ name: 'boss-skill' }))
    ).body._id;
    process.env.TENANT_SKILLS_URL = 'http://127.0.0.1:8330';

    as('wren');
    expect(names(await request(app).get('/api/skills'))).toEqual(['wrens-checklist']);
    expect((await request(app).get(`/api/skills/${wrenId}`)).status).toBe(200);

    copyComplete = true;
    as('boss');
    expect(names(await request(app).get('/api/skills'))).toEqual([]);
    expect((await request(app).get(`/api/skills/${bossId}`)).status).toBe(404);
    expect(
      (await request(app).patch(`/api/skills/${bossId}`).send({ expectedVersion: 1, body: 'x' }))
        .status,
    ).toBe(404);
    expect((await request(app).delete(`/api/skills/${bossId}`)).status).toBe(404);
    expect((await runInTenant(async () => Skill.findById(bossId).lean())).body).toBe('# Checklist');
    // the service was asked for the boss, as the boss
    const asked = fetchMock.mock.calls
      .filter(([, init]) => init.method === 'GET')
      .map(([, init]) => claimsOf(init).email);
    expect(asked).toContain('personal-boss@example.com');
  });

  it('is exactly the database page when the service is not wired, with the tenant layer on', async () => {
    delete process.env.TENANT_SKILLS_URL;
    as('wren');
    const id = await wrenWritesOne();
    expect(names(await request(app).get('/api/skills'))).toEqual(['wrens-checklist']);
    expect((await request(app).get(`/api/skills/${id}`)).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
