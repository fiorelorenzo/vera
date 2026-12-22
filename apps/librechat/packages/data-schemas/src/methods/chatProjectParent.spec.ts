import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IConversation } from '~/types';
import { createChatProjectMethods, type ChatProjectMethods } from './chatProject';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let methods: ChatProjectMethods;
const user = 'user-1';

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  methods = createChatProjectMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

const make = async (name: string, parentProjectId?: string, owner = user) =>
  String((await methods.createChatProject(owner, { name, parentProjectId }))._id);
const parentOf = async (id: string) => (await methods.getChatProject(user, id))?.parentProjectId;

describe('projects that nest', () => {
  it('moves a project under another and out again, keeping its chats', async () => {
    const client = await make('Client');
    const engagement = await make('Engagement');
    await mongoose.models.Conversation.create({
      conversationId: 'chat-1',
      user,
      endpoint: 'agents',
    });
    await methods.assignConversationToProject(user, 'chat-1', engagement);

    await methods.updateChatProject(user, engagement, { parentProjectId: client });
    expect(await parentOf(engagement)).toBe(client);
    await methods.updateChatProject(user, engagement, { parentProjectId: null });
    expect(await parentOf(engagement)).toBeUndefined();

    const chat = await mongoose.models.Conversation.findOne({
      conversationId: 'chat-1',
    }).lean<IConversation>();
    expect(chat?.chatProjectId).toBe(engagement);
  });

  it('refuses a cycle, a tree deeper than four and a parent that is not the person’s', async () => {
    const a = await make('a');
    const b = await make('b', a);
    const c = await make('c', b);
    await expect(methods.updateChatProject(user, a, { parentProjectId: c })).rejects.toMatchObject({
      reason: 'cycle',
    });
    await expect(methods.updateChatProject(user, a, { parentProjectId: a })).rejects.toMatchObject({
      reason: 'cycle',
    });

    await make('d', c);
    await expect(
      make(
        'e',
        (await methods.listChatProjects(user, { search: 'd' })).projects[0]._id?.toString(),
      ),
    ).rejects.toMatchObject({ reason: 'depth' });
    const tall = await make('tall');
    await make('under', tall);
    await expect(
      methods.updateChatProject(user, tall, { parentProjectId: c }),
    ).rejects.toMatchObject({ reason: 'depth' });

    const theirs = await make('theirs', undefined, 'user-2');
    await expect(make('mine', theirs)).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('lets only one of two moves made at once close the loop', async () => {
    const a = await make('a');
    const b = await make('b');
    const moves = await Promise.allSettled([
      methods.updateChatProject(user, a, { parentProjectId: b }),
      methods.updateChatProject(user, b, { parentProjectId: a }),
    ]);
    expect(moves.map((move) => move.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('moves the sub-projects of a deleted project up to where it sat', async () => {
    const a = await make('a');
    const b = await make('b', a);
    const c = await make('c', b);
    await methods.deleteChatProject(user, b);
    expect(await parentOf(c)).toBe(a);
    await methods.deleteChatProject(user, a);
    expect(await parentOf(c)).toBeUndefined();
  });
});
