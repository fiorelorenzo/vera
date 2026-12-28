/**
 * `/api/tenant/agents` over the head's own records: a person makes, saves and deletes their own agents and nobody else's (an
 * administrator included), keeps only connectors they reach and ids the head knows, and the limits hold when two saves come
 * at once.
 */
process.env.VERA_OWN_AGENTS = 'true';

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
const mockConfigs = jest.fn();
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: (...args) => mockConfigs(...args),
  getMCPSetupData: async () => ({}),
}));
jest.mock('~/server/services/tenantMcpCall', () => ({
  statusOf: async () => ({ authorizationState: 'authorized' }),
}));
/* What the person's connectors list, and what Settings says of it: the levels of the options come from the two. */
const mockTools = (server) =>
  Object.fromEntries(
    ['get_x', 'draft_x', 'send_x'].map((tool) => [
      `${tool}_mcp_${server}`,
      { serverToolName: tool, function: { name: `${tool}_mcp_${server}` } },
    ]),
  );
jest.mock('~/server/services/Config', () => ({
  getMCPServerTools: async (_user, server) => (server === 'adamail' ? null : mockTools(server)),
  getLastMCPServerTools: async () => null,
}));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: async () => null }));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchAgentConnectorTools: async () => ({
    crm: { reads: ['get_x'], prepares: ['get_x', 'draft_x'], judged: [], denied: [] },
  }),
}));
/* The permission service's imports reach the app's configuration, which these specs have none of. */
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
const mockGranted = new Set(['acme/granted']);
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: (ref) => (ref.startsWith('acme/') ? { id: ref } : null),
  mayPick: async (_user, ref) => mockGranted.has(ref),
}));
const mockPeople = new Map();
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockPeople.get(req.get('x-user'));
    next();
  },
  configMiddleware: (req, _res, next) => {
    const allow = ['get_x_mcp_*', 'draft_x_mcp_*'];
    req.config = {
      endpoints: { agents: { toolApproval: { enabled: true, mode: 'default', allow } } },
    };
    next();
  },
}));

const router = require('../tenantAgents');
const { GUEST_ROLE } = require('~/server/services/guestRole');

const app = express();
/* As the head does before any route. */
app.use(express.json({ limit: '3mb' }));
app.use('/api/tenant/agents', router);

const person = (name, role = 'USER') => {
  const id = String(new mongoose.Types.ObjectId());
  mockPeople.set(name, { id, email: `${name}@example.com`, role });
  return id;
};

const as = (user) => {
  const send = (method, path, body) =>
    request(app)[method](`/api/tenant/agents${path}`).set('x-user', user).send(body);
  return {
    get: (path = '') => send('get', path),
    post: (path, body) => send('post', path, body),
    put: (body) => send('put', '/draft', body),
    remove: (path) => send('delete', path),
    save: () => send('post', '/draft/save'),
    /** A saved agent of this name. */
    make: async (name, changes = {}) => {
      await send('post', '/draft', { empty: true }).expect(200);
      await send('put', '/draft', { name, ...changes }).expect(200);
      return (await send('post', '/draft/save').expect(200)).body.agent;
    },
  };
};

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  const db = require('~/models');
  await db.seedDefaultRoles();
  /* What the sync leaves: the first voice's agent, and an administrator's base that names it. */
  const admin = await mongoose.models.User.create({ email: 'sync@example.com', role: 'ADMIN' });
  const agent = { author: admin._id, provider: 'anthropic', model: 'claude-test' };
  await db.createAgent({ ...agent, id: 'agent_first', name: 'Vera' });
  await db.createAgent({
    ...agent,
    id: 'agent_base',
    name: 'Base of personal agents',
    category: 'own-base',
    instructions: 'BASE',
    subagents: { enabled: false, allowSelf: false, agent_ids: ['agent_first'] },
  });
});

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  delete process.env.VERA_OWN_AGENTS;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['crm', 'wiki'] },
    roles: [],
    serviceServers: { memory: {} },
    serverOwners: { adamail: 'ada@example.com' },
  });
  mockConfigs.mockResolvedValue({
    crm: { title: 'Sales CRM', requiresOAuth: true },
    wiki: { title: 'Team wiki', iconPath: '/wiki.svg' },
    vault: { title: 'Vault' },
    memory: { title: 'Memory' },
    adamail: { title: 'Ada mail' },
  });
  await mongoose.models.PersonAgent.deleteMany({});
  mockPeople.clear();
  mockGranted.add('acme/granted');
  person('ada');
  person('bea');
  person('root', 'ADMIN');
});

it('offers the connectors the person reaches, none of the installation', async () => {
  const { body } = await as('ada').get('/options').expect(200);
  const none = (why) => ({ levels: [], missing: { read: why, prepare: why, write: why } });
  expect(body.connectors).toEqual([
    {
      server: 'adamail',
      label: 'Ada mail',
      logo: expect.any(String),
      mine: true,
      ...none('not_listed'),
    },
    {
      server: 'crm',
      label: 'Sales CRM',
      logo: expect.any(String),
      mine: true,
      levels: ['read', 'prepare', 'write'],
      missing: {},
    },
    {
      server: 'wiki',
      label: 'Team wiki',
      logo: '/wiki.svg',
      mine: false,
      ...none('not_classified'),
    },
  ]);
  expect(JSON.stringify(body)).not.toContain('send_x');
  expect((await as('bea').get('/options')).body.connectors.map((c) => c.server)).toEqual([
    'crm',
    'wiki',
  ]);
});

it('saves a draft as a listed agent, any character allowed', async () => {
  const agent = await as('ada').make('  Scout  ', {
    description: 'Reads the CRM',
    look: { character: 'fox', glasses: true, color: null },
    answer: { tone: 'direct' },
    instructions: 'Line one\nline two',
    model: 'acme/granted',
    connectors: [{ server: 'crm' }, { server: 'wiki', level: 'write' }],
  });
  expect(agent).toMatchObject({
    state: 'live',
    name: 'Scout',
    look: { character: 'fox', glasses: true },
    answer: { tone: 'direct' },
    model: 'acme/granted',
    connectors: [
      { server: 'crm', level: 'read' },
      { server: 'wiki', level: 'write' },
    ],
  });
  const { body } = await as('ada').get().expect(200);
  expect(body.agents.map((each) => each.id)).toEqual([agent.id]);
  expect(body.draft).toBeNull();
});

it('keeps only the connectors reached now and names the others, at the draft and at the save', async () => {
  const ada = as('ada');
  await ada.post('/draft', { empty: true });
  const changed = await ada
    .put({
      name: 'Scout',
      connectors: ['crm', 'vault', 'memory', 'nowhere', 'wiki'].map((server) => ({ server })),
    })
    .expect(200);
  expect(changed.body.dropped).toEqual(['vault', 'memory', 'nowhere']);
  mockConfigs.mockResolvedValue({ crm: { title: 'Sales CRM' } });
  const saved = await ada.save().expect(200);
  expect(saved.body.dropped).toEqual(['wiki']);
  expect(saved.body.agent.connectors).toEqual([{ server: 'crm', level: 'read' }]);
});

it('keeps on a saved agent a connector no longer reached, and gives it to no other', async () => {
  const ada = as('ada');
  await ada.post('/draft', { empty: true });
  await ada.put({ name: 'Scout', connectors: [{ server: 'crm' }, { server: 'wiki' }] }).expect(200);
  const { agent } = (await ada.save().expect(200)).body;
  mockConfigs.mockResolvedValue({ crm: { title: 'Sales CRM' } });

  const edit = await ada.post('/draft', { edit: agent.id }).expect(200);
  expect(edit.body.dropped).toEqual([]);
  const changed = await ada.put({ connectors: [{ server: 'crm' }, { server: 'wiki' }] });
  expect(changed.body.dropped).toEqual([]);
  const saved = await ada.save().expect(200);
  expect(saved.body.dropped).toEqual([]);
  expect(saved.body.agent.connectors.map(({ server }) => server)).toEqual(['crm', 'wiki']);

  const copy = await ada.post('/draft', { from: agent.id }).expect(200);
  expect(copy.body.dropped).toEqual(['wiki']);
  const other = await ada.put({ name: 'Other', connectors: [{ server: 'wiki' }] }).expect(200);
  expect(other.body.dropped).toEqual(['wiki']);
});

it.each([
  [{ name: 'two\nlines' }, 'line_break'],
  [{ name: 'two\u2028lines' }, 'line_break'],
  [{ name: 'x'.repeat(41) }, 'too_long'],
  [{ description: 'x'.repeat(161) }, 'too_long'],
  [{ instructions: 'x'.repeat(8001) }, 'too_long'],
  [{ look: { character: 'nobody' } }, 'unknown_value'],
  [{ answer: { mood: 'sunny' } }, 'unknown_value'],
  [{ model: 'acme/other' }, 'unknown_model'],
  [{ model: 'elsewhere/granted' }, 'unknown_model'],
  [{ connectors: [{ server: 'crm', level: 'all' }] }, 'invalid'],
  [{ state: 'live' }, 'invalid'],
])('refuses %j', async (change, code) => {
  await as('ada').post('/draft', { empty: true });
  const res = await as('ada').put(change).expect(400);
  expect(res.body.code).toBe(code);
});

it('names the field a refusal is about, where one request carries several', async () => {
  await as('ada').post('/draft', { empty: true });
  const res = await as('ada')
    .put({ name: 'Scout', instructions: 'x'.repeat(8001) })
    .expect(400);
  expect(res.body).toMatchObject({ code: 'too_long', field: 'instructions' });
});

it('holds an agent to thirty connectors', async () => {
  const servers = Array.from({ length: 31 }, (_, n) => `s${n}`);
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [],
  });
  mockConfigs.mockResolvedValue(Object.fromEntries(servers.map((name) => [name, {}])));
  await as('ada').post('/draft', { empty: true });
  const res = await as('ada')
    .put({ connectors: servers.map((server) => ({ server })) })
    .expect(400);
  expect(res.body.code).toBe('too_many_connectors');
});

it('refuses a list of servers too long to name back', async () => {
  await as('ada').post('/draft', { empty: true });
  const connectors = Array.from({ length: 101 }, (_, n) => ({ server: `nowhere-${n}` }));
  const res = await as('ada').put({ connectors }).expect(400);
  expect(res.body.code).toBe('too_many_connectors');
});

it('judges the model again at the save', async () => {
  await as('ada').post('/draft', { empty: true });
  await as('ada').put({ name: 'Scout', model: 'acme/granted' }).expect(200);
  mockGranted.delete('acme/granted');
  expect((await as('ada').save().expect(400)).body.code).toBe('unknown_model');
  expect((await as('ada').get()).body.agents).toEqual([]);
});

it('refuses a save with no name and a second agent of the same name, not another person’s', async () => {
  const ada = as('ada');
  await ada.post('/draft', { empty: true });
  expect((await ada.save().expect(400)).body.code).toBe('name_required');
  await ada.make('Scout');
  await ada.post('/draft', { empty: true });
  await ada.put({ name: ' SCOUT ' });
  expect((await ada.save().expect(409)).body.code).toBe('name_taken');
  expect((await ada.get()).body.draft.name).toBe('SCOUT');
  await as('bea').make('Scout');
});

it('copies an agent under a free name, and edits one in place', async () => {
  const ada = as('ada');
  const scout = await ada.make('Scout', { instructions: 'watch' });
  const copy = await ada.post('/draft', { from: scout.id }).expect(200);
  expect(copy.body.draft).toMatchObject({ name: 'Scout 2', instructions: 'watch' });
  expect(copy.body.draft.draftOf).toBeUndefined();

  const edit = await ada.post('/draft', { edit: scout.id }).expect(200);
  expect(edit.body.draft.draftOf).toBe(scout.id);
  await ada.put({ instructions: 'watch closely' });
  expect((await ada.get()).body.agents[0].instructions).toBe('watch');
  expect((await ada.save().expect(200)).body.agent).toMatchObject({
    id: scout.id,
    instructions: 'watch closely',
  });
  expect((await ada.get()).body.agents).toHaveLength(1);
});

it('copies under a name no agent reads as, never cutting a character in two', async () => {
  const ada = as('ada');
  const cafe = await ada.make('Caf\u00e9');
  await ada.make('Cafe\u0301 2');
  const copy = await ada.post('/draft', { from: cafe.id }).expect(200);
  expect(copy.body.draft.name).toBe('Caf\u00e9 3');
  const long = await ada.make(`${'x'.repeat(37)}\u{1F98A}y`);
  const cut = await ada.post('/draft', { from: long.id }).expect(200);
  expect(cut.body.draft.name).toBe(`${'x'.repeat(37)} 2`);
});

it('keeps one draft, discards it, and deletes an agent with the draft editing it', async () => {
  const ada = as('ada');
  const scout = await ada.make('Scout');
  await ada.post('/draft', { empty: true });
  await ada.post('/draft', { edit: scout.id });
  expect(await mongoose.models.PersonAgent.countDocuments({ state: 'draft' })).toBe(1);
  await ada.remove(`/${scout.id}`).expect(200);
  expect((await ada.get()).body).toEqual({ agents: [], draft: null });
  await ada.post('/draft', { empty: true });
  await ada.remove('/draft').expect(200);
  expect((await ada.get()).body.draft).toBeNull();
  expect((await ada.put({ name: 'x' }).expect(404)).body.code).toBe('no_draft');
});

it('keeps each person to their own draft, an administrator too', async () => {
  await as('ada').post('/draft', { empty: true });
  await as('ada').put({ name: 'Hers' });
  for (const user of ['bea', 'root']) {
    expect((await as(user).get()).body.draft).toBeNull();
    expect((await as(user).put({ name: 'x' }).expect(404)).body.code).toBe('no_draft');
    expect((await as(user).save().expect(404)).body.code).toBe('no_draft');
    await as(user).remove('/draft').expect(200);
    await as(user).post('/draft', { empty: true }).expect(200);
    await as(user).put({ name: user }).expect(200);
  }
  expect((await as('ada').get()).body.draft.name).toBe('Hers');
  expect((await as('bea').get()).body.draft.name).toBe('bea');
});

it('leaves the draft of another agent when one is deleted', async () => {
  const ada = as('ada');
  const scout = await ada.make('Scout');
  const other = await ada.make('Other');
  await ada.post('/draft', { edit: other.id });
  await ada.remove(`/${scout.id}`).expect(200);
  expect((await ada.get()).body.draft.draftOf).toBe(other.id);
});

it('publishes or drops a draft only as it was read', async () => {
  const db = require('~/models');
  const { id } = mockPeople.get('ada');
  await as('ada').post('/draft', { empty: true });
  const read = await db.getPersonAgentDraft(id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await db.updatePersonAgentDraft(id, { name: 'Changed' });
  expect(await db.publishPersonAgentDraft(id, read, { ...read, name: 'Stale' })).toBeNull();
  expect(await db.deletePersonAgentDraft(id, read)).toBe(false);
  expect((await db.getPersonAgentDraft(id)).name).toBe('Changed');
});

it('answers a code, never a failure, to many drafts asked at once', async () => {
  const answers = await Promise.all(
    Array.from({ length: 6 }, () => as('ada').post('/draft', { empty: true })),
  );
  for (const res of answers) {
    expect([200, 409]).toContain(res.status);
  }
  expect(await mongoose.models.PersonAgent.countDocuments({ state: 'draft' })).toBe(1);
});

it('finds nothing of another person’s, for an administrator too', async () => {
  const scout = await as('ada').make('Scout');
  for (const user of ['bea', 'root']) {
    await as(user).post('/draft', { from: scout.id }).expect(404);
    await as(user).post('/draft', { edit: scout.id }).expect(404);
    await as(user).remove(`/${scout.id}`).expect(404);
    expect((await as(user).get()).body).toEqual({ agents: [], draft: null });
  }
  await as('ada').remove('/not-an-id').expect(404);
  expect((await as('ada').get()).body.agents).toHaveLength(1);
});

it('holds a person to twenty agents', async () => {
  const ada = as('ada');
  await ada.make('one');
  const { id } = mockPeople.get('ada');
  await mongoose.models.PersonAgent.insertMany(
    Array.from({ length: 19 }, (_, n) => ({
      user: id,
      state: 'live',
      name: `a${n}`,
      nameKey: `a${n}`,
    })),
  );
  await ada.post('/draft', { empty: true });
  await ada.put({ name: 'too many' });
  expect((await ada.save().expect(409)).body.code).toBe('agent_limit');
});

it('makes one agent out of two saves at once, and one draft out of two at once', async () => {
  const ada = as('ada');
  await Promise.all([
    ada.post('/draft', { empty: true }).expect(200),
    ada.post('/draft', { empty: true }).expect(200),
  ]);
  expect(await mongoose.models.PersonAgent.countDocuments({ state: 'draft' })).toBe(1);
  await ada.put({ name: 'Scout' });
  const statuses = (await Promise.all([ada.save(), ada.save()])).map((res) => res.status);
  expect(statuses.filter((status) => status === 200)).toHaveLength(1);
  expect((await ada.get()).body.agents).toHaveLength(1);
});

it('does not draft from a sentence yet', async () => {
  const res = await as('ada').post('/draft', { sentence: 'watch my mail' }).expect(501);
  expect(res.body.code).toBe('not_built');
});

it('has nothing for a guest, nor for anybody while the switch is off', async () => {
  person('gus', GUEST_ROLE);
  await as('gus').get().expect(404);
  await as('gus').post('/draft', { empty: true }).expect(404);
  delete process.env.VERA_OWN_AGENTS;
  await as('ada').get().expect(404);
  await as('ada').post('/draft', { empty: true }).expect(404);
  process.env.VERA_OWN_AGENTS = 'true';
});
