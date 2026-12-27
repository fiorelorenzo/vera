/**
 * TENANT-ONLY. The one door to another person's record, through the gates the head uses: each kind of shared thing opens with a
 * grant, is refused without one and after it is taken away, and a pass for one record opens none of its owner's others.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  passOf,
  PassError,
  isOpened,
  readThrough,
  createModels,
  createMethods,
  tenantStorage,
} = require('@librechat/data-schemas');
const { createSharedLinkAccessMiddleware } = require('@librechat/api');
const { ResourceType, AccessRoleIds, PrincipalType } = require('librechat-data-provider');
const { grantPermission, findAccessibleResources } = require('~/server/services/PermissionService');
const { canAccessResource } = require('./canAccessResource');
const { fileAccess } = require('./fileAccess');

let server;
let db;
let models;
let owner;
let viewer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  db = createMethods(mongoose, {});
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await mongoose.connection.db.dropDatabase();
  await db.seedDefaultRoles();
  owner = await person('owner');
  viewer = await person('viewer');
});

const person = async (name) => {
  const user = await models.User.create({ name, email: `${name}@example.test`, role: 'USER' });
  return { _id: user._id, id: user._id.toString(), role: 'USER' };
};

/** A record as it is stored, whatever else its schema would ask of a new one. */
const stored = async (Model, fields) => {
  const record = { _id: new mongoose.Types.ObjectId(), ...fields };
  await Model.collection.insertOne(record);
  return record;
};

/** As the viewer's request: a context of its own, which the gates leave records open in. */
const asViewer = (work) => tenantStorage.run({ userId: viewer.id }, async () => await work());

/** What the gate did: `'open'`, or the status it answered. */
async function through(middleware, req) {
  let outcome;
  const res = {
    status(code) {
      outcome = code;
      return this;
    },
    json: () => res,
  };
  await middleware(req, res, () => {
    outcome = 'open';
  });
  return outcome;
}

const grant = (resourceType, resourceId, accessRoleId) =>
  grantPermission({
    principalType: PrincipalType.USER,
    principalId: viewer._id,
    resourceType,
    resourceId,
    accessRoleId,
    grantedBy: owner._id,
  });

const revoke = (resourceId) => models.AclEntry.deleteMany({ resourceId });

const openedPass = () => tenantStorage.getStore().opened.at(-1);

describe('records shared by a grant', () => {
  const KINDS = [
    {
      resourceType: ResourceType.AGENT,
      model: 'Agent',
      role: AccessRoleIds.AGENT_VIEWER,
      fields: (n) => ({ id: `agent_${n}`, name: n, author: owner._id }),
    },
    {
      resourceType: ResourceType.SKILL,
      model: 'Skill',
      role: AccessRoleIds.SKILL_VIEWER,
      fields: (n) => ({ name: n, author: owner._id }),
    },
    {
      resourceType: ResourceType.PROMPTGROUP,
      model: 'PromptGroup',
      role: AccessRoleIds.PROMPTGROUP_VIEWER,
      fields: (n) => ({ name: n, author: owner._id }),
    },
    {
      resourceType: ResourceType.MCPSERVER,
      model: 'MCPServer',
      role: AccessRoleIds.MCPSERVER_VIEWER,
      fields: (n) => ({ serverName: n, author: owner._id }),
    },
    {
      resourceType: ResourceType.CODE_ENVIRONMENT,
      model: 'CodeEnvironment',
      role: AccessRoleIds.CODE_ENVIRONMENT_VIEWER,
      fields: (n) => ({ name: n, createdBy: owner._id }),
    },
  ];

  it.each(KINDS)('opens one $resourceType while the grant stands, and no other', async (kind) => {
    const Model = models[kind.model];
    const mine = await stored(Model, kind.fields('one'));
    const other = await stored(Model, kind.fields('two'));
    const collection = Model.collection.collectionName;
    const gate = canAccessResource({
      resourceType: kind.resourceType,
      requiredPermission: 1,
      idResolver: (id) => Model.findById(id).lean(),
    });
    const req = () => ({ params: { resourceId: String(mine._id) }, user: viewer });

    await asViewer(async () => {
      expect(await through(gate, req())).toBe(403);
      expect(isOpened(collection, { _id: mine._id })).toBe(false);
    });

    await grant(kind.resourceType, mine._id, kind.role);
    await asViewer(async () => {
      expect(await through(gate, req())).toBe('open');
      expect(isOpened(collection, { _id: mine._id })).toBe(true);
      expect(isOpened(collection, { _id: other._id })).toBe(false);
      expect(isOpened(collection, { author: owner._id })).toBe(false);
      const pass = openedPass();
      await expect(readThrough(pass, () => Model.findById(mine._id).lean())).resolves.toBeTruthy();
      await expect(readThrough(pass, () => Model.findById(other._id))).rejects.toThrow(PassError);
      await expect(readThrough(pass, () => Model.find({}))).rejects.toThrow(PassError);
      await expect(
        readThrough(pass, () => Model.find({ $or: [{ _id: mine._id }, { _id: other._id }] })),
      ).rejects.toThrow(PassError);
    });

    await revoke(mine._id);
    await asViewer(async () => {
      expect(await through(gate, req())).toBe(403);
      expect(isOpened(collection, { _id: mine._id })).toBe(false);
    });
  });

  it("opens the records a person's grants list, and no other", async () => {
    const mine = await stored(models.Agent, { id: 'agent_one', author: owner._id });
    const other = await stored(models.Agent, { id: 'agent_two', author: owner._id });
    await grant(ResourceType.AGENT, mine._id, AccessRoleIds.AGENT_VIEWER);
    const list = (user) =>
      findAccessibleResources({
        userId: user.id,
        role: user.role,
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });

    await asViewer(async () => {
      expect((await list(viewer)).map(String)).toEqual([String(mine._id)]);
      expect(isOpened('agents', { _id: { $in: [mine._id] } })).toBe(true);
      expect(isOpened('agents', { _id: { $in: [mine._id, other._id] } })).toBe(false);
    });
    /* A list of somebody else's grants opens nothing to the one asking. */
    await tenantStorage.run({ userId: owner.id }, async () => {
      await list(viewer);
      expect(isOpened('agents', { _id: mine._id })).toBe(false);
    });
  });

  it("brings an agent's actions and files, read only", async () => {
    const agent = await stored(models.Agent, {
      id: 'agent_one',
      author: owner._id,
      tool_resources: { file_search: { file_ids: ['its-file'] } },
    });
    await stored(models.Action, { agent_id: 'agent_one', action_id: 'a', user: owner._id });
    await stored(models.File, { file_id: 'its-file', user: owner._id });
    await stored(models.File, { file_id: 'another-file', user: owner._id });
    const pass = passOf('agent', agent);

    await expect(
      readThrough(pass, () => models.Action.find({ agent_id: 'agent_one' }).lean()),
    ).resolves.toHaveLength(1);
    await expect(
      readThrough(pass, () => models.File.find({ file_id: { $in: ['its-file'] } }).lean()),
    ).resolves.toHaveLength(1);
    for (const past of [
      () => models.File.findOne({ file_id: 'another-file' }),
      () => models.File.find({ file_id: { $in: ['its-file', 'another-file'] } }),
      () => models.Action.find({ agent_id: 'agent_two' }),
      () => models.Conversation.find({ user: owner.id }),
      () => models.File.updateOne({ file_id: 'its-file' }, { $set: { filename: 'x' } }),
      () => models.File.aggregate([{ $match: { file_id: 'its-file' } }]),
    ]) {
      await expect(readThrough(pass, past)).rejects.toThrow(PassError);
    }
  });
});

describe('a shared chat', () => {
  const chat = async (conversationId) => {
    const file_id = `${conversationId}-file`;
    await stored(models.File, {
      file_id,
      user: owner._id,
      filename: 'notes.txt',
      filepath: '/notes.txt',
      source: 'local',
      bytes: 1,
    });
    await stored(models.Conversation, { conversationId, user: owner.id, title: conversationId });
    await stored(models.Message, {
      conversationId,
      messageId: `${conversationId}-1`,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      user: owner.id,
      text: `said in ${conversationId}`,
      files: [{ file_id }],
    });
    const link = await db.createSharedLink(owner.id, conversationId);
    return { ...link, conversationId };
  };

  it('opens its link and messages while the grant stands, and no other chat', async () => {
    const mine = await chat('mine');
    const other = await chat('other');
    const gate = createSharedLinkAccessMiddleware({ mongoose });
    const view = async () => {
      const req = { params: { shareId: mine.shareId }, user: viewer };
      return { outcome: await through(gate, req), req };
    };

    expect((await asViewer(view)).outcome).toBe(404);

    await grant(ResourceType.SHARED_LINK, mine._id, AccessRoleIds.SHARED_LINK_VIEWER);
    await asViewer(async () => {
      const { outcome, req } = await view();
      expect(outcome).toBe('open');
      const pass = req.sharePass;
      const shared = await readThrough(pass, () => db.getSharedMessages(mine.shareId, mine._id));
      expect(shared.messages.map((message) => message.text)).toEqual(['said in mine']);
      /* A link of before files were listed with it lists them on the first view, through the pass. */
      await models.SharedLink.collection.updateOne(
        { shareId: mine.shareId },
        { $unset: { fileSnapshots: '' } },
      );
      await readThrough(pass, () => db.getSharedMessages(mine.shareId, mine._id));
      const listed = await models.SharedLink.collection.findOne({ shareId: mine.shareId });
      expect(listed.fileSnapshots.map((file) => file.file_id)).toEqual(['mine-file']);
      await expect(
        readThrough(pass, () => models.File.findOne({ file_id: 'other-file' })),
      ).rejects.toThrow(PassError);
      await expect(
        readThrough(pass, () => models.SharedLink.deleteOne({ _id: mine._id })),
      ).rejects.toThrow(PassError);
      await expect(
        readThrough(pass, () => models.Message.find({ conversationId: other.conversationId })),
      ).rejects.toThrow(PassError);
      await expect(
        readThrough(pass, () => models.Conversation.findOne({ user: owner.id })),
      ).rejects.toThrow(PassError);
      await expect(
        readThrough(pass, () => db.getSharedMessages(other.shareId, other._id)),
      ).rejects.toThrow();
    });

    await revoke(new mongoose.Types.ObjectId(mine._id));
    expect((await asViewer(view)).outcome).toBe(404);
  });
});

describe('a shared project', () => {
  it('opens to a member while the grant stands, and no other project of its owner', async () => {
    const mine = await db.createChatProject(owner.id, { name: 'one' });
    const other = await db.createChatProject(owner.id, { name: 'two' });
    const read = () => db.getChatProject(viewer.id, String(mine._id));

    expect(await asViewer(read)).toBeNull();

    await grant(ResourceType.PROJECT, mine._id, AccessRoleIds.PROJECT_VIEWER);
    await asViewer(async () => {
      expect(await read()).toMatchObject({ name: 'one', access: 'viewer' });
      expect(isOpened('chatprojects', { _id: mine._id })).toBe(true);
      expect(isOpened('chatprojects', { _id: other._id })).toBe(false);
      await expect(
        readThrough(openedPass(), () => models.ChatProject.findById(other._id)),
      ).rejects.toThrow(PassError);
    });

    await revoke(mine._id);
    expect(await asViewer(read)).toBeNull();
  });
});

describe('a file of a shared agent', () => {
  it('opens through the agent while the grant stands, and no other file of its owner', async () => {
    await stored(models.File, { file_id: 'its-file', user: owner._id });
    await stored(models.File, { file_id: 'another-file', user: owner._id });
    const agent = await stored(models.Agent, {
      id: 'agent_one',
      author: owner._id,
      tool_resources: { file_search: { file_ids: ['its-file'] } },
    });
    const download = (fileId) => () =>
      through(fileAccess, { params: { file_id: fileId }, user: viewer });

    expect(await asViewer(download('its-file'))).toBe(403);

    await grant(ResourceType.AGENT, agent._id, AccessRoleIds.AGENT_VIEWER);
    await asViewer(async () => {
      expect(await download('its-file')()).toBe('open');
      expect(isOpened('files', { file_id: 'its-file' })).toBe(true);
      expect(isOpened('files', { file_id: 'another-file' })).toBe(false);
      await expect(
        readThrough(openedPass(), () => models.File.findOne({ file_id: 'another-file' })),
      ).rejects.toThrow(PassError);
    });
    expect(await asViewer(download('another-file'))).toBe(403);

    await revoke(agent._id);
    expect(await asViewer(download('its-file'))).toBe(403);
  });
});
