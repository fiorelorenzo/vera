/**
 * The agents of the old builder on the Agents page (`ownAgentOld.js`), over a real database: which are listed as a person's,
 * the sheet one of them fills, its delete, and that nothing of it changes when the switch goes on, a copy is saved and the
 * switch goes off.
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
  mail: { title: 'Mail' },
  files: { title: 'Files' },
  mute: { title: 'Mute' },
};
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: async () => mockConfigs,
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
/* What the Settings service says each tool does: a read, one that prepares, one that sends, one every voice denies; none
 * of `mute`'s. */
jest.mock('~/server/services/tenantChoices', () => ({
  fetchChoices: async () => [],
  settingsConfigured: () => false,
  fetchAgentConnectorTools: async (_user, listed) =>
    Object.fromEntries(
      Object.entries(listed)
        .filter(([server]) => server !== 'mute')
        .map(([server, tools]) => {
          const of = (...names) => tools.map(({ name }) => name).filter((n) => names.includes(n));
          return [
            server,
            {
              reads: of('list_issues', 'get_secret'),
              prepares: of('list_issues', 'get_secret', 'draft_issue'),
              judged: [],
              denied: of('purge_issue'),
            },
          ];
        }),
    ),
}));
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: () => null,
  refOfAgent: (agent) => `anthropic/${agent.model}`,
  mayPick: async (_user, ref) => ref === 'anthropic/claude-granted',
}));

const { actionDelimiter } = require('librechat-data-provider');
const { installationWork, tenantStorage } = require('@librechat/data-schemas');
const old = require('../ownAgentOld');
const agents = require('../tenantOwnAgents');
const { grantPermission } = require('../PermissionService');
const db = require('~/models');

const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
const person = (n, email, role = 'USER') => ({ _id: id(n), id: String(id(n)), email, role });
/* On a password installation the sync signs in as a person: the voices are theirs by author. */
const ada = person(1, 'ada@example.com', 'ADMIN');
const bea = person(2, 'bea@example.com');

/* `get_secret` only reads, and asks for a card. */
const CONFIG = {
  modelSpecs: { list: [] },
  endpoints: {
    agents: {
      toolApproval: {
        enabled: true,
        mode: 'default',
        allow: ['*_mcp_crm', '*_mcp_wiki', '*_mcp_mail', '*_mcp_mute'],
        ask: ['get_secret_mcp_crm'],
      },
    },
  },
};
const req = { user: ada, config: CONFIG };
/* Seeding only: it reads and writes past the door of people's own agents. */
const all = (work) => installationWork('maintenance', work);
/* As a route runs: in the asker's request, which `ownAgentDoor.ts` narrows by. */
const as = (user, work) => tenantStorage.run({ userId: user.id }, async () => await work());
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
  delete process.env.TENANT_SYNCED_AGENTS;
  await mongoose.disconnect();
  await mongo.stop();
});

const make = (agentId, author, more = {}) =>
  db.createAgent({
    id: agentId,
    name: agentId,
    author: author._id,
    provider: 'anthropic',
    model: 'claude-test',
    instructions: `Do ${agentId}.`,
    tools: [],
    ...more,
  });

const grant = (document, principalType, principalId, accessRoleId) =>
  all(() =>
    grantPermission({
      principalType,
      principalId,
      resourceType: 'agent',
      resourceId: document._id,
      accessRoleId,
      grantedBy: ada.id,
    }),
  );

beforeEach(async () => {
  await Promise.all(
    ['User', 'Agent', 'AclEntry', 'PersonAgent', 'Conversation', 'Schedule'].map((name) =>
      collection(name).deleteMany({}),
    ),
  );
  process.env.VERA_OWN_AGENTS = 'true';
  process.env.TENANT_SYNCED_AGENTS = JSON.stringify(['agent_first', 'agent_removed_voice']);
  await collection('User').insertMany(
    [ada, bea].map(({ _id, email, role }) => ({ _id, email, role, provider: 'local' })),
  );
  await make('agent_first', ada, { name: 'Vera', tools: ['ask_user_question'] });
  await make('agent_removed_voice', ada);
  await make('agent_helper', ada, { category: 'helper' });
  await make('agent_base', ada, {
    category: 'own-base',
    subagents: { enabled: false, allowSelf: false, agent_ids: ['agent_first'] },
  });
  await make('agent_hers', bea);
  /* Past the model, whose door keeps the ids of people's own agents to their service. */
  await collection('Agent').insertOne({
    id: `agent_own_${'a'.repeat(24)}`,
    name: 'Own',
    author: ada._id,
    createdAt: new Date('2026-01-01'),
  });
  await collection('Agent').updateMany({}, { $set: { createdAt: new Date('2026-01-01') } });
  await make('agent_just_synced', ada);
  const byRole = await make('agent_role', ada);
  await collection('Agent').updateOne(
    { id: 'agent_role' },
    { $set: { createdAt: new Date('2026-01-01') } },
  );
  await grant(byRole, 'role', 'USER', 'agent_viewer');
  const ledger = await make('agent_ledger', ada, {
    name: 'Ledger',
    tools: [
      'list_issues_mcp_crm',
      'list_issues_mcp_wiki',
      'draft_issue_mcp_wiki',
      'send_issue_mcp_mail',
      'list_issues_mcp_mute',
      'file_search',
      'execute_code',
      `get${actionDelimiter}weather.test`,
    ],
    memory_scope: 'agent',
    avatar: { filepath: '/images/a.png', source: 'local' },
    subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_hers'] },
    conversation_starters: ['Start here'],
    artifacts: 'default',
  });
  /* The old builder gives its author an owner grant. */
  await grant(ledger, 'user', ada.id, 'agent_owner');
  await collection('Agent').updateOne(
    { id: 'agent_ledger' },
    /* Past `createAgent`, which drops a skill that is not there. */
    { $set: { createdAt: new Date('2026-01-01'), skills: ['aaaaaaaaaaaaaaaaaaaaaaaa'] } },
  );
});

const listed = () => as(ada, async () => (await old.listOld(ada)).map((each) => each.id));

test('lists only what is positively the asker’s, one a role uses marked', async () => {
  expect(await listed()).toEqual(['agent_role', 'agent_ledger']);
  expect(await as(ada, () => old.listOld(ada))).toEqual([
    { id: 'agent_role', name: 'agent_role', byRole: true },
    { id: 'agent_ledger', name: 'Ledger' },
  ]);
});

test('says how many other people use one, by name, through a group and as everyone', async () => {
  const others = async () =>
    (await as(ada, () => old.listOld(ada))).find(({ id: each }) => each === 'agent_ledger').others;
  const ledger = await all(() => db.getAgent({ id: 'agent_ledger' }));
  await grant(ledger, 'user', bea.id, 'agent_viewer');
  const { insertedId } = await collection('Group').insertOne({
    name: 'crew',
    source: 'local',
    memberIds: [ada.id, bea.id, String(id(3))],
  });
  await grant(ledger, 'group', insertedId, 'agent_viewer');
  expect(await others()).toBe(2);
  await collection('User').insertMany(
    [4, 5, 6].map((n) => ({ _id: id(n), email: `p${n}@example.com`, provider: 'local' })),
  );
  await grant(ledger, 'public', undefined, 'agent_viewer');
  expect(await others()).toBe(4);
});

test('lists nothing where the head was told of no synced agent, or with the switch off', async () => {
  delete process.env.TENANT_SYNCED_AGENTS;
  expect(await listed()).toEqual([]);
  process.env.TENANT_SYNCED_AGENTS = '[]';
  expect(await listed()).toEqual([]);
  process.env.TENANT_SYNCED_AGENTS = JSON.stringify(['agent_first']);
  delete process.env.VERA_OWN_AGENTS;
  expect(await listed()).toEqual([]);
});

const sheetOf = (agentId) => as(ada, () => old.draftOld(req, agentId));

test('fills a sheet, unsaved, with each connector at the smallest level that covers its tools', async () => {
  const sheet = await sheetOf('agent_ledger');
  expect(sheet.draft).toMatchObject({ name: 'Ledger', instructions: 'Do agent_ledger.' });
  expect(sheet.draft.connectors.map(({ server, level }) => `${server}:${level}`).sort()).toEqual([
    'crm:read',
    'mail:write',
    'wiki:prepare',
  ]);
  expect(sheet.unchecked).toEqual(['mute']);
  expect(sheet.without.sort()).toEqual([
    'actions',
    'artifacts',
    'code',
    'files',
    'memory',
    'picture',
    'skills',
    'starters',
    'subagents',
  ]);
  expect(await db.listPersonAgents(ada.id)).toEqual([]);
});

test('leaves off a service none of whose tools is open', async () => {
  await collection('Agent').updateOne(
    { id: 'agent_ledger' },
    { $set: { tools: ['purge_issue_mcp_crm'], mcpServerNames: ['crm'] } },
  );
  const sheet = await sheetOf('agent_ledger');
  expect(sheet.draft.connectors).toEqual([]);
  expect(sheet.dropped).toEqual(['Sales CRM']);
});

test('counts a read that asks as a read, and leaves a tool every voice denies out of the level', async () => {
  await collection('Agent').updateOne(
    { id: 'agent_ledger' },
    {
      $set: {
        tools: ['get_secret_mcp_crm', 'list_issues_mcp_crm', 'purge_issue_mcp_crm'],
        mcpServerNames: ['crm'],
      },
    },
  );
  const sheet = await sheetOf('agent_ledger');
  expect(sheet.draft.connectors).toEqual([{ server: 'crm', level: 'read' }]);
  expect(sheet.asking).toEqual(['crm']);
});

test('names the built-in tools, the model and the services that do not come', async () => {
  await collection('Agent').updateOne(
    { id: 'agent_ledger' },
    {
      $set: {
        model: 'claude-other',
        tools: ['web_search', 'image_gen_oai', 'ask_user_question', 'list_issues_mcp_gone'],
      },
    },
  );
  const sheet = await sheetOf('agent_ledger');
  expect(sheet.without).toEqual(expect.arrayContaining(['web_search', 'tools', 'model']));
  expect(sheet.dropped).toEqual(['gone']);
  mockConfigs.locked = { title: 'Locked drive' };
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: ada.email,
    member: { grants: [], voices: ['*'], connectors: ['crm'] },
  });
  await collection('Agent').updateOne(
    { id: 'agent_hers' },
    { $set: { tools: ['list_issues_mcp_locked'] } },
  );
  const hers = await as(bea, () => old.draftOld({ user: bea, config: CONFIG }, 'agent_hers'));
  delete process.env.TENANT_ACCESS;
  delete mockConfigs.locked;
  expect(hers.dropped).toEqual(['Locked drive']);
});

test('deletes one of theirs for its author, and nothing the list does not hold nor a role uses', async () => {
  const own = `agent_own_${'a'.repeat(24)}`;
  await expect(sheetOf(own)).rejects.toMatchObject({ status: 404 });
  for (const agentId of [
    own,
    'agent_first',
    'agent_removed_voice',
    'agent_hers',
    'agent_just_synced',
  ]) {
    await expect(as(ada, () => old.deleteOld(ada, agentId))).rejects.toMatchObject({ status: 404 });
  }
  await expect(as(ada, () => old.deleteOld(ada, 'agent_role'))).rejects.toMatchObject({
    status: 403,
    code: 'shared_with_role',
  });
  await expect(as(bea, () => old.deleteOld(bea, 'agent_ledger'))).rejects.toMatchObject({
    status: 404,
  });
  await as(ada, () => old.deleteOld(ada, 'agent_ledger'));
  expect(await all(() => db.getAgent({ id: 'agent_ledger' }))).toBeNull();
});

test('brings one over under its own name, and with the switch off what was is as it was', async () => {
  const at = new Date('2026-05-01');
  await collection('Conversation').insertOne({
    conversationId: 'chat-1',
    user: ada.id,
    agent_id: 'agent_ledger',
    updatedAt: at,
  });
  await collection('Schedule').insertOne({
    user: ada._id,
    agent_id: 'agent_ledger',
    enabled: true,
    updatedAt: at,
  });
  const snapshot = async () =>
    JSON.stringify([
      await collection('Conversation').find({}).toArray(),
      await collection('Schedule').find({}).toArray(),
      await collection('Agent').findOne({ id: 'agent_role' }),
    ]);
  const agent = JSON.stringify(await collection('Agent').findOne({ id: 'agent_ledger' }));
  const before = await snapshot();
  await as(ada, async () => {
    const { draft } = await old.draftOld(req, 'agent_ledger');
    await agents.saveDraft(ada, draft.id, CONFIG);
  });
  expect((await db.listPersonAgents(ada.id)).map((record) => record.name)).toEqual(['Ledger']);
  expect(JSON.stringify(await collection('Agent').findOne({ id: 'agent_ledger' }))).toBe(agent);
  expect(await snapshot()).toBe(before);
  await as(ada, () => old.deleteOld(ada, 'agent_ledger'));
  expect(await collection('Schedule').findOne({ agent_id: 'agent_ledger' })).toMatchObject({
    enabled: false,
    disabledReason: 'agent_deleted',
  });
});
