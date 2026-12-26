/**
 * TENANT-ONLY. A program key under the rules of everything outside (docs/outside-doors.md, "Keys for programs"): the voices its
 * person opened and nothing else, an end, a date for a key made before, one notice, and none of it with the feature off.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockNotice = jest.fn(async () => ({ ok: true }));
const mockRecords = new Map();
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  createResponseStorage: () => ({
    read: async (owner, id) =>
      mockRecords.get(id)?.userId === owner.userId ? mockRecords.get(id) : null,
  }),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  reportOutside: (...args) => mockNotice(...args),
}));
jest.mock('~/server/services/tenantAccess', () => ({
  canSee: () => true,
  canReachConnector: () => false,
  canUseVoice: () => true,
  tenantAccess: () => null,
  tenantActive: () => false,
  can: () => true,
}));
const mockMayLetIn = jest.fn(async () => true);
jest.mock('~/server/services/outside/access', () => ({
  mayLetIn: (...args) => mockMayLetIn(...args),
}));

const DAY = 24 * 60 * 60 * 1000;
const VOICES = [
  { id: 'nora', name: 'Nora', max: 'open' },
  { id: 'otto', name: 'Otto', max: 'open' },
  { id: 'shut', name: 'Shut', max: 'closed' },
];

let mongo;
let models;
let keys;
let person;

/** Turns the feature on or off, as a head started with it. */
const feature = (on, extra = {}) => {
  if (on) {
    process.env.TENANT_OUTSIDE = JSON.stringify({
      maxDays: 90,
      functions: {},
      voices: VOICES,
      ...extra,
    });
  } else {
    delete process.env.TENANT_OUTSIDE;
  }
};
const makeKey = (name, expiresAt = null) =>
  keys.creating(models.createAgentApiKey)({ userId: person.id, name, expiresAt });
const listed = async () => keys.listing(models.listAgentApiKeys)(person.id);
const open = (levels) => {
  const { outsideConfig } = require('~/server/services/outside/config');
  return require('~/server/services/outside/apps').choose(person, outsideConfig(), levels);
};

const SPECS = VOICES.map(({ id }) => ({ name: id, preset: { agent_id: `agent_${id}` } }));
const request = (body = {}, more = {}) => ({
  apiKeyId: 'key',
  headers: { authorization: 'Bearer sk-abc' },
  user: person,
  config: { modelSpecs: { list: SPECS } },
  body,
  params: {},
  ...more,
});
/** What the gate answers: `next` when it lets the request through, else the status. */
const gate = async (req) => {
  let answer;
  const res = { status: (code) => ({ json: () => (answer = code) }) };
  await keys.voiceGate(req, res, () => (answer = 'next'));
  return answer;
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  require('~/db/models');
  models = require('~/models');
  keys = require('~/server/services/outside/programKeys');
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  mockRecords.clear();
  await mongoose.connection.db.dropDatabase();
  person = { id: String(new mongoose.Types.ObjectId()), email: 'ada@example.com', role: 'USER' };
  mockNotice.mockClear();
  mockMayLetIn.mockResolvedValue(true);
  feature(true);
  process.env.BROWSER_GATE_KEY = 'gate';
  process.env.DOMAIN_SERVER = 'https://vera.example.com';
});

afterAll(() => {
  delete process.env.TENANT_OUTSIDE;
  delete process.env.BROWSER_GATE_KEY;
});

it('K2: reaches the voices its person opened, as they are at each call, and nothing else', async () => {
  expect(await gate(request({ model: 'agent_nora' }))).toBe(403);
  await open({ 'voice:nora': 'open' });
  expect(await gate(request({ model: 'agent_nora' }))).toBe('next');
  expect(await gate(request({ target: { agentId: 'agent_nora' } }))).toBe('next');
  for (const model of ['agent_otto', 'agent_shut', 'agent_someone_elses']) {
    expect(await gate(request({ model }))).toBe(403);
  }
  feature(true, { voices: VOICES.map((voice) => ({ ...voice, max: 'closed' })) });
  expect(await gate(request({ model: 'agent_nora' }))).toBe(403);
  feature(true);
  mockMayLetIn.mockResolvedValue(false);
  expect(await gate(request({ model: 'agent_nora' }))).toBe(403);
});

it('K2: goes on from no conversation, and reads back none, of a voice it does not reach', async () => {
  await open({ 'voice:nora': 'open' });
  const { Conversation, Message } = mongoose.models;
  for (const voice of ['nora', 'otto']) {
    await Conversation.create({
      conversationId: `chat-${voice}`,
      user: person.id,
      endpoint: 'agents',
      agent_id: `agent_${voice}`,
    });
  }
  await Message.create({ messageId: 'resp-otto', conversationId: 'chat-otto', user: person.id });
  const ask = { model: 'agent_nora' };
  expect(await gate(request({ ...ask, conversation_id: 'chat-nora' }))).toBe('next');
  expect(await gate(request({ ...ask, conversation_id: 'a-new-one' }))).toBe('next');
  expect(await gate(request({ ...ask, conversation_id: 'chat-otto' }))).toBe(403);
  expect(await gate(request({ ...ask, previous_response_id: 'resp-otto' }))).toBe(403);
  expect(await gate(request(undefined, { params: { id: 'resp-otto' } }))).toBe(403);
});

it('judges a response made in the background by its own record, and refuses one nothing tells of', async () => {
  await open({ 'voice:nora': 'open' });
  for (const voice of ['nora', 'otto']) {
    mockRecords.set(`bg-${voice}`, { userId: person.id, agentId: `agent_${voice}` });
  }
  const reading = (id) => gate(request(undefined, { params: { id } }));
  expect(await reading('bg-nora')).toBe('next');
  expect(await reading('bg-otto')).toBe(403);
  expect(await reading('resp-nobody-knows')).toBe(403);
  const goingOn = { model: 'agent_nora', previous_response_id: 'resp-nobody-knows' };
  expect(await gate(request(goingOn))).toBe(403);
});

it('narrows nothing with the feature off, a key bound to a channel, or a request with no key', async () => {
  const bound = request(
    { model: 'agent_otto' },
    { headers: { authorization: 'Bearer sk-bound-x' } },
  );
  expect(await gate(bound)).toBe('next');
  expect(await gate(request({ model: 'agent_otto' }, { apiKeyId: undefined }))).toBe('next');
  feature(false);
  expect(await gate(request({ model: 'agent_otto' }))).toBe('next');
});

it('D1: asks a new key for an end within a year, unless the administrator allows none', () => {
  const answer = (expiresAt) => {
    let status = 'next';
    keys.requireEnd(
      { body: { expiresAt } },
      { status: (code) => ({ json: () => (status = code) }) },
      () => {},
    );
    return status;
  };
  const in_ = (days) => new Date(Date.now() + days * DAY).toISOString();
  expect([answer(), answer(in_(-1)), answer('never'), answer(in_(400))]).toEqual([
    400, 400, 400, 400,
  ]);
  expect([answer(in_(30)), answer(in_(365))]).toEqual(['next', 'next']);
  feature(true, { keysWithoutEnd: true });
  expect([answer(), answer(in_(400))]).toEqual(['next', 'next']);
  feature(false);
  expect(answer()).toBe('next');
});

it('a key made before the rules stops with the feature on, is counted before, and comes back with it off', async () => {
  feature(false);
  const before = await makeKey('script');
  expect(await listed()).toEqual([expect.objectContaining({ id: before.id, old: true })]);
  expect((await listed())[0]).not.toHaveProperty('closed');
  expect(await keys.isClosed(before.id)).toBe(false);
  const bound = await models.createAgentApiKey({ userId: person.id, name: 'channel' });
  await mongoose.models.AgentApiKey.updateOne({ _id: bound.id }, { keyPrefix: 'sk-bound-abc' });
  await models.createAgentApiKey({ userId: String(new mongoose.Types.ObjectId()), name: 'theirs' });
  expect(await keys.closing()).toEqual({ keys: 2, people: 2 });

  feature(true);
  expect(await keys.isClosed(before.id)).toBe(true);
  const after = await makeKey('new one', new Date(Date.now() + 90 * DAY));
  expect(await keys.isClosed(after.id)).toBe(false);
  const byId = new Map((await listed()).map((key) => [key.id, key]));
  expect(byId.get(before.id)).toMatchObject({ old: true, closed: true });
  expect(byId.get(after.id)).not.toHaveProperty('old');
  expect(byId.get(bound.id)).not.toHaveProperty('old');

  feature(false);
  expect(await keys.isClosed(before.id)).toBe(false);
});

it('tells once of a key that ends within a week', async () => {
  await mongoose.models.User.create({ _id: person.id, email: person.email, provider: 'local' });
  const soon = await makeKey('soon', new Date(Date.now() + 3 * DAY));
  await makeKey('later', new Date(Date.now() + 60 * DAY));
  await keys.sweep();
  await keys.sweep();
  expect(mockNotice.mock.calls.map(([, report]) => report)).toEqual([
    { kind: 'ending', name: 'soon', id: soon.id },
  ]);
});
