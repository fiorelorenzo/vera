/**
 * The move from the old builder (`ownAgentImport.js`) over a real database: two people and the sync account, twenty-two old
 * agents of one of them, one of the same name as an agent they have, one shared, one with what an agent no longer holds, a
 * scheduled chat, a project, a chat waiting on an approval; run again, stopped after every step, run by two heads at once, and
 * with the switch off again.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('~/models', () => {
  const db = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(db);
  return createMethods(db);
});
const mockConfigs = {
  crm: { title: 'Sales CRM' },
  wiki: { title: 'Team wiki' },
  memory: { title: 'Memory' },
};
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: async () => mockConfigs,
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchChoices: async () => [],
  settingsConfigured: () => false,
}));
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: () => null,
  refOfAgent: (agent) => `anthropic/${agent.model}`,
  mayPick: async (_user, ref) => ref === 'anthropic/claude-granted',
}));

const { actionDelimiter } = require('librechat-data-provider');
const { installationWork } = require('@librechat/data-schemas');
const moved = require('../ownAgentImport');
const agents = require('../tenantOwnAgents');
const { asRun } = require('../ownAgents');
const { grantPermission } = require('../PermissionService');
const db = require('~/models');

const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
const person = (n, email, role = 'USER') => ({ _id: id(n), id: String(id(n)), email, role });
const ada = person(1, 'ada@example.com');
const bea = person(2, 'bea@example.com');
const sync = person(3, 'vera-sync@example.com', 'ADMIN');
const guest = person(4, 'gil@outside.test', 'GUEST');
const gone = person(5, 'lee@example.com');
const erased = person(6, 'erased@example.com');

const CONFIG = {
  modelSpecs: {
    list: [{ name: 'chat', label: 'Vera', preset: { agent_id: 'agent_first' } }],
  },
};
const OLD = Array.from({ length: 22 }, (_, i) => `agent_old_${String(i + 1).padStart(2, '0')}`);
const busyChats = new Set();
const deps = {
  config: async () => CONFIG,
  busy: async (conversationId) => busyChats.has(conversationId),
};
const run = (more) => moved.importOldAgents({ ...deps, ...more });
const all = (work) => installationWork('maintenance', work);
const collection = (name) => mongoose.models[name].collection;

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await db.seedDefaultRoles();
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 120000);

afterAll(async () => {
  delete process.env.VERA_OWN_AGENTS;
  delete process.env.TENANT_ACCESS;
  delete process.env.TENANT_VOICE_AGENTS;
  await mongoose.disconnect();
  await mongo.stop();
});

async function oldAgent(agentId, author, more = {}) {
  return db.createAgent({
    id: agentId,
    name: `Old ${agentId.slice(-2)}`,
    author: author._id,
    provider: 'anthropic',
    model: 'claude-test',
    instructions: `Do ${agentId}.`,
    tools: ['list_issues_mcp_crm'],
    ...more,
  });
}

const chat = (conversationId, user, agentId, at) =>
  collection('Conversation').insertOne({
    conversationId,
    user: user.id,
    agent_id: agentId,
    endpoint: 'agents',
    createdAt: at,
    updatedAt: at,
  });

/** The installation before the import: everything a person made with the old builder, and what the sync made. */
async function world() {
  await Promise.all(
    [
      'User',
      'Agent',
      'AclEntry',
      'PersonAgent',
      'Conversation',
      'Schedule',
      'Preset',
      'ChatProject',
      'ResourceLock',
    ].map((name) => collection(name).deleteMany({})),
  );
  busyChats.clear();
  process.env.VERA_OWN_AGENTS = 'true';
  await collection('User').insertMany(
    [ada, bea, sync, guest, gone].map(({ _id, email, role }) => ({
      _id,
      email,
      role,
      name: email.split('@')[0],
      provider: 'local',
      ...(email === gone.email && { accessEndedAt: new Date() }),
    })),
  );
  await oldAgent('agent_first', sync, { name: 'Vera', tools: ['ask_user_question'] });
  await oldAgent('agent_base', sync, {
    name: 'Base',
    category: 'own-base',
    instructions: 'RULES',
    subagents: { enabled: false, allowSelf: false, agent_ids: ['agent_first'] },
  });
  await db.importPersonAgent(
    ada.id,
    String(id(100)),
    {
      name: 'Scout',
      description: '',
      look: {},
      answer: {},
      instructions: '',
      model: null,
      connectors: [],
    },
    new Date('2026-01-01'),
  );
  for (const [i, agentId] of OLD.entries()) {
    const at = new Date(Date.UTC(2026, 5, 30 - i));
    const extra = {};
    if (i === 0) {
      extra.name = 'scout';
    }
    if (i === 2) {
      Object.assign(extra, {
        model: 'claude-other',
        tools: [
          'list_issues_mcp_crm',
          'search_mcp_wiki',
          'file_search',
          'execute_code',
          `get${actionDelimiter}weather.test`,
        ],
        actions: ['weather.test_action_1'],
        tool_resources: { file_search: { file_ids: ['file-1'] } },
        subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_old_04'] },
        conversation_starters: ['Start'],
      });
    }
    await oldAgent(agentId, ada, extra);
    await chat(`chat-${agentId}`, ada, agentId, at);
  }
  const shared = await all(() => db.getAgent({ id: 'agent_old_02' }));
  await grantPermission({
    principalType: 'user',
    principalId: bea.id,
    resourceType: 'agent',
    resourceId: shared._id,
    accessRoleId: 'agent_viewer',
    grantedBy: ada.id,
  });
  await chat('chat-bea', bea, 'agent_old_02', new Date('2026-06-01'));
  await chat('chat-waiting', ada, 'agent_old_04', new Date('2026-05-01'));
  busyChats.add('chat-waiting');
  await collection('Schedule').insertOne({ id: 's1', user: ada._id, agent_id: 'agent_old_01' });
  await collection('Preset').insertOne({ presetId: 'p1', user: ada.id, agent_id: 'agent_old_01' });
  await collection('ChatProject').insertOne({ user: ada.id, name: 'P', voice: 'agent_old_01' });
  await collection('User').updateOne(
    { _id: ada._id },
    {
      $set: {
        favorites: [{ agentId: 'agent_old_01' }, { agentId: 'agent_first' }],
        pinnedOrder: ['agent:agent_old_01', 'convo:x'],
      },
    },
  );
  await oldAgent('agent_guest', guest);
  await oldAgent('agent_gone', gone);
  await oldAgent('agent_erased', erased);
}

/** Every reference and record, with the random record ids read as the name of their agent. */
async function snapshot() {
  const records = await collection('PersonAgent').find().sort({ name: 1 }).toArray();
  const names = new Map(records.map((record) => [String(record._id), record.name]));
  const read = (value) =>
    String(value).replace(
      /(agent_own_|own-)([0-9a-f]{24})/g,
      (_m, prefix, rid) => `${prefix}<${names.get(rid)}>`,
    );
  const rows = async (name, fields) =>
    (await collection(name).find().toArray())
      .map((row) => fields.map((field) => read(JSON.stringify(row[field] ?? null))).join(' '))
      .sort();
  const users = await collection('User')
    .find({}, { projection: { email: 1, favorites: 1, pinnedOrder: 1, agentImport: 1 } })
    .sort({ email: 1 })
    .toArray();
  return {
    records: records.map(({ name, connectors, model, instructions, state }) => ({
      name,
      state,
      model,
      instructions,
      connectors: connectors.map(({ server, level }) => `${server}:${level}`),
    })),
    documents: (
      await collection('Agent')
        .find({ id: /^agent_own_/ })
        .toArray()
    )
      .map((doc) => `${names.get(doc.id.slice('agent_own_'.length))} ${doc.tools.join(',')}`)
      .sort(),
    originals: (
      await collection('Agent')
        .find({ id: { $not: /^agent_own_/ } })
        .toArray()
    )
      .map((doc) => `${doc.id} ${read(JSON.stringify(doc.imported ?? null))}`)
      .map((line) => line.replace(/"record":"[0-9a-f]{24}"/, '"record":"set"'))
      .sort(),
    chats: await rows('Conversation', ['conversationId', 'agent_id']),
    schedules: await rows('Schedule', ['agent_id']),
    presets: await rows('Preset', ['agent_id']),
    projects: await rows('ChatProject', ['voice']),
    users: read(JSON.stringify(users.map(({ _id, ...rest }) => rest))),
  };
}

const noticeOf = (user) => moved.noticeFor(user, CONFIG);
const chatAgent = async (conversationId) =>
  (await collection('Conversation').findOne({ conversationId })).agent_id;
const recordNamed = async (name) =>
  (await db.listPersonAgents(ada.id)).find((record) => record.name === name);
const ownId = async (name) => `agent_own_${(await recordNamed(name)).id}`;
const stored = (agentId) => all(() => db.getAgent({ id: agentId }));
const turn = (user) => ({ user, headers: {}, config: CONFIG });

beforeEach(async () => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['crm'] },
    roles: [],
    serviceServers: { memory: {} },
    serverOwners: {},
  });
  process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_first: 'chat' });
  await world();
});

describe('the move from the old builder', () => {
  it('brings the twenty most recently used, and leaves the rest where they are', async () => {
    expect(await run()).toEqual({ deferred: 'busy' });

    const records = await db.listPersonAgents(ada.id);
    expect(records).toHaveLength(20);
    /* Made different from the one of that name they have, whatever its case. */
    expect(records.map((record) => record.name)).toEqual(
      expect.arrayContaining(['Scout', 'scout 2', 'Old 02', 'Old 19']),
    );
    expect(records.map((record) => record.name)).not.toContain('Old 20');
    const notice = await noticeOf(ada);
    expect(notice.waiting.map((each) => each.name).sort()).toEqual(['Old 20', 'Old 21', 'Old 22']);
    expect(notice.limit).toBe(20);
    /* A waiting one is the old document, untouched, and its chat stays on it. */
    expect((await stored('agent_old_22')).imported?.record).toBeUndefined();
    expect(await chatAgent('chat-agent_old_22')).toBe('agent_old_22');
  });

  it('keeps what an agent can hold and says what it cannot', async () => {
    await run();

    const record = await recordNamed('Old 03');
    expect(record).toMatchObject({
      instructions: 'Do agent_old_03.',
      model: null,
      look: {},
      answer: {},
      connectors: [{ server: 'crm', level: 'write' }],
    });
    const came = (await noticeOf(ada)).came.find((each) => each.name === 'Old 03');
    expect(came.lost).toEqual([
      'files',
      'actions',
      'code',
      'subagents',
      'starters',
      'model',
      'connector:Team wiki',
    ]);
    expect((await noticeOf(ada)).came.find((each) => each.name === 'Old 02').lost).toEqual([
      'sharing',
    ]);
    expect((await noticeOf(ada)).came.map((each) => each.name).sort()).toEqual([
      'Old 02',
      'Old 03',
    ]);
    /* The old document stays, marked, with what it held. */
    expect(await stored('agent_old_03')).toMatchObject({
      imported: { record: record.id, done: true, told: true },
      actions: ['weather.test_action_1'],
    });
    expect(await stored(`agent_own_${record.id}`)).toMatchObject({
      tools: ['sys__all__sys_mcp_crm'],
    });
  });

  it('moves the chats, the schedules, the presets, the favourites and the projects, a waiting chat apart', async () => {
    await run();
    const own = await ownId('scout 2');

    expect(await chatAgent('chat-agent_old_01')).toBe(own);
    expect(await chatAgent('chat-waiting')).toBe('agent_old_04');
    expect(await chatAgent('chat-agent_old_04')).toBe(await ownId('Old 04'));
    expect((await collection('Schedule').findOne({ id: 's1' })).agent_id).toBe(own);
    expect((await collection('Preset').findOne({ presetId: 'p1' })).agent_id).toBe(own);
    expect((await collection('ChatProject').findOne({ name: 'P' })).voice).toBe(
      own.replace('agent_own_', 'own-'),
    );
    const user = await collection('User').findOne({ _id: ada._id });
    expect(user.favorites.map((favorite) => favorite.agentId)).toEqual([own, 'agent_first']);
    expect(user.pinnedOrder).toEqual([`agent:${own}`, 'convo:x']);
    /* A chat keeps its place in the list. */
    expect((await collection('Conversation').findOne({ agent_id: own })).updatedAt).toEqual(
      new Date(Date.UTC(2026, 5, 30)),
    );

    /* The question answered, the next pass moves it. */
    busyChats.clear();
    expect(await run()).toEqual({});
    expect(await chatAgent('chat-waiting')).toBe(await ownId('Old 04'));
  });

  it('tells whoever had a shared one that it is theirs no longer, once', async () => {
    await run();
    await run();

    expect((await noticeOf(bea)).shared).toEqual([{ name: 'Old 02', by: 'ada' }]);
    /* Their chat is not moved to another person's agent, and no turn of theirs runs the old one. */
    expect(await chatAgent('chat-bea')).toBe('agent_old_02');
    expect(await asRun(turn(bea), await stored('agent_old_02'))).toBeNull();
    /* The author's own old agent still answers what was left open on it. */
    expect(await asRun(turn(ada), await stored('agent_old_02'))).not.toBeNull();

    await moved.dismissReport(bea);
    await run();
    expect(await noticeOf(bea)).toBeUndefined();
  });

  it('brings nothing of a guest, of somebody whose access ended or of an erased account', async () => {
    await run();

    for (const agentId of ['agent_guest', 'agent_gone', 'agent_erased']) {
      expect((await stored(agentId)).imported?.record).toBeUndefined();
    }
    expect(await collection('PersonAgent').countDocuments()).toBe(20);
    /* Erasure finds the old documents by their author, as before. */
    expect(await collection('Agent').countDocuments({ author: gone._id })).toBe(1);
  });

  it('changes nothing when run again', async () => {
    await run();
    const once = await snapshot();
    await run();
    expect(await snapshot()).toEqual(once);
  });

  it.each(['claim', 'record', 'document', 'notice', 'move', 'done'])(
    'is finished by the next run when stopped after %s',
    async (at) => {
      await run();
      const whole = await snapshot();
      await world();
      let stopped = 0;
      await run({
        step: async (step) => {
          if (step === at && ++stopped === 3) {
            throw new Error('the head stopped');
          }
        },
      });
      expect(stopped).toBe(3);
      await run();
      expect(await snapshot()).toEqual(whole);
    },
    60000,
  );

  it('is done by one head at a time, and two at once make no agent twice', async () => {
    await run();
    const whole = await snapshot();
    await world();
    const results = await Promise.all([run(), run()]);
    expect(results).toContainEqual({ deferred: 'locked' });
    await run();
    expect(await snapshot()).toEqual(whole);
  });

  it('waits for the sync to have written the base', async () => {
    await collection('Agent').deleteOne({ id: 'agent_base' });
    expect(await run()).toEqual({ deferred: 'no_base' });
    expect(await collection('PersonAgent').countDocuments()).toBe(1);
  });

  it('puts everything back when the switch is off again, and forward again when it is on', async () => {
    busyChats.clear();
    await run();
    const forward = await snapshot();
    /* A chat started on the new agent since, which names it by its voice too. */
    const own = await ownId('scout 2');
    await chat('chat-since', ada, own, new Date('2026-07-01'));
    await collection('Conversation').updateOne(
      { conversationId: 'chat-since' },
      { $set: { spec: own.replace('agent_own_', 'own-') } },
    );

    delete process.env.VERA_OWN_AGENTS;
    expect(await run()).toEqual({});

    for (const agentId of ['agent_old_01', 'agent_old_02', 'agent_old_04']) {
      expect(await chatAgent(`chat-${agentId}`)).toBe(agentId);
    }
    expect(await chatAgent('chat-waiting')).toBe('agent_old_04');
    const since = await collection('Conversation').findOne({ conversationId: 'chat-since' });
    expect([since.agent_id, since.spec]).toEqual(['agent_old_01', undefined]);
    expect((await collection('Schedule').findOne({ id: 's1' })).agent_id).toBe('agent_old_01');
    expect((await collection('Preset').findOne({ presetId: 'p1' })).agent_id).toBe('agent_old_01');
    const user = await collection('User').findOne({ _id: ada._id });
    expect(user.favorites.map((favorite) => favorite.agentId)).toEqual([
      'agent_old_01',
      'agent_first',
    ]);
    expect(user.pinnedOrder).toEqual(['agent:agent_old_01', 'convo:x']);
    /* The old agent runs as it always did, for its author and for whoever it is shared with. */
    const old = await stored('agent_old_01');
    expect(await asRun(turn(ada), old)).toBe(old);
    expect(await asRun(turn(bea), await stored('agent_old_02'))).not.toBeNull();

    await collection('Conversation').deleteOne({ conversationId: 'chat-since' });
    process.env.VERA_OWN_AGENTS = 'true';
    await run();
    expect((await snapshot()).chats).toEqual(forward.chats);
  });

  it('lets a waiting one be brought by hand where there is room, or left as it is', async () => {
    await run();
    await expect(agents.assertRoom(ada)).rejects.toMatchObject({ code: 'agent_limit' });
    await agents.deleteAgent(ada, (await recordNamed('Old 05')).id);

    const record = await moved.importByHand(ada, 'agent_old_21', CONFIG, deps);

    expect(record.name).toBe('Old 21');
    expect(await chatAgent('chat-agent_old_21')).toBe(`agent_own_${record.id}`);
    expect((await noticeOf(ada)).waiting.map((each) => each.name).sort()).toEqual([
      'Old 20',
      'Old 22',
    ]);
    /* Not theirs to bring: another's, or one already here. */
    expect(await moved.importByHand(bea, 'agent_old_20', CONFIG, deps)).toBeNull();
    expect(await moved.importByHand(ada, 'agent_old_21', CONFIG, deps)).toBeNull();

    await moved.leaveWaiting(ada, CONFIG);
    await moved.dismissReport(ada);
    expect(await noticeOf(ada)).toBeUndefined();
    await run();
    expect((await stored('agent_old_20')).imported?.record).toBeUndefined();
  });

  it('takes no former voice for the owner’s own where the owner’s account does the sync', async () => {
    await collection('User').updateOne({ _id: sync._id }, { $set: { email: 'owner@example.com' } });
    const former = await oldAgent('agent_former', sync, { name: 'Former voice' });
    await grantPermission({
      principalType: 'role',
      principalId: 'ADMIN',
      resourceType: 'agent',
      resourceId: former._id,
      accessRoleId: 'agent_viewer',
      grantedBy: sync.id,
    });
    await oldAgent('agent_owners', sync, { name: 'The owner’s' });

    await run();

    expect((await db.listPersonAgents(sync.id)).map((record) => record.name)).toEqual([
      'The owner’s',
    ]);
  });

  it('keeps a model the person may pick', async () => {
    await collection('Agent').updateOne(
      { id: 'agent_old_05' },
      { $set: { model: 'claude-granted' } },
    );
    await run();
    expect((await recordNamed('Old 05')).model).toBe('anthropic/claude-granted');
  });
});
