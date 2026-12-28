/**
 * Every door to an agent of a person's own, walked through the head's real routers over a real database.
 *
 * The rule of the table: to anybody but the person (a stranger, an administrator, the sync account) and to a program's key,
 * the person's own included, a door answers for that agent exactly as for an id that does not exist, and changes nothing.
 * The person gets in where a row says `open` and is refused where it says `closed`: no route writes their agent.
 *
 * A route of these routers that names an agent and has no row fails the last block, as does code that reaches the agent
 * collection past its model, where the door is (`ownAgentDoor.ts`).
 */
process.env.VERA_OWN_AGENTS = 'true';
process.env.TENANT_ACCESS = JSON.stringify({
  owner: 'boss@example.com',
  agents: 'personal',
  member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['agents'] },
  roles: [{ name: 'admin', admin: true, members: ['admin@example.com', 'sync@example.com'] }],
});

const mockActors = new Map();
const mockSignIn = (req, res, next) => {
  const actor = mockActors.get(req.get('x-actor'));
  /* A person object of this request's own, as the sign-in makes one. */
  req.user = { ...actor.user };
  const { tenantContextMiddleware } = require('@librechat/api');
  if (!actor.apiKeyId) {
    return tenantContextMiddleware(req, res, next);
  }
  req.apiKeyId = actor.apiKeyId;
  /* A key reaches a door only through a chain that loads the configuration first, as `/v1` does. */
  return tenantContextMiddleware(req, res, () =>
    require('~/server/middleware').configMiddleware(req, res, next),
  );
};

jest.mock('~/server/middleware/requireJwtAuth', () =>
  Object.assign((req, res, next) => mockSignIn(req, res, next), {
    requireRumProxyAuth: (_req, _res, next) => next(),
    requireTermsAcceptance: (_req, _res, next) => next(),
    requireTermsAcceptanceOnRead: (_req, _res, next) => next(),
  }),
);
jest.mock('~/server/routes/agents/middleware', () => ({
  ...jest.requireActual('~/server/routes/agents/middleware'),
  requireAgentManagementAuth: (req, res, next) => mockSignIn(req, res, next),
}));
/* The ban list is not what is walked here. */
jest.mock('~/server/middleware/checkBan', () => (_req, _res, next) => next());
/* What a run would do past the doors. */
jest.mock('~/server/middleware/buildEndpointOption', () => (_req, _res, next) => next());
jest.mock('~/server/controllers/agents/request', () => (_req, res) => res.json({ ran: true }));
jest.mock('~/server/controllers/agents/resume', () => (_req, res) => res.json({ ran: true }));
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/title', () => jest.fn());
jest.mock('~/server/services/initiative/timezone', () => ({
  rememberLocale: (_req, _res, next) => next(),
}));

/* The installation's configuration, one object for every request, as the head caches it. */
const mockInstallation = {
  modelSpecs: {
    enforce: false,
    prioritize: true,
    list: [
      {
        name: 'chat',
        label: 'Vera',
        softDefault: true,
        preset: { endpoint: 'agents', agent_id: 'agent_first' },
      },
    ],
  },
  endpoints: { agents: { capabilities: [] } },
  interfaceConfig: {},
};
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  getAppConfig: jest.fn(async () => mockInstallation),
  getCachedTools: jest.fn().mockResolvedValue({}),
}));
jest.mock('~/server/services/Config/app', () => ({
  ...jest.requireActual('~/server/services/Config/app'),
  getAppConfig: jest.fn(async () => mockInstallation),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, tenantStorage } = require('@librechat/data-schemas');
const { ResourceType, PrincipalType, AccessRoleIds } = require('librechat-data-provider');

const INSTRUCTIONS = 'Keep the quarterly numbers secret.';
const NAME = 'Ledger';

let mongo;
let db;
let ownAgents;
let tenantOwnAgents;
let app;
let routers;
let mine;
let first;
const people = {};

const newId = () => String(new mongoose.Types.ObjectId());
const inContext = (user, work) => tenantStorage.run({ userId: user.id }, async () => work());

async function person(name, email, role) {
  const stored = await mongoose.models.User.create({ email, role, name });
  const user = { id: String(stored._id), _id: stored._id, email, role, name };
  people[name] = user;
  mockActors.set(name, { user });
  return user;
}

/** A saved agent of `user`'s: its record, and the document the head writes from it. */
async function makeAgent(user, name) {
  const draft = await db.replacePersonAgentDraft(user.id, {
    name,
    description: 'Mine',
    look: {},
    answer: {},
    instructions: INSTRUCTIONS,
    model: null,
    connectors: [],
  });
  const record = await db.publishPersonAgentDraft(user.id, draft, draft);
  await ownAgents.writeDocument(user, record, first);
  const id = `agent_own_${record.id}`;
  const document = await inContext(user, () => db.getAgent({ id }));
  return { id, record, voice: `own-${record.id}`, _id: String(document._id) };
}

/** Everything that is stored of an agent, grants included, however it is asked. */
async function stored({ _id }) {
  const oid = new mongoose.Types.ObjectId(_id);
  const [document, grants, actions] = await Promise.all([
    mongoose.connection.db.collection('agents').findOne({ _id: oid }),
    mongoose.models.AclEntry.find({ resourceId: oid }).lean(),
    mongoose.models.Action.countDocuments({}),
  ]);
  return JSON.stringify({ document, grants, actions });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  Object.assign(mongoose.models, createModels(mongoose));
  db = require('~/models');
  await db.seedDefaultRoles();
  await db.seedSystemGrants();
  ownAgents = require('~/server/services/ownAgents');
  tenantOwnAgents = require('~/server/services/tenantOwnAgents');

  const sync = await person('sync', 'sync@example.com', 'ADMIN');
  await person('admin', 'admin@example.com', 'ADMIN');
  const owner = await person('owner', 'owner@example.com', 'USER');
  await person('stranger', 'stranger@example.com', 'USER');
  mockActors.set('key', { user: owner, apiKeyId: 'key-of-the-owner' });

  first = await db.createAgent({
    id: 'agent_first',
    name: 'Vera',
    author: sync.id,
    provider: 'anthropic',
    model: 'claude-test',
  });
  await inContext(sync, () =>
    require('~/server/services/PermissionService').grantPermission({
      principalType: PrincipalType.PUBLIC,
      resourceType: ResourceType.AGENT,
      resourceId: first._id,
      accessRoleId: AccessRoleIds.AGENT_VIEWER,
      grantedBy: sync.id,
    }),
  );
  mine = await makeAgent(owner, NAME);

  const { configMiddleware, canAccessAgentResource } = require('~/server/middleware');
  const { verifyAgentUploadPermission } = require('@librechat/api');
  const { checkAgentPermission } = require('~/server/routes/agents/middleware');
  const FavoritesController = require('~/server/controllers/FavoritesController');
  routers = {
    agents: require('~/server/routes/agents/v1').v1,
    avatar: require('~/server/routes/agents/v1').avatar,
    management: require('~/server/routes/agents/management'),
    permissions: require('~/server/routes/accessPermissions'),
    projects: require('~/server/routes/projects'),
  };

  app = express();
  app.use(express.json());
  app.use('/chat', mockSignIn, configMiddleware, require('~/server/routes/agents/chat'));
  app.use('/agents', mockSignIn, routers.agents);
  app.use('/avatar', mockSignIn, configMiddleware, routers.avatar);
  app.use('/management', routers.management);
  app.use('/permissions', routers.permissions);
  app.use('/projects', routers.projects);
  /* The configuration the client reads. */
  app.use('/config', mockSignIn, require('~/server/routes/config'));
  app.use('/files', mockSignIn, configMiddleware, require('~/server/routes/files/files'));
  /* What the two upload routes ask before they read a file. */
  app.post('/upload/:id', mockSignIn, configMiddleware, async (req, res) => {
    const denied = await verifyAgentUploadPermission({
      req,
      res,
      metadata: { agent_id: req.params.id },
      getAgent: db.getAgent,
      checkPermission: require('~/server/services/PermissionService').checkPermission,
      hasUploadBypass: async () => req.user.role === 'ADMIN',
    });
    return denied ? undefined : res.json({ allowed: true });
  });
  /* The chain in front of the OpenAI and Responses APIs, after the key or token is checked. */
  app.post('/api-door', mockSignIn, configMiddleware, checkAgentPermission, (_req, res) =>
    res.json({ ran: true }),
  );
  app.get('/specs', mockSignIn, configMiddleware, (req, res) =>
    res.json(
      require('~/server/services/tenantVoices').filterModelSpecs(req.user, req.config.modelSpecs)
        .list,
    ),
  );
  app.post('/favorites', mockSignIn, FavoritesController.updateFavoritesController);
  app.get('/favorites', mockSignIn, FavoritesController.getFavoritesController);
  app.get(
    '/agent-file/:id',
    mockSignIn,
    canAccessAgentResource({ requiredPermission: 1 }),
    (_req, res) => res.json({ open: true }),
  );
}, 300_000);

afterAll(async () => {
  delete process.env.VERA_OWN_AGENTS;
  delete process.env.TENANT_ACCESS;
  await mongoose.disconnect();
  await mongo?.stop();
});

const as = (actor) => {
  const send = (method, url, body) => {
    const sent = request(app)
      [method](url)
      .set('x-actor', actor)
      .set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0');
    return body === undefined ? sent : sent.send(body);
  };
  return {
    get: (url) => send('get', url),
    post: (url, body = {}) => send('post', url, body),
    put: (url, body) => send('put', url, body),
    patch: (url, body) => send('patch', url, body),
    remove: (url, body) => send('delete', url, body),
  };
};

const turn = (body) => ({
  endpoint: 'agents',
  text: 'hello',
  conversationId: 'new',
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  messageId: 'aaaaaaaa-0000-4000-8000-000000000000',
  ...body,
});

/*
 * One door a row. `ask(actor, agent)` walks it for `{ id, voice, _id }`; `route` is the router's path it covers; `owner` is
 * what the person themself meets: the status, and for a list what it must hold.
 */
const DOORS = [
  {
    door: 'chat: a new turn, an edit or a regeneration',
    ask: (who, { id }) => who.post('/chat/agents', turn({ agent_id: id })),
    owner: 200,
  },
  {
    door: 'chat: by the spec name alone',
    ask: (who, { voice }) =>
      who.post('/chat/agents', turn({ agent_id: 'agent_first', spec: voice })),
    owner: 200,
  },
  {
    door: 'chat: an added conversation',
    ask: (who, { id }) =>
      who.post(
        '/chat/agents',
        turn({ agent_id: 'agent_first', addedConvo: { endpoint: 'agents', agent_id: id } }),
      ),
    owner: 200,
  },
  {
    door: 'chat: resume after an approval',
    ask: (who, { id }) => who.post('/chat/resume', turn({ agent_id: id })),
    owner: 200,
  },
  {
    door: 'OpenAI and Responses APIs',
    ask: (who, { id }) => who.post('/api-door', { model: id }),
    /* Found, and judged by the grant for remote access, which viewing alone does not give. */
    owner: 403,
  },
  {
    door: 'a route that asks for the grant to view',
    ask: (who, { id }) => who.get(`/agent-file/${id}`),
    owner: 200,
  },
  {
    door: 'read an agent',
    route: 'agents GET /:id',
    ask: (who, { id }) => who.get(`/agents/${id}`),
    owner: 200,
  },
  {
    door: 'read it expanded',
    route: 'agents GET /:id/expanded',
    ask: (who, { id }) => who.get(`/agents/${id}/expanded`),
    owner: 403,
  },
  {
    door: 'read its versions',
    route: 'agents GET /:id/versions',
    ask: (who, { id }) => who.get(`/agents/${id}/versions`),
    owner: 403,
  },
  {
    door: 'update',
    write: true,
    route: 'agents PATCH /:id',
    ask: (who, { id }) => who.patch(`/agents/${id}`, { instructions: 'rewritten' }),
    owner: 403,
  },
  {
    door: 'duplicate',
    write: true,
    route: 'agents POST /:id/duplicate',
    ask: (who, { id }) => who.post(`/agents/${id}/duplicate`),
    owner: 403,
  },
  {
    door: 'delete',
    write: true,
    route: 'agents DELETE /:id',
    ask: (who, { id }) => who.remove(`/agents/${id}`),
    owner: 403,
  },
  {
    door: 'revert',
    write: true,
    route: 'agents POST /:id/revert',
    ask: (who, { id }) => who.post(`/agents/${id}/revert`, { version_index: 0 }),
    owner: 403,
  },
  {
    door: 'avatar',
    write: true,
    route: 'avatar POST /:agent_id/avatar/',
    ask: (who, { id }) => who.post(`/avatar/${id}/avatar/`),
    owner: 403,
  },
  {
    door: 'add an action',
    write: true,
    route: 'agents POST /actions/:agent_id',
    ask: (who, { id }) =>
      who.post(`/agents/actions/${id}`, {
        functions: [{ type: 'function', function: { name: 'x', parameters: {} } }],
        metadata: { domain: 'https://example.com', auth: { type: 'none' } },
      }),
    owner: 403,
  },
  {
    door: 'remove an action',
    write: true,
    route: 'agents DELETE /actions/:agent_id/:action_id',
    ask: (who, { id }) => who.remove(`/agents/actions/${id}/action-1`),
    owner: 403,
  },
  {
    door: 'list its outside channels',
    route: 'agents USE /:agentId/channels',
    ask: (who, { id }) => who.get(`/agents/${id}/channels`),
    owner: 403,
  },
  {
    door: 'bind an outside channel to it',
    write: true,
    route: 'agents USE /:agentId/channels',
    ask: (who, { id }) => who.post(`/agents/${id}/channels`, { provider: 'slack', name: 'x' }),
    owner: 403,
  },
  {
    door: 'management API: read',
    route: 'management GET /:id',
    ask: (who, { id }) => who.get(`/management/${id}`),
    /* Found, and judged by the grant to change it, which viewing alone does not give. */
    owner: 403,
  },
  {
    door: 'management API: update',
    write: true,
    route: 'management PATCH /:id',
    ask: (who, { id }) => who.patch(`/management/${id}`, { instructions: 'rewritten' }),
    owner: 403,
  },
  {
    door: 'management API: delete',
    write: true,
    route: 'management DELETE /:id',
    ask: (who, { id }) => who.remove(`/management/${id}`),
    owner: 403,
  },
  {
    door: 'management API: list files',
    route: 'management GET /:id/files',
    ask: (who, { id }) => who.get(`/management/${id}/files`),
    owner: 403,
  },
  {
    door: 'management API: upload a file',
    write: true,
    route: 'management POST /:id/files',
    ask: (who, { id }) => who.post(`/management/${id}/files`),
    owner: 403,
  },
  {
    door: 'management API: remove a file',
    write: true,
    route: 'management DELETE /:id/files/:fileId',
    ask: (who, { id }) => who.remove(`/management/${id}/files/file-1`),
    owner: 403,
  },
  {
    door: 'list the files of an agent',
    ask: (who, { id }) => who.get(`/files/agent/${id}`),
    owner: 200,
  },
  {
    door: 'upload a file onto an agent',
    write: true,
    ask: (who, { id }) => who.post(`/upload/${id}`),
    owner: 403,
  },
  {
    door: 'remove the files of an agent',
    write: true,
    ask: (who, { id }) =>
      who.remove('/files', {
        agent_id: id,
        tool_resource: 'context',
        files: [{ file_id: '11111111-1111-4111-8111-111111111111', filepath: '/uploads/x' }],
      }),
    owner: 403,
  },
  {
    door: 'read its permissions',
    route: 'permissions GET /:resourceType/:resourceId',
    ask: (who, { _id }) => who.get(`/permissions/agent/${_id}`),
    owner: 403,
  },
  {
    door: 'share it',
    write: true,
    route: 'permissions PUT /:resourceType/:resourceId',
    ask: (who, { _id }) =>
      who.put(`/permissions/agent/${_id}`, { updated: [], removed: [], public: true }),
    owner: 403,
  },
  {
    door: 'share it for remote use',
    write: true,
    ask: (who, { _id }) =>
      who.put(`/permissions/remoteAgent/${_id}`, { updated: [], removed: [], public: true }),
    owner: 403,
  },
  {
    door: 'the permissions a person holds on it',
    route: 'permissions GET /:resourceType/:resourceId/effective',
    ask: (who, { _id }) => who.get(`/permissions/agent/${_id}/effective`),
    owner: 200,
    /* A session's route that reads the asker's own grants and no agent: the person's own key is them. */
    others: ['stranger', 'admin', 'sync'],
  },
  {
    door: 'bind a new project to its voice',
    route: 'projects POST /',
    ask: (who, { voice }) => who.post('/projects', { name: `Project ${newId()}`, voice }),
    owner: 201,
  },
];

const OTHERS = ['stranger', 'admin', 'sync', 'key'];

/** The answer with the ids asked for taken out, so that two asks can be told apart only by what they say. */
const answer = (response, { id, voice, _id }) => ({
  status: response.status,
  body: JSON.stringify(response.body)
    .split(id)
    .join('<id>')
    .split(voice)
    .join('<voice>')
    .split(_id)
    .join('<_id>')
    .replace(/"(_id|id|createdAt|updatedAt)":"[^"<]*"/g, '"$1":"<made>"')
    .replace(/Project [0-9a-f]{24}/g, 'Project'),
});

const nobody = () => {
  const record = newId();
  return { id: `agent_own_${record}`, voice: `own-${record}`, _id: newId() };
};

describe.each(DOORS)('$door', ({ ask, owner, others = OTHERS }) => {
  test.each(others)(
    'answers %s as for an agent that does not exist, and changes nothing',
    async (actor) => {
      const before = await stored(mine);
      const there = await ask(as(actor), mine);
      const missing = nobody();
      const none = await ask(as(actor), missing);
      expect(answer(there, mine)).toEqual(answer(none, missing));
      expect(there.text).not.toContain(INSTRUCTIONS);
      expect(there.text).not.toContain(NAME);
      expect(await stored(mine)).toBe(before);
    },
  );

  test(`answers the person with ${owner}, and changes nothing of the agent`, async () => {
    const before = await stored(mine);
    const response = await ask(as('owner'), mine);
    expect(response.status).toBe(owner);
    expect(await stored(mine)).toBe(before);
  });
});

describe('the doors that are lists', () => {
  const listed = async (actor) => {
    const [agents, specs, management, client] = await Promise.all([
      as(actor).get('/agents?limit=100'),
      as(actor).get('/specs'),
      as(actor).get('/management?limit=100'),
      as(actor).get('/config'),
    ]);
    return {
      client: client.body.modelSpecs?.list.map((spec) => spec.name) ?? client.status,
      agents: agents.body.data?.map((agent) => agent.id) ?? [],
      specs: specs.body.map((spec) => spec.name),
      management: management.body.data?.map((agent) => agent.id) ?? [],
    };
  };

  test('list the agent to the person and to nobody else', async () => {
    const theirs = await listed('owner');
    expect(theirs.agents).toContain(mine.id);
    expect(theirs.specs).toEqual(['chat', mine.voice]);
    expect(theirs.client).toEqual(['chat', mine.voice]);
    for (const actor of OTHERS) {
      const seen = await listed(actor);
      expect(seen.agents).not.toContain(mine.id);
      expect(seen.management).not.toContain(mine.id);
      expect(seen.specs).toEqual(['chat']);
      expect(seen.client).toEqual(['chat']);
    }
  });

  test('put the person’s agent on a copy of the configuration, never on the cached one', async () => {
    const before = JSON.stringify(mockInstallation);
    await as('owner').get('/specs').expect(200);
    expect(JSON.stringify(mockInstallation)).toBe(before);
  });

  test('keep a favourite of an agent only for its person', async () => {
    const favorites = [{ agentId: mine.id }, { spec: mine.voice }, { agentId: 'agent_first' }];
    for (const actor of OTHERS) {
      const kept = await as(actor).post('/favorites', { favorites }).expect(200);
      expect(kept.body).toEqual([expect.objectContaining({ agentId: 'agent_first' })]);
    }
    const kept = await as('owner').post('/favorites', { favorites }).expect(200);
    expect(kept.body).toHaveLength(3);
  });

  test('bind a project to the voice only for its person', async () => {
    const owner = as('owner');
    const made = await owner.post('/projects', { name: 'Mine', voice: mine.voice });
    const moved = await owner.patch(`/projects/${made.body._id}`, { voice: mine.voice });
    expect([made.status, moved.status]).toEqual([201, 200]);
    for (const actor of ['stranger', 'admin', 'sync']) {
      const who = as(actor);
      const bound = await who.post('/projects', { name: `${actor}'s`, voice: mine.voice });
      const theirs = await who.post('/projects', { name: `${actor}'s` });
      const rebound = await who.patch(`/projects/${theirs.body._id}`, { voice: mine.voice });
      expect([bound.status, theirs.status, rebound.status]).toEqual([400, 201, 400]);
    }
  });

  test('give a schedule the agent only for its person, and no handoff for anybody', async () => {
    const { resolveAgentFireAccess } = require('~/server/services/Schedules/access');
    for (const actor of ['stranger', 'admin', 'sync']) {
      const user = people[actor];
      expect(await inContext(user, () => resolveAgentFireAccess(mine.id, user))).toBe('missing');
    }
    const { owner } = people;
    expect(await inContext(owner, () => resolveAgentFireAccess(mine.id, owner))).toBe('ok');
    const load = ownAgents.neverATarget(db.getAgent);
    for (const user of Object.values(people)) {
      expect(await inContext(user, () => load({ id: mine.id }))).toBeNull();
    }
  });
});

describe('the person’s own, with the ACL an administrator passes', () => {
  test('is written by no route either', async () => {
    const theirs = await makeAgent(people.admin, 'Audit');
    const before = await stored(theirs);
    for (const { door, ask } of DOORS.filter(({ write }) => write)) {
      const response = await ask(as('admin'), theirs);
      expect([door, response.status]).toEqual([door, 403]);
    }
    expect(await stored(theirs)).toBe(before);
    await tenantOwnAgents.deleteAgent(people.admin, theirs.record.id);
  });
});

describe('an agent that is gone', () => {
  const sentences = {
    en: 'This agent is no longer available, so this chat can be read but not continued.',
    it: 'Questo agente non è più disponibile: la chat si può leggere ma non continuare.',
  };

  test.each(Object.entries(sentences))(
    'refuses a new turn in one sentence (%s), the person’s own included',
    async (language, sentence) => {
      const gone = await makeAgent(people.owner, `Gone ${language}`);
      await as('owner')
        .post('/chat/agents', turn({ agent_id: gone.id }))
        .expect(200);
      await tenantOwnAgents.deleteAgent(people.owner, gone.record.id);
      const refused = await as('owner')
        .post('/chat/agents', turn({ agent_id: gone.id, spec: gone.voice }))
        .set('Accept-Language', language)
        .expect(404);
      expect(refused.body).toEqual({ type: 'own_agent_gone', message: sentence });
    },
  );
});

describe('a turn that names an own voice beside another agent', () => {
  test('is refused unless the voice is the asker’s', async () => {
    const named = turn({ agent_id: 'agent_first', spec: mine.voice });
    const added = turn({
      agent_id: 'agent_first',
      addedConvo: { agent_id: 'agent_first', spec: mine.voice },
    });
    expect((await as('owner').post('/chat/agents', named)).status).toBe(200);
    for (const actor of OTHERS) {
      const first = await as(actor).post('/chat/agents', named);
      const second = await as(actor).post('/chat/agents', added);
      expect([first.status, second.status]).toEqual([404, 404]);
    }
  });
});

describe('a person’s own voice is no voice of the installation', () => {
  const own = `own-${'a'.repeat(24)}`;
  /* Own first, so that nothing passes by the order alone. */
  const modelSpecs = {
    list: [
      { name: own, label: 'Vera', preset: { agent_id: `agent_own_${'a'.repeat(24)}` } },
      { name: 'chat', label: 'Vera', preset: { agent_id: 'agent_first' } },
    ],
  };
  const holder = () => {
    const user = { ...people.owner, personalization: { vera: { look: { color: 'blue' } } } };
    require('~/server/services/tenantAccess').holdOwnVoices(user, [own]);
    return user;
  };

  test('is a voice of nobody it was not loaded for, an administrator included', () => {
    const { canUseVoice } = require('~/server/services/tenantAccess');
    expect(canUseVoice(holder(), own)).toBe(true);
    for (const actor of ['owner', 'admin', 'sync']) {
      expect(canUseVoice({ ...people[actor] }, own)).toBe(false);
    }
  });

  test('is never where a new chat starts', () => {
    const { startVoice } = require('~/server/services/tenantVoices');
    expect(startVoice(holder(), modelSpecs)).toBe('chat');
  });

  test('leaves the only installation voice the first agent', () => {
    const { withPersonalLook } = require('~/server/services/tenantVera');
    const face = withPersonalLook(holder(), { looks: { chat: {} } }, modelSpecs);
    expect(face.looks.chat).toEqual(expect.objectContaining({ color: 'blue' }));
  });

  test('takes a schedule whatever the picker switch says, another voice still not', async () => {
    const { createScheduleVoiceGate } = require('~/server/services/tenantVoices');
    const gate = createScheduleVoiceGate(async () => null);
    const list = [...modelSpecs.list, { name: 'work', preset: { agent_id: 'agent_work' } }];
    const save = async (agent_id) => {
      const next = jest.fn();
      const res = { status: jest.fn(() => res), json: jest.fn() };
      await gate(
        { body: { agent_id }, user: holder(), headers: {}, config: { modelSpecs: { list } } },
        res,
        next,
      );
      return next.mock.calls.length === 1;
    };
    expect(await save(`agent_own_${'a'.repeat(24)}`)).toBe(true);
    expect(await save('agent_work')).toBe(false);
  });
});

describe('the records of a person are read once a request', () => {
  test('by one query, for a person with agents and for one with none', async () => {
    const reads = jest.spyOn(db, 'listPersonAgentRecords');
    /* This route loads the configuration twice over. */
    await as('stranger').patch(`/agents/agent_first`, {});
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockClear();
    await as('owner')
      .post('/chat/agents', turn({ agent_id: mine.id }))
      .expect(200);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
  });

  test('not at all with the feature off, when nobody has one', async () => {
    const reads = jest.spyOn(db, 'listPersonAgentRecords');
    delete process.env.VERA_OWN_AGENTS;
    try {
      const specs = await as('owner').get('/specs').expect(200);
      expect(specs.body.map((spec) => spec.name)).toEqual(['chat']);
      await as('owner')
        .post('/chat/agents', turn({ agent_id: mine.id }))
        .expect(404);
      await as('owner')
        .post('/chat/agents', turn({ agent_id: 'agent_first' }))
        .expect(200);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      process.env.VERA_OWN_AGENTS = 'true';
      reads.mockRestore();
    }
  });
});

describe('nothing is left unlisted', () => {
  /** `<router> <METHOD> <path>` of every route under `router`. */
  const routesOf = (name, router, prefix = '') =>
    router.stack.flatMap((layer) => {
      if (layer.route) {
        const paths = [layer.route.path].flat();
        return Object.keys(layer.route.methods).flatMap((method) =>
          paths.map((each) => `${name} ${method.toUpperCase()} ${prefix}${each}`),
        );
      }
      if (!layer.handle.stack) {
        return [];
      }
      /* The channels of one agent are one door: what guards them guards the whole router. */
      if (layer.match(`/${newId()}/channels`)) {
        return [`${name} USE /:agentId/channels`];
      }
      /* The nested routers mounted under a path of their own. */
      const mounted = ['/actions', '/tools'].find((each) => layer.match(each));
      return routesOf(name, layer.handle, `${prefix}${mounted ?? ''}`);
    });

  test('every route that names an agent or a project has its row', () => {
    const naming = Object.entries(routers)
      .flatMap(([name, router]) => routesOf(name, router))
      .filter((route) =>
        /:(id|agent_id|agentId|resourceId)\b|projects (POST|PATCH) \/$/.test(route),
      )
      /* A project's own routes take a voice only where it is made and changed. */
      .filter((route) => !/^projects .*:projectId/.test(route));
    const covered = DOORS.map(({ route }) => route).filter(Boolean);
    expect([...new Set(naming)].sort()).toEqual([...new Set(covered)].sort());
  });

  test('nothing reaches the agent collection past its model, or writes past the door', () => {
    const root = path.join(__dirname, '../../../..');
    const PAST = {
      'the collection itself':
        /collection\(\s*['"`]agents['"`]\s*\)|from:\s*['"`]agents['"`]|Agent\.(collection|bulkWrite)\b/,
      'the writer’s door': /writingOwnAgents\(/,
    };
    const found = Object.fromEntries(Object.keys(PAST).map((each) => [each, []]));
    const walk = (folder) => {
      for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const file = `${folder}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!/node_modules|dist|__tests__|__mocks__|^test$/.test(entry.name)) {
            walk(file);
          }
        } else if (/\.[jt]s$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) {
          const text = fs.readFileSync(path.join(root, file), 'utf8');
          for (const [each, pattern] of Object.entries(PAST)) {
            if (pattern.test(text)) {
              found[each].push(file);
            }
          }
        }
      }
    };
    ['api/server', 'api/models', 'packages/api/src', 'packages/data-schemas/src'].forEach(walk);
    expect(found).toEqual({
      'the collection itself': [],
      'the writer’s door': ['api/server/services/ownAgents.js'],
    });
  });
});
