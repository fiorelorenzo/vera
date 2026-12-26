/**
 * TENANT-ONLY. A program key on the agent API's own routers (docs/develop/outside-doors.md, "Keys for programs"): the real key
 * authentication, the real check of the agent and the real voice gate, mounted as the head mounts them. `programKeys.spec.js` covers
 * the gate's judgement; this covers that every route that names a voice or a conversation is behind it. Only what runs a voice is
 * replaced, and what a person was granted on the agent.
 */
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockRan = (_req, res) => res.status(200).json({ ran: true });
const mockSpecs = ['nora', 'otto'].map((id) => ({ name: id, preset: { agent_id: `agent_${id}` } }));

jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: (...args) => mockRan(...args),
  ListModelsController: (...args) => mockRan(...args),
  GetModelController: (...args) => mockRan(...args),
}));
jest.mock('~/server/controllers/agents/responses', () => ({
  createResponse: (...args) => mockRan(...args),
  getResponse: (...args) => mockRan(...args),
  listModels: (...args) => mockRan(...args),
}));
jest.mock('~/server/services/Responses', () => ({
  authenticateBackgroundResponses: (authenticate) => authenticate,
  createBackgroundResponseHandlers: ({ create, retrieve }) => ({
    create,
    retrieve,
    cancel: (...args) => mockRan(...args),
  }),
}));
jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: async () => ({
    deliveryKey: 'trigger-1',
    status: 'pending',
    availableAt: new Date(),
    replayed: false,
  }),
  getAgentTriggerDeliveryStatus: async () => null,
}));
jest.mock('~/server/middleware', () => ({
  agentEventUserLimiter: (_req, _res, next) => next(),
  requireTermsAcceptance: (_req, _res, next) => next(),
  configMiddleware: (req, _res, next) => {
    req.config = { modelSpecs: { list: mockSpecs } };
    next();
  },
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: async () => ({ modelSpecs: { list: mockSpecs }, endpoints: {} }),
}));
jest.mock('~/server/services/PermissionService', () => ({
  getEffectivePermissions: async () => 15,
}));

let mongo;
let models;
let keys;
let app;
let ada;

const outside = () => {
  process.env.TENANT_OUTSIDE = JSON.stringify({
    maxDays: 90,
    functions: {},
    voices: [
      { id: 'nora', name: 'Nora', max: 'open' },
      { id: 'otto', name: 'Otto', max: 'open' },
    ],
  });
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  require('~/db/models');
  models = require('~/models');
  keys = require('~/server/services/outside/programKeys');
  process.env.DOMAIN_SERVER = 'https://vera.example.com';
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [{ name: 'staff', members: ['ada@example.com'], grants: ['outside.connect'] }],
  });
  app = express();
  app.use(express.json());
  app.use('/v1/responses', require('~/server/routes/agents/responses'));
  app.use('/v1', require('~/server/routes/agents/openai'));
}, 120_000);

afterAll(async () => {
  delete process.env.TENANT_OUTSIDE;
  delete process.env.TENANT_ACCESS;
  await mongoose.disconnect();
  await mongo.stop();
});

/** Ada, two voices of which she opened `nora`, and a chat of hers that the closed one answered in. */
beforeAll(async () => {
  outside();
  const { User, Role, Agent, Conversation } = mongoose.models;
  const user = await User.create({
    email: 'ada@example.com',
    name: 'Ada',
    role: 'USER',
    provider: 'local',
  });
  ada = { id: String(user._id), email: user.email, role: 'USER' };
  await Role.findOneAndUpdate(
    { name: 'USER' },
    { $set: { 'permissions.REMOTE_AGENTS.USE': true } },
    { upsert: true },
  );
  for (const id of ['agent_nora', 'agent_otto']) {
    await Agent.create({ id, name: id, provider: 'openAI', model: 'm', author: user._id });
  }
  await Conversation.create({
    conversationId: 'of-otto',
    user: ada.id,
    endpoint: 'agents',
    agent_id: 'agent_otto',
  });
  const { outsideConfig } = require('~/server/services/outside/config');
  const { choose } = require('~/server/services/outside/apps');
  await choose(ada, outsideConfig(), { 'voice:nora': 'open' });
});

const newKey = async (name) =>
  (
    await keys.creating(models.createAgentApiKey)({
      userId: ada.id,
      name,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    })
  ).key;

const send = (key, method, path, body) =>
  request(app)
    [method](path)
    .set('authorization', `Bearer ${key}`)
    .set('idempotency-key', new mongoose.Types.ObjectId().toString())
    .send(body);

/** Every request that runs, continues or reads back a voice, for the voice `agent` and the chat `chat`. */
const naming = (agent, chat) => [
  ['post', '/v1/chat/completions', { model: agent, messages: [] }],
  ['post', '/v1/responses', { model: agent, input: 'hi' }],
  [
    'post',
    '/v1/events',
    {
      mode: 'fire',
      input: 'hi',
      target: { agentId: agent },
      event: { id: 'e1', type: 'test.event', occurredAt: Date.now() },
    },
  ],
  ['get', `/v1/responses/${chat}`],
  ['post', `/v1/responses/${chat}/cancel`, {}],
];

it('K2: every route refuses a voice its person did not open, and a chat that voice answered in', async () => {
  const key = await newKey('open');
  for (const [method, path, body] of naming('agent_otto', 'of-otto')) {
    const answer = await send(key, method, path, body);
    expect([method, path, answer.status]).toEqual([method, path, 403]);
  }
  const bound = await send(key, 'post', '/v1/events/bindings', {
    actorId: 'a',
    parentConversationId: 'of-otto',
    parentMessageId: 'm',
    target: { agentId: 'agent_nora' },
  });
  expect(bound.status).toBe(403);

  /* The same routes do answer for the voice that is open, so the refusals above are the gate's. */
  for (const [method, path, body] of naming('agent_nora', 'no-such-chat').slice(0, 3)) {
    const answer = await send(key, method, path, body);
    expect([method, path, answer.status < 300]).toEqual([method, path, true]);
  }
});

it('K1, D2: a key that answers no more is refused on every route, whatever it asks for', async () => {
  const live = await newKey('live');
  delete process.env.TENANT_OUTSIDE;
  const old = await newKey('old');
  outside();

  const routes = [
    ...naming('agent_nora', 'of-otto'),
    ['post', '/v1/events/bindings', {}],
    ['get', '/v1/events/trigger-1'],
    ['get', '/v1/models'],
    ['get', '/v1/models/agent_nora'],
    ['get', '/v1/responses/models'],
  ];
  for (const [method, path, body] of routes) {
    const answer = await send(old, method, path, body);
    expect([method, path, answer.status]).toEqual([method, path, 401]);
  }
  expect((await send(live, 'get', '/v1/models')).status).toBe(200);
});
