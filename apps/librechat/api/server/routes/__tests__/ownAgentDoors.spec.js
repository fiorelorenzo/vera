/**
 * Every door to an agent of a person's own, walked through the head's real routers over a real database.
 *
 * The rule of the table: to anybody but the person (a stranger, an administrator, the sync account) a door answers for that
 * agent exactly as for an id that does not exist, and changes nothing. So it does to a program, where programs come in: to a
 * key, the person's own included, on the chat (the run of an event it delivered) and on `/v1`, and to a machine of the
 * management API, whoever it is bound to. The person gets what a row's `owner` says; no route writes their agent.
 *
 * Only the sign-ins are stood in for: each chain is the head's own. A route of these routers that names an agent and has no
 * row fails the last block, as does new code that reaches a collection past its model, where the door is (`ownAgentDoor.ts`).
 */
process.env.VERA_OWN_AGENTS = 'true';
/* The voices as the render tells the head of them. */
process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_first: 'chat' });
process.env.TENANT_ACCESS = JSON.stringify({
  owner: 'boss@example.com',
  agents: 'personal',
  member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['agents'] },
  /* A voice only its owner has, for what the others must not read of it. */
  voiceOwners: { harbor: 'boss@example.com' },
  roles: [{ name: 'admin', admin: true, members: ['admin@example.com', 'sync@example.com'] }],
});

const mockActors = new Map();
/* A person object of this request's own, as a sign-in makes one, with its context. */
const mockAs = (req, res, next, mark) => {
  const actor = mockActors.get(req.get('x-actor'));
  req.user = { ...actor.user };
  mark?.(actor);
  require('@librechat/api').tenantContextMiddleware(req, res, next);
};
/* A session. A key never signs in here: on the chat it is the run of an event the key delivered. */
const mockSignIn = (req, res, next) =>
  mockAs(req, res, next, (actor) => {
    if (actor.apiKeyId) {
      req._isAgentTrigger = true;
      req.headers['x-lc-agent-event-source-key'] = actor.apiKeyId;
    }
  });

jest.mock('~/server/middleware/requireJwtAuth', () =>
  Object.assign((req, res, next) => mockSignIn(req, res, next), {
    requireRumProxyAuth: (_req, _res, next) => next(),
    requireTermsAcceptance: (_req, _res, next) => next(),
    requireTermsAcceptanceOnRead: (_req, _res, next) => next(),
  }),
);
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  /* `/v1`: a key, or the person's own token. */
  createRemoteAgentAuth: () => (req, res, next) =>
    mockAs(req, res, next, (actor) => {
      if (actor.apiKeyId) {
        req.apiKeyId = actor.apiKeyId;
      }
    }),
  /* The management API: a machine's token bound to a person, which is no key. */
  createAgentManagementAuth: () => (req, res, next) => mockAs(req, res, next),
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
jest.mock('~/server/controllers/agents/openai', () => ({
  ...jest.requireActual('~/server/controllers/agents/openai'),
  OpenAIChatCompletionController: (_req, res) => res.json({ ran: true }),
}));
jest.mock('~/server/controllers/agents/responses', () => ({
  ...jest.requireActual('~/server/controllers/agents/responses'),
  createResponse: (_req, res) => res.json({ ran: true }),
}));
jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: jest.fn(),
  getAgentTriggerDelivery: jest.fn(),
  getAgentTriggerDeliveryStatus: jest.fn(),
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
const {
  Permissions,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  PermissionTypes,
} = require('librechat-data-provider');

/* An installation is one tenant, and the management API serves nobody without one. */
const TENANT = 'spec-tenant';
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
let configMiddlewareOf;
const people = {};

const newId = () => String(new mongoose.Types.ObjectId());
const inContext = (user, work) =>
  tenantStorage.run({ tenantId: TENANT, userId: user.id }, async () => work());
const inTenant = (work) => tenantStorage.run({ tenantId: TENANT }, async () => work());

async function person(name, email, role) {
  const stored = await mongoose.models.User.create({ email, role, name });
  const user = { id: String(stored._id), _id: stored._id, email, role, name, tenantId: TENANT };
  people[name] = user;
  mockActors.set(name, { user });
  return user;
}

/** A saved agent of `user`'s: its record, and the document the head writes from it. */
const makeAgent = (user, name) =>
  inContext(user, async () => {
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
    const document = await db.getAgent({ id });
    return { id, record, voice: `own-${record.id}`, _id: String(document._id) };
  });
const removeAgent = (user, { record }) =>
  inContext(user, () => tenantOwnAgents.deleteAgent(user, record.id));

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
  ownAgents = require('~/server/services/ownAgents');
  tenantOwnAgents = require('~/server/services/tenantOwnAgents');
  await inTenant(async () => {
    await db.seedDefaultRoles();
    await db.seedSystemGrants();

    const sync = await person('sync', 'sync@example.com', 'ADMIN');
    await person('admin', 'admin@example.com', 'ADMIN');
    const owner = await person('owner', 'owner@example.com', 'USER');
    await person('stranger', 'stranger@example.com', 'USER');
    mockActors.set('key', { user: owner, apiKeyId: newId() });
    /* So that the agent itself is what `/v1` answers about, not the role. */
    await db.updateAccessPermissions('USER', {
      [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
    });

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
    /* As the sync holds its voices: its account may change them. */
    await inContext(sync, () =>
      require('~/server/services/PermissionService').grantPermission({
        principalType: PrincipalType.USER,
        principalId: sync.id,
        resourceType: ResourceType.AGENT,
        resourceId: first._id,
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        grantedBy: sync.id,
      }),
    );
    mine = await makeAgent(owner, NAME);
  });

  const { configMiddleware, canAccessAgentResource } = require('~/server/middleware');
  const { verifyAgentUploadPermission } = require('@librechat/api');
  const FavoritesController = require('~/server/controllers/FavoritesController');
  routers = {
    chat: require('~/server/routes/agents/chat'),
    openai: require('~/server/routes/agents/openai'),
    responses: require('~/server/routes/agents/responses'),
    agents: require('~/server/routes/agents/v1').v1,
    avatar: require('~/server/routes/agents/v1').avatar,
    management: require('~/server/routes/agents/management'),
    permissions: require('~/server/routes/accessPermissions'),
    projects: require('~/server/routes/projects'),
  };
  configMiddlewareOf = () => configMiddleware;

  app = express();
  app.use(express.json());
  /* As `routes/agents/index.js` mounts it. */
  app.use('/chat', mockSignIn, configMiddleware, routers.chat);
  app.use('/v1/responses', routers.responses);
  app.use('/v1', routers.openai);
  app.use('/agents', mockSignIn, routers.agents);
  app.use('/avatar', mockSignIn, configMiddleware, routers.avatar);
  app.use('/management', routers.management);
  app.use('/permissions', routers.permissions);
  app.use('/projects', routers.projects);
  /* The configuration the client reads. */
  app.use('/config', mockSignIn, require('~/server/routes/config'));
  app.use('/usage', mockSignIn, require('~/server/routes/tenantUsage'));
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
  delete process.env.TENANT_VOICE_AGENTS;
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
    program: true,
    route: 'chat POST /:endpoint',
    ask: (who, { id }) => who.post('/chat/agents', turn({ agent_id: id })),
    owner: 200,
  },
  {
    door: 'chat: by the spec name alone',
    program: true,
    ask: (who, { voice }) =>
      who.post('/chat/agents', turn({ agent_id: 'agent_first', spec: voice })),
    owner: 200,
  },
  {
    door: 'chat: an added conversation',
    program: true,
    ask: (who, { id }) =>
      who.post(
        '/chat/agents',
        turn({ agent_id: 'agent_first', addedConvo: { endpoint: 'agents', agent_id: id } }),
      ),
    owner: 200,
  },
  {
    door: 'chat: resume after an approval',
    program: true,
    route: 'chat POST /resume',
    ask: (who, { id }) => who.post('/chat/resume', turn({ agent_id: id })),
    owner: 200,
  },
  {
    door: 'chat: a turn posted with no endpoint in the path',
    program: true,
    route: 'chat POST /',
    ask: (who, { id }) => who.post('/chat', turn({ agent_id: id })),
    owner: 200,
  },
  /* On `/v1` the person's own token finds their agent, and the grant for remote access, which viewing does not give, decides. */
  {
    door: 'the chat completions API',
    program: true,
    route: 'openai POST /chat/completions',
    ask: (who, { id }) => who.post('/v1/chat/completions', { model: id, messages: [] }),
    owner: 403,
  },
  {
    door: 'a model of the API by its id',
    program: true,
    route: 'openai GET /models/:model',
    ask: (who, { id }) => who.get(`/v1/models/${id}`),
    owner: 403,
  },
  {
    door: 'deliver an event to it',
    program: true,
    route: 'openai POST /events',
    ask: (who, { id }) => who.post('/v1/events', { target: { agentId: id } }),
    /* Found, and then refused: an event is a key's to deliver, and a key finds no agent of a person's own. */
    owner: 400,
  },
  {
    door: 'bind an event source to it',
    program: true,
    route: 'openai POST /events/bindings',
    ask: (who, { id }) => who.post('/v1/events/bindings', { target: { agentId: id } }),
    owner: 403,
  },
  {
    door: 'the Responses API',
    program: true,
    route: 'responses POST /',
    ask: (who, { id }) => who.post('/v1/responses', { model: id, input: 'hello' }),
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
    machine: true,
  },
  {
    door: 'management API: update',
    write: true,
    route: 'management PATCH /:id',
    ask: (who, { id }) => who.patch(`/management/${id}`, { instructions: 'rewritten' }),
    machine: true,
  },
  {
    door: 'management API: delete',
    write: true,
    route: 'management DELETE /:id',
    ask: (who, { id }) => who.remove(`/management/${id}`),
    machine: true,
  },
  {
    door: 'management API: list files',
    route: 'management GET /:id/files',
    ask: (who, { id }) => who.get(`/management/${id}/files`),
    machine: true,
  },
  {
    door: 'management API: upload a file',
    write: true,
    route: 'management POST /:id/files',
    ask: (who, { id }) => who.post(`/management/${id}/files`),
    machine: true,
  },
  {
    door: 'management API: remove a file',
    write: true,
    route: 'management DELETE /:id/files/:fileId',
    ask: (who, { id }) => who.remove(`/management/${id}/files/file-1`),
    machine: true,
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
  },
  {
    door: 'bind a new project to its voice',
    route: 'projects POST /',
    ask: (who, { voice }) => who.post('/projects', { name: `Project ${newId()}`, voice }),
    owner: 201,
  },
];

const PEOPLE = ['stranger', 'admin', 'sync'];
const OTHERS = [...PEOPLE, 'key'];
/* A machine of the management API is a program whoever it is bound to, the person included. */
const MACHINES = ['owner', ...PEOPLE];

/* Routes that are lists, walked below, and routes of `/v1` that name a stored answer or delivery and no agent. */
const LISTS = ['openai GET /models', 'responses GET /models'];
const NO_AGENT = ['openai GET /events/:id', 'responses GET /:id', 'responses POST /:id/cancel'];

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

const actorsOf = ({ machine, program }) => {
  if (machine) {
    return MACHINES;
  }
  return program ? OTHERS : PEOPLE;
};

describe.each(DOORS)('$door', (row) => {
  const { ask, owner } = row;
  test.each(actorsOf(row))(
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

  if (owner) {
    test(`answers the person with ${owner}, and changes nothing of the agent`, async () => {
      const before = await stored(mine);
      const response = await ask(as('owner'), mine);
      expect(response.status).toBe(owner);
      expect(await stored(mine)).toBe(before);
    });
  }
});

describe('the doors that are lists', () => {
  const listed = async (actor) => {
    const [agents, specs, client, models, responses] = await Promise.all(
      ['/agents?limit=100', '/specs', '/config', '/v1/models', '/v1/responses/models'].map((url) =>
        as(actor)
          .get(url)
          .then((response) => {
            expect([url, response.status]).toEqual([url, 200]);
            return response;
          }),
      ),
    );
    /* The management list is refused to whoever holds no right to build agents. */
    const management = await as(actor).get('/management?limit=100');
    return {
      agents: agents.body.data.map((agent) => agent.id),
      specs: specs.body.map((spec) => spec.name),
      client: client.body.modelSpecs.list.map((spec) => spec.name),
      programs: [management, models, responses].flatMap(
        (list) => list.body.data?.map((agent) => agent.id) ?? [],
      ),
    };
  };

  test('list the agent to the person’s session and to nobody else', async () => {
    const theirs = await listed('owner');
    expect(theirs.agents).toContain(mine.id);
    expect(theirs.specs).toEqual(['chat', mine.voice]);
    expect(theirs.client).toEqual(['chat', mine.voice]);
    /* The management API's list is a machine's, and `/v1`'s are of what is granted for remote use. */
    expect(theirs.programs).not.toContain(mine.id);
    for (const actor of PEOPLE) {
      const seen = await listed(actor);
      expect([...seen.agents, ...seen.programs]).not.toContain(mine.id);
      expect([seen.specs, seen.client]).toEqual([['chat'], ['chat']]);
    }
    /* The machine's list does list, so its silence about the agent says something. */
    expect((await listed('sync')).programs).toContain('agent_first');
  });

  test('put the person’s agent on a copy of the configuration, never on the cached one', async () => {
    const before = JSON.stringify(mockInstallation);
    await as('owner').get('/specs').expect(200);
    expect(JSON.stringify(mockInstallation)).toBe(before);
  });

  test('keep a favourite of an agent only for its person', async () => {
    const favorites = [{ agentId: mine.id }, { spec: mine.voice }, { agentId: 'agent_first' }];
    for (const actor of PEOPLE) {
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

  test('unbind a project from the voice of an agent that is deleted', async () => {
    const owner = as('owner');
    const bound = await makeAgent(people.owner, 'Bound');
    const project = async (name, voice) =>
      (await owner.post('/projects', { name, voice }).expect(201)).body._id;
    const [mineId, otherId] = [
      await project('Of it', bound.voice),
      await project('Of Vera', 'chat'),
    ];
    await removeAgent(people.owner, bound);
    const voiceOf = async (id) => (await owner.get(`/projects/${id}`).expect(200)).body.voice;
    expect([await voiceOf(mineId), await voiceOf(otherId)]).toEqual([undefined, 'chat']);
  });

  test('take no project for a draft', async () => {
    const draft = await inContext(people.owner, () =>
      db.replacePersonAgentDraft(people.owner.id, {
        name: 'Sketch',
        description: '',
        look: {},
        answer: {},
        instructions: '',
        model: null,
        connectors: [],
      }),
    );
    const voice = `own-${draft.id}`;
    const bound = await as('owner').post('/projects', { name: 'Of a draft', voice });
    await inContext(people.owner, () => db.deletePersonAgentDraft(people.owner.id));
    expect(bound.status).toBe(400);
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
    for (const { door, ask, machine } of DOORS.filter(({ write }) => write)) {
      const response = await ask(as('admin'), theirs);
      /* To a machine bound to them it is not there at all. */
      const missing = nobody();
      const expected = machine ? answer(await ask(as('admin'), missing), missing).status : 403;
      expect([door, response.status]).toEqual([door, expected]);
    }
    expect(await stored(theirs)).toBe(before);
    await removeAgent(people.admin, theirs);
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
      await removeAgent(people.owner, gone);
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

  test('hides and reveals nothing of the installation’s texts by its label', () => {
    const { filterModelSpecs, filterTenantTexts } = require('~/server/services/tenantVoices');
    const second = `own-${'b'.repeat(24)}`;
    const text = 'Keeps the numbers. Also calls Harbor for its things.';
    const named = {
      list: [
        /* One own agent named as a word of a description, one as a voice the person does not hold. */
        { name: own, label: 'numbers', preset: { agent_id: `agent_own_${'a'.repeat(24)}` } },
        { name: second, label: 'Harbor', preset: { agent_id: `agent_own_${'b'.repeat(24)}` } },
        { name: 'chat', label: 'Vera', description: text, preset: { agent_id: 'agent_first' } },
        { name: 'harbor', label: 'Harbor', preset: { agent_id: 'agent_harbor' } },
      ],
    };
    const user = { ...people.owner };
    require('~/server/services/tenantAccess').holdOwnVoices(user, [own, second]);
    const [chat] = filterModelSpecs(user, named).list;
    const texts = filterTenantTexts(
      user,
      { voices: { chat: { description: { en: text } } } },
      named,
    );
    for (const shown of [chat.description, texts.voices.chat.description.en]) {
      expect(shown).toContain('Keeps the numbers.');
      expect(shown).not.toContain('Harbor');
    }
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

  test('and when they cannot be read, only the person’s own agents are refused', async () => {
    const reads = jest.spyOn(db, 'listPersonAgentRecords').mockRejectedValue(new Error('down'));
    try {
      const config = await as('owner').get('/config');
      const voice = await as('owner').post('/chat/agents', turn({ agent_id: 'agent_first' }));
      const own = await as('owner').post('/chat/agents', turn({ agent_id: mine.id }));
      const kept = await as('owner').post('/favorites', { favorites: [{ spec: mine.voice }] });
      expect([config.status, voice.status, own.status, kept.status]).toEqual([200, 200, 404, 200]);
      expect(config.body.modelSpecs.list.map((spec) => spec.name)).toEqual(['chat']);
      /* Unread records are no reason to forget a favourite. */
      expect(kept.body).toHaveLength(1);
    } finally {
      reads.mockRestore();
    }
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

/* The files that do reach past a model, each with why no person's own agent is read or changed for somebody else there. */
const PAST_THE_MODEL = {
  'api/server/services/quickPrompts/digest.js': 'names its own four collections, none the agents’',
  'api/server/services/tenantErasureHead.js': 'erasure: takes the erased person off what stays',
  'api/server/services/tenantErasureRecords.js': 'erasure: its own notes of what was shared',
  'api/server/services/tenantExportHead.js': 'export: the records of the one person it is made for',
  'packages/api/src/cache/keyvMongo.ts': 'the cache’s own collections',
  'packages/api/src/db/utils.ts': 'start-up: makes the collections, reads ids only',
  'packages/data-schemas/src/checkpoints/journal.ts': 'the checkpoint store’s own collections',
  'packages/data-schemas/src/checkpoints/mongo.ts': 'the checkpoint store’s own collections',
  'packages/data-schemas/src/postgres/mongo.ts': 'moves favorites to Postgres',
};

describe('what a view shows of it', () => {
  const FACE = {
    default: 'en',
    palette: {
      fg: '#000000',
      bg: '#ffffff',
      ring: '#cccccc',
      dark: { fg: '#ffffff', bg: '#000000', ring: '#333333' },
    },
    style: 'flat',
    looks: { chat: { character: 'bob' } },
  };
  const OTHERS = ['stranger', 'admin', 'sync'];

  beforeAll(async () => {
    process.env.TENANT_FACE = JSON.stringify(FACE);
    /* A project names its voice only where the installation keeps project pages. */
    process.env.TENANT_PROJECTS_URL = 'http://127.0.0.1:9';
    process.env.PROJECTS_API_KEY = 'spec';
    const { owner } = people;
    await inContext(owner, () =>
      db.updatePersonAgent(owner.id, mine.record.id, {
        ...mine.record,
        look: { character: 'fox', color: 'plum' },
      }),
    );
  });

  afterAll(async () => {
    delete process.env.TENANT_FACE;
    delete process.env.TENANT_PROJECTS_URL;
    delete process.env.PROJECTS_API_KEY;
    await mongoose.connection.db.collection('transactions').deleteMany({});
  });

  test('wears its record’s look and is a voice a project can name, for its person alone', async () => {
    const mineSeen = (await as('owner').get('/config')).body;
    expect(mineSeen.face.looks[mine.voice]).toEqual({ character: 'fox', color: 'plum' });
    expect(mineSeen.projectVoices).toEqual({ agent_first: 'chat', [mine.id]: mine.voice });
    for (const actor of OTHERS) {
      const seen = (await as(actor).get('/config')).body;
      expect(Object.keys(seen.face.looks)).toEqual(['chat']);
      expect(seen.projectVoices).toEqual({ agent_first: 'chat' });
    }
  });

  test('is named in the usage by agent to its person, and is a personal agent to an administrator', async () => {
    const { owner } = people;
    await mongoose.connection.db.collection('transactions').insertOne({
      user: owner._id,
      tenantId: TENANT,
      agentId: mine.id,
      context: 'message',
      tokenType: 'prompt',
      model: 'claude-test',
      rawAmount: -10,
      tokenValue: -30,
      createdAt: new Date(),
    });
    const seen = async (actor, query, language) => {
      const sent = as(actor).get(`/usage?groupBy=voice${query}`);
      const res = await (language ? sent.set('Accept-Language', language) : sent).expect(200);
      expect(JSON.stringify(res.body)).not.toContain(INSTRUCTIONS);
      return res.body.groups.find((group) => group.key === mine.id)?.label;
    };
    expect(await seen('owner', '')).toBe(NAME);
    expect(await seen('admin', '&scope=all')).toBe('A personal agent');
    expect(await seen('admin', '&scope=all', 'it')).toBe('Un agente personale');
  });

  test('is named in the approval ledger to its person, and is a personal agent to an administrator', async () => {
    const { owner, admin } = people;
    const { listApprovalLedger } = require('~/server/services/approvalLedger');
    await inContext(owner, () =>
      db.recordApprovalDecisions([
        {
          user: owner.id,
          conversationId: 'ledger-convo',
          actionId: 'ledger-action',
          toolCallId: 'ledger-call',
          name: 'send_mail',
          tool: 'send_mail',
          decision: 'approve',
          agentId: `${mine.id}____1`,
        },
      ]),
    );
    const rows = (viewer, canReadAll) =>
      inContext(viewer, async () =>
        (await listApprovalLedger({ viewerId: viewer.id, canReadAll })).rows.map(
          (row) => row.voice,
        ),
      );
    expect(await rows(owner, false)).toEqual([NAME]);
    expect(await rows(admin, true)).toEqual(['A personal agent']);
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
    /* The chat and `/v1` name an agent in the body: every route of theirs counts. */
    const inBody = ['chat', 'openai', 'responses'];
    const naming = Object.entries(routers)
      .flatMap(([name, router]) => routesOf(name, router))
      .filter(
        (route) =>
          inBody.includes(route.split(' ')[0]) ||
          /:(id|agent_id|agentId|resourceId)\b|projects (POST|PATCH) \/$/.test(route),
      )
      /* A project's own routes take a voice only where it is made and changed. */
      .filter((route) => !/^projects .*:projectId/.test(route));
    const covered = [...DOORS.map(({ route }) => route).filter(Boolean), ...LISTS, ...NO_AGENT];
    expect([...new Set(naming)].sort()).toEqual([...new Set(covered)].sort());
  });

  test('new code reaches no collection past its model, or writes past the door', () => {
    const root = path.join(__dirname, '../../../..');
    /* By the name of the agents' collection, through their model, or by a name known only as it runs. */
    const PAST = {
      'past the model':
        /collection\(\s*['"`]agents['"`]\s*\)|from:\s*['"`]agents['"`]|Agent(Model)?\??\.(collection|bulkWrite)\b|modelOf\([^)]*\)\??\.(collection|bulkWrite)\b|\b(db|connection|database)\??\s*\.collection\(\s*(ctx\.models\(|[a-z])/,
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
    expect(found['the writer’s door']).toEqual(['api/server/services/ownAgents.js']);
    expect(found['past the model'].sort()).toEqual(Object.keys(PAST_THE_MODEL).sort());
  });
});

/*
 * One builder (`services/tenantBuilder.js`): the old one answers the installation's sync alone, or nobody, whoever asks, and
 * no person is offered or runs an agent of somebody else's.
 */
describe('the old builder, where there is one builder', () => {
  const agent = (id, author, more = {}) =>
    db.createAgent({
      id,
      name: id,
      author: author.id,
      provider: 'anthropic',
      model: 'claude-test',
      ...more,
    });
  const grant = (document, principal, accessRoleId) =>
    require('~/server/services/PermissionService').grantPermission({
      principalType: PrincipalType.USER,
      principalId: principal.id,
      resourceType: ResourceType.AGENT,
      resourceId: document._id,
      accessRoleId,
      grantedBy: principal.id,
    });
  const made = {};

  /* `sync` is what a script of the installation says of itself. */
  const call = (actor, method, url, { sync, body } = {}) => {
    const sent = request(app)
      [method](url)
      .set('x-actor', actor)
      .set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0');
    if (sync) {
      sent.set('x-vera-sync', '1');
    }
    return body === undefined ? sent : sent.send(body);
  };
  const closed = (response) =>
    response.status === 403 && response.body.error === 'tenant_builder_closed';

  beforeAll(async () => {
    const { handleFileUpload } = require('~/server/routes/files/files');
    const withFile = (req, _res, next) => {
      req.file = { path: '/nonexistent/a.txt', originalname: 'a.txt', mimetype: 'text/plain' };
      req.file_id = '11111111-0000-4000-8000-000000000000';
      next();
    };
    app.post('/uploads', mockSignIn, configMiddlewareOf(), withFile, handleFileUpload);
    app.use(
      '/images',
      mockSignIn,
      configMiddlewareOf(),
      withFile,
      require('~/server/routes/files/images'),
    );
    app.use('/presets', require('~/server/routes/presets'));
    await inTenant(async () => {
      const { owner, stranger } = people;
      made.theirs = await agent('agent_theirs', owner);
      made.shared = await agent('agent_shared', stranger);
      made.moved = await agent('agent_moved', owner, { imported: { record: newId() } });
      for (const [document, holder] of [
        [made.theirs, owner],
        [made.moved, owner],
        [made.shared, stranger],
      ]) {
        await inContext(holder, () => grant(document, holder, AccessRoleIds.AGENT_OWNER));
      }
      await inContext(stranger, () => grant(made.shared, owner, AccessRoleIds.AGENT_VIEWER));
    });
  });

  /* `sync`: the sync needs it; `target` is what the route is asked about, the person's own old agent unless said. */
  const ROUTES = [
    { door: 'make an agent', method: 'post', url: () => '/agents', sync: true },
    { door: 'read it expanded', method: 'get', url: (t) => `/agents/${t.id}/expanded`, sync: true },
    { door: 'change it', method: 'patch', url: (t) => `/agents/${t.id}`, sync: true },
    { door: 'delete it', method: 'delete', url: (t) => `/agents/${t.id}`, sync: true },
    { door: 'give it a picture', method: 'post', url: (t) => `/avatar/${t.id}/avatar/`, sync: true },
    {
      door: 'share it',
      method: 'put',
      url: (t) => `/permissions/agent/${t._id}`,
      sync: true,
      body: { updated: [], removed: [] },
    },
    {
      door: 'take a file off it',
      method: 'delete',
      url: () => '/files',
      sync: true,
      body: (t) => ({
        agent_id: t.id,
        tool_resource: 'file_search',
        files: [{ file_id: '22222222-0000-4000-8000-000000000000', filepath: '/x' }],
      }),
    },
    {
      door: 'add a file to it',
      /* A stranger is refused for want of a grant before the builder is asked about. */
      actors: ['owner', 'admin'],
      method: 'post',
      url: () => '/uploads',
      sync: true,
      body: (t) => ({ agent_id: t.id, tool_resource: 'file_search', endpoint: 'agents' }),
    },
    {
      door: 'add a picture to its files',
      actors: ['owner', 'admin'],
      method: 'post',
      url: () => '/images',
      sync: true,
      body: (t) => ({ agent_id: t.id, tool_resource: 'context', endpoint: 'agents' }),
    },
    { door: 'its history', method: 'get', url: (t) => `/agents/${t.id}/versions` },
    { door: 'duplicate it', method: 'post', url: (t) => `/agents/${t.id}/duplicate` },
    {
      door: 'revert it',
      method: 'post',
      url: (t) => `/agents/${t.id}/revert`,
      body: { version_index: 0 },
    },
    { door: 'the categories of the marketplace', method: 'get', url: () => '/agents/categories' },
    { door: 'the tools of the builder', method: 'get', url: () => '/agents/tools' },
    { door: 'the actions', method: 'get', url: () => '/agents/actions' },
    { door: 'add an action', method: 'post', url: (t) => `/agents/actions/${t.id}` },
    { door: 'remove an action', method: 'delete', url: (t) => `/agents/actions/${t.id}/a1` },
    { door: 'a program makes one', method: 'post', url: () => '/management' },
    { door: 'a program changes one', method: 'patch', url: (t) => `/management/${t.id}` },
    { door: 'a program deletes one', method: 'delete', url: (t) => `/management/${t.id}` },
    { door: 'a program adds a file', method: 'post', url: (t) => `/management/${t.id}/files` },
    {
      door: 'a program takes a file off',
      method: 'delete',
      url: (t) => `/management/${t.id}/files/f1`,
    },
  ];
  const bodyOf = (row, target) => (typeof row.body === 'function' ? row.body(target) : row.body);

  test.each(ROUTES)('$door: closed to the person and to an administrator', async (row) => {
    for (const actor of row.actors ?? ['owner', 'admin', 'stranger']) {
      const response = await call(actor, row.method, row.url(made.theirs), {
        body: bodyOf(row, made.theirs) ?? {},
      });
      expect([actor, closed(response)]).toEqual([actor, true]);
    }
    /* The header is nothing without the account. */
    const posing = await call('admin', row.method, row.url(made.theirs), {
      sync: true,
      body: bodyOf(row, made.theirs) ?? {},
    });
    expect(closed(posing)).toBe(true);
  });

  test.each(ROUTES)('$door: the sync passes only where it needs to', async (row) => {
    /* The sync asks of its own voice; a delete is asked last, of an id that is not there. */
    const target =
      row.method === 'delete' && row.url(made.theirs).startsWith('/agents/')
        ? { id: 'agent_nowhere', _id: newId() }
        : { id: 'agent_first', _id: String(first._id) };
    const response = await call('sync', row.method, row.url(target), {
      sync: true,
      body: bodyOf(row, target) ?? {},
    });
    expect(closed(response)).toBe(!row.sync);
    /* The same account without saying it is the sync is a browser like any other. */
    const browsing = await call('sync', row.method, row.url(target), {
      body: bodyOf(row, target) ?? {},
    });
    expect(closed(browsing)).toBe(true);
  });

  test('with the switch off the person changes their agent as before', async () => {
    delete process.env.VERA_OWN_AGENTS;
    const response = await call('owner', 'patch', '/agents/agent_theirs', {
      body: { description: 'Still mine to change' },
    });
    expect(response.status).toBe(200);
    process.env.VERA_OWN_AGENTS = 'true';
  });

  const listed = async (actor, options) =>
    (await call(actor, 'get', '/agents?requiredPermission=1&limit=100', options)).body.data.map(
      (each) => each.id,
    );

  test('a person is offered the installation’s agents and their own, the sync every one', async () => {
    const theirs = await listed('owner');
    expect(theirs).toEqual(expect.arrayContaining(['agent_first', 'agent_theirs', mine.id]));
    expect(theirs).not.toContain('agent_shared');
    expect(theirs).not.toContain('agent_moved');
    expect(await listed('admin')).not.toContain('agent_theirs');
    expect(await listed('sync', { sync: true })).toEqual(
      expect.arrayContaining(['agent_shared', 'agent_theirs', 'agent_moved']),
    );
    expect(await listed('sync')).not.toContain('agent_shared');

    delete process.env.VERA_OWN_AGENTS;
    const before = await listed('owner');
    expect(before).toEqual(expect.arrayContaining(['agent_shared', 'agent_moved']));
    expect(before).not.toContain(mine.id);
    process.env.VERA_OWN_AGENTS = 'true';
  });

  test('a turn on a shared agent of somebody else’s is refused, on their own it runs', async () => {
    const shared = await call('owner', 'post', '/chat/agents', {
      body: turn({ agent_id: 'agent_shared' }),
    });
    expect([shared.status, shared.body.type]).toEqual([404, 'own_agent_gone']);
    const beside = await call('owner', 'post', '/chat/agents', {
      body: turn({
        agent_id: 'agent_first',
        addedConvo: { endpoint: 'agents', agent_id: 'agent_shared' },
      }),
    });
    expect(beside.status).toBe(404);
    for (const id of ['agent_theirs', 'agent_moved']) {
      const own = await call('owner', 'post', '/chat/agents', { body: turn({ agent_id: id }) });
      expect([id, own.status]).toEqual([id, 200]);
    }

    delete process.env.VERA_OWN_AGENTS;
    const before = await call('owner', 'post', '/chat/agents', {
      body: turn({ agent_id: 'agent_shared' }),
    });
    expect(before.status).toBe(200);
    process.env.VERA_OWN_AGENTS = 'true';
  });

  test('a shared agent is no subagent or handoff target either', async () => {
    const { runnableOnly } = require('~/server/services/tenantBuilder');
    const load = runnableOnly({ user: people.owner, config: mockInstallation }, async (id) =>
      inTenant(() => db.getAgent({ id })),
    );
    expect(await load('agent_shared')).toBeNull();
    expect((await load('agent_first')).id).toBe('agent_first');
    expect((await load('agent_theirs')).id).toBe('agent_theirs');
  });

  test('favourites and presets keep no agent the person is not offered', async () => {
    const favorites = [
      { agentId: 'agent_shared' },
      { agentId: 'agent_moved' },
      { agentId: 'agent_theirs' },
    ];
    const kept = await call('owner', 'post', '/favorites', { body: { favorites } });
    expect(kept.body.map((each) => each.agentId)).toEqual(['agent_theirs']);
    for (const { agentId } of favorites) {
      await call('owner', 'post', '/presets', {
        body: { presetId: `preset-${agentId}`, endpoint: 'agents', agent_id: agentId },
      });
    }
    const presets = await call('owner', 'get', '/presets');
    expect(presets.body.map((each) => each.agent_id)).toEqual(['agent_theirs']);
  });
});
