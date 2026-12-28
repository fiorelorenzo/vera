import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { IAclEntry, IConversation, IUser } from '~/types';
import { createChatProjectMethods, type ChatProjectMethods } from './chatProject';
import { closedChatProjects, detachUnsharedChats } from './chatProjectSharing';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ChatProjectMethods;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  methods = createChatProjectMethods(mongoose);
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const owner = new mongoose.Types.ObjectId().toString();

const account = async () => {
  const User = mongoose.models.User as mongoose.Model<IUser>;
  const user = await User.create({
    email: `${new mongoose.Types.ObjectId()}@example.com`,
    provider: 'local',
    role: 'USER',
  });
  return String(user._id);
};

const grant = (projectId: string, userId: string, permBits: number) => {
  const AclEntry = mongoose.models.AclEntry as mongoose.Model<IAclEntry>;
  return AclEntry.create({
    resourceType: ResourceType.PROJECT,
    resourceId: new mongoose.Types.ObjectId(projectId),
    principalType: PrincipalType.USER,
    principalModel: 'User',
    principalId: new mongoose.Types.ObjectId(userId),
    permBits,
  });
};

const chat = (user: string, conversationId: string) =>
  (mongoose.models.Conversation as mongoose.Model<IConversation>).create({
    conversationId,
    title: conversationId,
    user,
    endpoint: 'openAI',
  });

it('keeps a member’s chat in a project whose owner’s access ended, listed among their own until it opens again', async () => {
  const [lead, member] = [await account(), await account()];
  const project = await methods.createChatProject(lead, { name: 'Closed for now' });
  const id = String(project._id);
  await grant(id, member, 3);
  await chat(member, 'closed-chat');
  const Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  await Conversation.updateOne({ conversationId: 'closed-chat' }, { chatProjectId: id });
  const User = mongoose.models.User as mongoose.Model<IUser>;
  await User.updateOne({ _id: lead }, { accessEndedAt: new Date() }, { strict: false });

  expect((await methods.listChatProjects(member)).projects).toEqual([]);
  expect(await closedChatProjects(mongoose, member)).toEqual(new Set([id]));
  expect(
    (await Conversation.findOne({ conversationId: 'closed-chat' }).lean())?.chatProjectId,
  ).toBe(id);
});

it('gives a member the project and its own chats in it, and nothing to change or to a third person', async () => {
  const [member, third] = [await account(), await account()];
  const project = await methods.createChatProject(owner, { name: 'Rollout' });
  const id = String(project._id);
  await grant(id, member, 3);

  expect((await methods.getChatProject(member, id))?.access).toBe('editor');
  expect((await methods.listChatProjects(member)).projects.map((p) => p.access)).toEqual([
    'editor',
  ]);
  expect((await methods.getChatProject(owner, id))?.access).toBeUndefined();
  expect(await methods.getChatProject(third, id)).toBeNull();
  expect((await methods.listChatProjects(third)).projects).toEqual([]);

  expect(await methods.updateChatProject(member, id, { name: 'Mine' })).toBeNull();
  expect((await methods.deleteChatProject(member, id)).deletedCount).toBe(0);
  expect((await methods.getChatProject(owner, id))?.name).toBe('Rollout');

  await chat(member, 'member-chat');
  await chat(third, 'third-chat');
  await methods.assignConversationToProject(member, 'member-chat', id);
  await expect(methods.assignConversationToProject(third, 'third-chat', id)).rejects.toThrow(
    'Project not found',
  );
});

it('stops at once when the grant goes, and the chats of who lost it leave the project', async () => {
  const [kept, removed] = [await account(), await account()];
  const project = await methods.createChatProject(owner, { name: 'Handover' });
  const id = String(project._id);
  await grant(id, kept, 1);
  await grant(id, removed, 1);
  const Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  for (const user of [owner, kept, removed]) {
    await chat(user, `${user}-chat`);
    await methods.assignConversationToProject(user, `${user}-chat`, id);
  }

  await (mongoose.models.AclEntry as mongoose.Model<IAclEntry>).deleteOne({
    principalId: new mongoose.Types.ObjectId(removed),
  });
  expect(await methods.getChatProject(removed, id)).toBeNull();
  await detachUnsharedChats(mongoose, id);

  const filed = await Conversation.find({ chatProjectId: id }).distinct('user');
  expect(filed.sort()).toEqual([owner, kept].sort());
});

it("tells a member of their own chats alone, never of the owner's activity or tracker links", async () => {
  const member = await account();
  const project = await methods.createChatProject(owner, { name: 'Busy', firstBrief: true });
  const id = String(project._id);
  await methods.updateChatProject(owner, id, {
    trackerLinks: [{ server: 'linear-acme', kind: 'linear', id: 'p1', name: 'Secret' }],
  });
  await chat(owner, 'busy-owner');
  await methods.assignConversationToProject(owner, 'busy-owner', id);
  await grant(id, member, 1);

  const one = await methods.getChatProject(member, id);
  const listed = (await methods.listChatProjects(member, { sortBy: 'lastConversationAt' }))
    .projects[0];
  for (const seen of [one, listed]) {
    expect(seen?.conversationCount).toBe(0);
    expect(seen?.lastConversationAt).toBeNull();
    expect(seen?.lastConversationId).toBeNull();
  }
  expect(one?.trackerLinks).toBeUndefined();
  expect(one?.firstBriefUntil).toBeUndefined();
  expect((await methods.getChatProject(owner, id))?.conversationCount).toBe(1);
});

it('takes a chat out of a project its person no longer reaches when they list their projects', async () => {
  const moved = await account();
  const project = await methods.createChatProject(owner, { name: 'Role' });
  const id = String(project._id);
  await grant(id, moved, 1);
  await chat(moved, 'moved-chat');
  await methods.assignConversationToProject(moved, 'moved-chat', id);
  await (mongoose.models.AclEntry as mongoose.Model<IAclEntry>).deleteMany({
    resourceId: new mongoose.Types.ObjectId(id),
  });

  await methods.listChatProjects(moved);

  const Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  expect(await Conversation.exists({ user: moved, chatProjectId: id })).toBeNull();
});
