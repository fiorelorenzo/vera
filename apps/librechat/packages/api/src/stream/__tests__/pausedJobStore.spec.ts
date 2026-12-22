import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPausedJobRepository, PAUSED_JOBS_COLLECTION } from '@librechat/data-schemas';
import { PausedJobStore } from '../implementations/PausedJobStore';
import { APPROVAL_QUESTION_LOST } from '~/agents/hitl/unsaved';

let server: MongoMemoryServer;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const STREAM = 'conversation-paused';
const ACTION = 'action-1';
const records = () => mongoose.connection.db!.collection(PAUSED_JOBS_COLLECTION).countDocuments();

/** A process that asked a question and waits for the answer. */
async function pausedProcess(): Promise<PausedJobStore> {
  const store = new PausedJobStore();
  await store.createJob(STREAM, 'user-1', STREAM);
  await store.updateJob(STREAM, { responseMessageId: 'answer-1' });
  store.setContentParts(STREAM, [{ type: 'text', text: 'before the question' } as never]);
  expect(
    await store.transitionStatus(STREAM, {
      from: 'running',
      to: 'requires_action',
      patch: {
        pendingActionId: ACTION,
        pendingAction: {
          actionId: ACTION,
          payload: { type: 'ask_user_question' },
          expiresAt: Date.now() + 60_000,
        } as never,
      },
    }),
  ).toBe(true);
  return store;
}

const answer = (store: PausedJobStore) =>
  store.transitionStatus(STREAM, {
    from: 'requires_action',
    to: 'running',
    expectActionId: ACTION,
  });

it('lets another process read the question and its answer so far, and only one answer it', async () => {
  const first = await pausedProcess();
  const second = new PausedJobStore();

  expect(await second.getActiveJobIdsByUser('user-1')).toEqual([STREAM]);
  expect((await second.getJob(STREAM))?.pendingActionId).toBe(ACTION);
  expect((await second.getContentParts(STREAM))?.content).toEqual([
    { type: 'text', text: 'before the question' },
  ]);

  expect(await answer(second)).toBe(true);
  expect(await answer(first)).toBe(false);
  expect(await first.getJob(STREAM)).toBeNull();
  expect(await records()).toBe(0);
});

it('forgets the record when a new turn replaces the waiting one', async () => {
  await pausedProcess();
  const second = new PausedJobStore();

  await second.createJob(STREAM, 'user-1', STREAM);

  expect(await records()).toBe(0);
  expect((await second.getJob(STREAM))?.status).toBe('running');
});

it('closes the answer saying the question was lost when its record cannot be read', async () => {
  await pausedProcess();
  const messages = mongoose.connection.db!.collection('messages');
  await messages.insertOne({
    messageId: 'answer-1',
    user: 'user-1',
    content: [],
    unfinished: true,
  });
  await mongoose.connection
    .db!.collection(PAUSED_JOBS_COLLECTION)
    .updateMany({}, { $set: { version: 0 } });

  expect(await new PausedJobStore().getJob(STREAM)).toBeNull();

  const message = await messages.findOne({ messageId: 'answer-1' });
  expect(message?.unfinished).toBe(false);
  expect(message?.content).toEqual([
    { type: 'error', error: expect.stringContaining(APPROVAL_QUESTION_LOST) },
  ]);
  expect(await createPausedJobRepository().find(STREAM)).toBeNull();
});
