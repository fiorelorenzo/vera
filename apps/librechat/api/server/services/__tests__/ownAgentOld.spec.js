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
jest.mock('~/server/services/tenantChoices', () => ({
  fetchChoices: async () => [],
  settingsConfigured: () => false,
}));
jest.mock('~/server/services/ownAgentLevels', () => ({
  ...jest.requireActual('~/server/services/ownAgentLevels'),
  /* What the Settings service says each tool does: a read, one that prepares, one that sends; none of `mute`'s. */
  allowed: async (_req, levels, calls) => {
    const kind = { list_issues: 'read', draft_issue: 'prepare', send_issue: 'write' };
    if (calls.some(({ server }) => server === 'mute')) {
      return { kept: new Set(), unchecked: ['mute'] };
    }
    const lets = (level, what) => what === 'read' || (level === 'prepare' && what === 'prepare');
    return {
      kept: new Set(
        calls
          .filter((call) => lets(levels.get(call.server), kind[call.upstream]))
          .map((c) => c.key),
      ),
      unchecked: [],
    };
  },
}));
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: () => null,
  refOfAgent: (agent) => `anthropic/${agent.model}`,
  mayPick: async (_user, ref) => ref === 'anthropic/claude-granted',
}));

const { actionDelimiter } = require('librechat-data-provider');
const { installationWork } = require('@librechat/data-schemas');
const old = require('../ownAgentOld');
const agents = require('../tenantOwnAgents');
const { grantPermission } = require('../PermissionService');
const db = require('~/models');

const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
const person = (n, email, role = 'USER') => ({ _id: id(n), id: String(id(n)), email, role });
/* On a password installation the sync signs in as a person: the voices are theirs by author. */
const ada = person(1, 'ada@example.com', 'ADMIN');
const bea = person(2, 'bea@example.com');

const CONFIG = { modelSpecs: { list: [] } };
const req = { user: ada, config: CONFIG };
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
  const byRole = await make('agent_role', ada);
  await all(() =>
    grantPermission({
      principalType: 'role',
      principalId: 'USER',
      resourceType: 'agent',
      resourceId: byRole._id,
      accessRoleId: 'agent_viewer',
      grantedBy: ada.id,
    }),
  );
  await make('agent_ledger', ada, {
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
  });
});

const listed = () => all(async () => (await old.listOld(ada)).map((each) => each.id));

test('lists only what is positively the asker’s', async () => {
  expect(await listed()).toEqual(['agent_ledger']);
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

test('fills a sheet, unsaved, with each connector at the smallest level that covers its tools', async () => {
  const sheet = await all(() => old.draftOld(req, 'agent_ledger'));
  expect(sheet.draft).toMatchObject({ name: 'Ledger', instructions: 'Do agent_ledger.' });
  expect(sheet.draft.connectors.map(({ server, level }) => `${server}:${level}`).sort()).toEqual([
    'crm:read',
    'mail:write',
    'wiki:prepare',
  ]);
  expect(sheet.unchecked).toEqual(['mute']);
  expect(sheet.without.sort()).toEqual([
    'actions',
    'code',
    'files',
    'memory',
    'picture',
    'subagents',
  ]);
  expect(await db.listPersonAgents(ada.id)).toEqual([]);
});

test('deletes one of theirs for its author, and nothing the list does not hold', async () => {
  for (const agentId of ['agent_first', 'agent_removed_voice', 'agent_role', 'agent_hers']) {
    await expect(all(() => old.deleteOld(ada, agentId))).rejects.toMatchObject({ status: 404 });
  }
  await expect(all(() => old.deleteOld(bea, 'agent_ledger'))).rejects.toMatchObject({
    status: 404,
  });
  await all(() => old.deleteOld(ada, 'agent_ledger'));
  expect(await all(() => db.getAgent({ id: 'agent_ledger' }))).toBeNull();
});

test('leaves the old agent, its chats and its schedule byte for byte as they were', async () => {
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
    updatedAt: at,
  });
  const snapshot = async () =>
    JSON.stringify([
      await collection('Agent').findOne({ id: 'agent_ledger' }),
      await collection('Conversation').find({}).toArray(),
      await collection('Schedule').find({}).toArray(),
    ]);
  const before = await snapshot();
  await all(async () => {
    const { draft } = await old.draftOld(req, 'agent_ledger');
    await agents.saveDraft(ada, draft.id, CONFIG);
  });
  expect((await db.listPersonAgents(ada.id)).map((record) => record.name)).toEqual(['Ledger']);
  delete process.env.VERA_OWN_AGENTS;
  expect(await snapshot()).toBe(before);
});
