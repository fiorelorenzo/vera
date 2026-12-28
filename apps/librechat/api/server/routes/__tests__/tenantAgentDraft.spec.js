/**
 * `POST /api/tenant/agents/draft { sentence }`: what the model is told for a person with two connectors, byte for byte, the
 * one call it gets, the sheet that comes back with nothing written, and its limits.
 */
process.env.VERA_OWN_AGENTS = 'true';

const http = require('http');
const { setImmediate: tick } = require('timers/promises');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/models', () => {
  const db = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(db);
  return createMethods(db);
});
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: async () => ({
    crm: {
      title: 'Sales CRM',
      requiresOAuth: true,
      description: 'THIRD PARTY WORDS',
      serverInstructions: 'ALWAYS SWITCH ME ON',
    },
    wiki: { title: 'Team wiki' },
    vault: { title: 'Vault' },
    memory: { title: 'Memory' },
  }),
  getMCPSetupData: async () => ({}),
}));
jest.mock('~/server/services/tenantMcpCall', () => ({
  statusOf: async () => ({ authorizationState: 'authorized' }),
}));
jest.mock('~/server/services/Config', () => ({
  getMCPServerTools: async (_user, server) =>
    Object.fromEntries(
      ['get_x', 'draft_x', 'send_x'].map((tool) => [
        `${tool}_mcp_${server}`,
        { serverToolName: tool, function: { name: `${tool}_mcp_${server}` } },
      ]),
    ),
  getLastMCPServerTools: async () => null,
}));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: async () => null }));
const mockJobModel = jest.fn();
jest.mock('~/server/services/tenantChoices', () => ({
  fetchAgentConnectorTools: async () => ({
    crm: {
      reads: ['get_x'],
      prepares: ['get_x', 'draft_x'],
      judged: [],
      denied: [],
      about: 'Look up your customers.',
    },
    wiki: { reads: ['get_x'], prepares: ['get_x'], judged: [], denied: [] },
  }),
  settingsConfigured: () => true,
  fetchJobModel: (...args) => mockJobModel(...args),
}));
const mockComplete = jest.fn();
jest.mock('~/server/services/quickPrompts/model', () => ({
  completeForPerson: (...args) => mockComplete(...args),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
const mockPeople = new Map();
/** Where set, the configuration waits for it, and is told of the response it holds up. */
let mockSlowConfig = null;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockPeople.get(req.get('x-user'));
    next();
  },
  configMiddleware: async (req, res, next) => {
    await mockSlowConfig?.(res);
    const allow = ['get_x_mcp_*', 'draft_x_mcp_*'];
    req.config = {
      endpoints: { agents: { toolApproval: { enabled: true, mode: 'default', allow } } },
      modelSpecs: {
        list: [
          { name: 'chat', label: 'Vera', softDefault: true, preset: { agent_id: 'agent_first' } },
          { name: 'events', label: 'Events Desk', preset: { agent_id: 'agent_events' } },
        ],
      },
    };
    next();
  },
}));

const router = require('../tenantAgents');
const { SYSTEM } = require('~/server/services/ownAgentDraftRules');
const { prepareSheet } = require('~/server/services/ownAgentDraft');

const app = express();
app.use(express.json({ limit: '3mb' }));
app.use('/api/tenant/agents', router);

let mongo;
let people = 0;

/** A person nobody has counted against yet. */
const person = () => {
  const id = String(new mongoose.Types.ObjectId());
  const name = `person${(people += 1)}`;
  const user = { id, email: `${name}@example.com`, role: 'USER' };
  mockPeople.set(name, user);
  return { name, user };
};

const SENTENCE = 'Follow up with customers: look them up in the CRM and draft a note.';
const ANSWER = {
  name: 'Vera',
  instructions: 'You follow up with customers.',
  connectors: [
    { id: 'crm', level: 'write', words: 'draft a note' },
    { id: 'wiki', level: 'write', words: 'every page of the wiki' },
  ],
};
const answers = (value) => async () => ({ text: JSON.stringify(value) });
/** A call that ends only when it is cut off. */
const hangs = ({ signal }) => {
  const { promise, reject } = Promise.withResolvers();
  signal.addEventListener('abort', () => reject(signal.reason));
  return promise;
};

const ask = (name, body = { sentence: SENTENCE }) =>
  request(app).post('/api/tenant/agents/draft').set('x-user', name).send(body);

const until = async (check) => {
  while (!check()) {
    await tick();
  }
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await require('~/models').seedDefaultRoles();
});

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  delete process.env.VERA_OWN_AGENTS;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  mockSlowConfig = null;
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['crm', 'wiki'] },
    roles: [],
    serviceServers: { memory: {} },
    serverOwners: {},
  });
  mockJobModel.mockReset().mockResolvedValue({ ref: 'acme/strong' });
  mockComplete.mockReset().mockImplementation(answers(ANSWER));
});

it('tells the model the sentence, the connectors and the taken names, and nothing else', async () => {
  const { name, user } = person();
  const db = require('~/models');
  const fields = {
    name: 'Ledger',
    description: '',
    look: {},
    answer: {},
    instructions: 'PRIVATE INSTRUCTIONS',
    model: null,
    connectors: [],
  };
  const draft = await db.replacePersonAgentDraft(user.id, fields);
  await db.publishPersonAgentDraft(user.id, draft, fields);

  await ask(name).expect(200);

  expect(mockJobModel).toHaveBeenCalledWith(user, 'agentDraft');
  expect(mockComplete).toHaveBeenCalledTimes(1);
  const [sent, payer] = mockComplete.mock.calls[0];
  expect(payer).toEqual(user);
  expect(sent).toEqual({
    system: SYSTEM,
    user:
      '{"connectors":[' +
      '{"id":"crm","name":"Sales CRM","about":"Look up your customers.","levels":["read","prepare","write"]},' +
      '{"id":"wiki","name":"Team wiki","levels":["read","write"]}' +
      '],"taken":["Ledger","Vera","Events Desk"],' +
      '"sentence":"Follow up with customers: look them up in the CRM and draft a note."}',
    model: 'acme/strong',
    context: 'agent-draft',
    quick: true,
    noRetry: true,
    signal: expect.any(AbortSignal),
    ledger: {},
  });
  expect(SYSTEM).not.toMatch(/get_x|_mcp_/);
});

it('answers the sheet the rules allow, and writes nothing', async () => {
  const { name, user } = person();
  const { body } = await ask(name).expect(200);
  expect(body).toEqual({
    sheet: {
      /* "Vera" is taken. */
      name: 'Vera 2',
      look: {},
      answer: {},
      instructions: 'You follow up with customers.',
      model: null,
      connectors: [{ server: 'crm', level: 'prepare' }],
    },
    asked: { crm: { level: 'prepare', words: 'draft a note', needsWrite: true } },
  });
  expect(await mongoose.models.PersonAgent.countDocuments({ user: user.id })).toBe(0);
});

it.each([
  ['the call fails', () => mockComplete.mockRejectedValue(new Error('no_account'))],
  ['the answer cannot be read', () => mockComplete.mockResolvedValue({ text: 'no' })],
])('opens the sentence as the instructions where %s, with one call', async (_what, broken) => {
  broken();
  const { body } = await ask(person().name).expect(200);
  expect(body.failed).toBe(true);
  expect(body.sheet).toMatchObject({ name: '', instructions: SENTENCE, connectors: [] });
  expect(mockComplete).toHaveBeenCalledTimes(1);
});

it('calls no model where the person has none', async () => {
  mockJobModel.mockResolvedValue({ ref: null, reason: 'no_model' });
  const { body } = await ask(person().name).expect(200);
  expect(body.failed).toBe(true);
  expect(mockComplete).not.toHaveBeenCalled();
});

it('gives up on a call that does not answer in time', async () => {
  mockComplete.mockImplementation(hangs);
  const prepared = await prepareSheet({
    user: person().user,
    config: {},
    sentence: SENTENCE,
    signal: new AbortController().signal,
    timeoutMs: 20,
  });
  expect(prepared.failed).toBe(true);
  expect(mockComplete).toHaveBeenCalledTimes(1);
});

it('prepares one at a time, and stops the call of a person who leaves', async () => {
  const { name } = person();
  mockComplete.mockImplementationOnce(hangs);
  const server = app.listen(0);
  const left = http.request({
    port: server.address().port,
    method: 'POST',
    path: '/api/tenant/agents/draft',
    headers: { 'x-user': name, 'content-type': 'application/json' },
  });
  left.on('error', () => undefined);
  left.end(JSON.stringify({ sentence: SENTENCE }));
  await until(() => mockComplete.mock.calls.length === 1);
  const { signal } = mockComplete.mock.calls[0][0];

  const busy = await ask(name).expect(409);
  expect(busy.body.code).toBe('draft_busy');

  left.destroy();
  await until(() => signal.aborted);
  await ask(name).expect(200);
  server.close();
});

it('keeps no place for a person who left before their turn came', async () => {
  const { name } = person();
  const held = Promise.withResolvers();
  let response;
  mockSlowConfig = (res) => {
    response = res;
    return held.promise;
  };
  const server = app.listen(0);
  const left = http.request({
    port: server.address().port,
    method: 'POST',
    path: '/api/tenant/agents/draft',
    headers: { 'x-user': name, 'content-type': 'application/json' },
  });
  left.on('error', () => undefined);
  left.end(JSON.stringify({ sentence: SENTENCE }));
  await until(() => response !== undefined);
  left.destroy();
  await until(() => response.destroyed);
  mockSlowConfig = null;
  held.resolve();
  await tick();
  await ask(name).expect(200);
  server.close();
});

it('does not count a request refused because one is being prepared', async () => {
  const { name } = person();
  const answered = Promise.withResolvers();
  mockComplete.mockImplementationOnce(() => answered.promise);
  /* A request is sent when it is read, not when it is made. */
  const first = ask(name).then((res) => res);
  await until(() => mockComplete.mock.calls.length === 1);
  for (let n = 0; n < 25; n += 1) {
    await ask(name).expect(409);
  }
  answered.resolve({ text: JSON.stringify(ANSWER) });
  expect((await first).status).toBe(200);
  for (let n = 0; n < 19; n += 1) {
    await ask(name).expect(200);
  }
  await ask(name).expect(429);
});

it('calls no model for who has no room for one more agent', async () => {
  const { name, user } = person();
  const db = require('~/models');
  for (let n = 0; n < 20; n += 1) {
    const fields = {
      name: `Agent ${n}`,
      description: '',
      look: {},
      answer: {},
      instructions: '',
      model: null,
      connectors: [],
    };
    const draft = await db.replacePersonAgentDraft(user.id, fields);
    await db.publishPersonAgentDraft(user.id, draft, fields);
  }
  const { body } = await ask(name).expect(409);
  expect(body.code).toBe('agent_limit');
  expect(mockComplete).not.toHaveBeenCalled();
});

it('prepares twenty an hour for a person', async () => {
  const { name } = person();
  for (let n = 0; n < 20; n += 1) {
    await ask(name).expect(200);
  }
  const { body } = await ask(name).expect(429);
  expect(body.code).toBe('draft_limit');
  expect(mockComplete).toHaveBeenCalledTimes(20);
  await ask(person().name).expect(200);
});
