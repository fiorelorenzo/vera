import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPausedJobRepository, PAUSED_JOBS_COLLECTION } from '@librechat/data-schemas';
import { closeLostQuestion } from '../lostQuestion';
import { PausedJobStore } from '../implementations/PausedJobStore';
import { ApprovalLifecycle } from '../ApprovalLifecycle';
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
});

/** The order every chat pause takes: asked behind the persistence barrier, then released. */
it('keeps the released question when its action was renamed by the barrier', async () => {
  const store = new PausedJobStore();
  const approvals = new ApprovalLifecycle(store);
  await store.createJob(STREAM, 'user-1', STREAM);
  const pendingAction = {
    actionId: ACTION,
    payload: { type: 'ask_user_question' },
    expiresAt: Date.now() + 60_000,
  } as never;

  expect(await approvals.pause(STREAM, pendingAction, { persistencePending: true })).toBe(true);
  expect(await approvals.finishPausePersistence(STREAM, ACTION)).toBe(true);

  expect((await store.getJob(STREAM))?.pendingActionId).toBe(ACTION);
  expect((await new PausedJobStore().getJob(STREAM))?.pendingActionId).toBe(ACTION);
  expect(await answer(store)).toBe(true);
});

it('does not call a question absent when the database cannot be read', async () => {
  await pausedProcess();
  const read = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'findOne')
    .mockRejectedValueOnce(new Error('connection lost'));
  const fresh = new PausedJobStore();

  await expect(fresh.getJob(STREAM)).rejects.toMatchObject({ code: 'PAUSE_UNAVAILABLE' });
  read.mockRestore();

  expect((await fresh.getJob(STREAM))?.pendingActionId).toBe(ACTION);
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

it('never offers an answered question again, whatever a process that still holds it saves', async () => {
  const stale = await pausedProcess();
  const answering = new PausedJobStore();
  await answering.getJob(STREAM);
  expect(await answer(answering)).toBe(true);

  /** A card composed late, or a drain mark, on the process that asked. */
  await stale.updateJob(STREAM, { pendingActionId: ACTION });
  await stale.transitionStatus(STREAM, { from: 'requires_action', to: 'requires_action' });

  expect(await createPausedJobRepository().find(STREAM)).toBeNull();
  expect(await new PausedJobStore().getJob(STREAM)).toBeNull();
});

it('refuses an answer it cannot take from the database, and takes it when sent again', async () => {
  const store = await pausedProcess();
  const write = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
    .mockRejectedValueOnce(new Error('connection lost'));

  await expect(answer(store)).rejects.toMatchObject({ code: 'PAUSE_UNAVAILABLE' });
  write.mockRestore();

  expect((await store.getJob(STREAM))?.status).toBe('requires_action');
  expect(await answer(store)).toBe(true);
});

it('shows the expiry sweep a waiting question no one has opened', async () => {
  await pausedProcess();

  const waiting = await new PausedJobStore().getRequiresActionJobs();

  expect(waiting.map((job) => job.streamId)).toEqual([STREAM]);
});

describe('a question nothing holds', () => {
  const unfinished = [{ messageId: 'answer-1', isCreatedByUser: false, unfinished: true }];
  const close = () =>
    closeLostQuestion({
      userId: 'user-1',
      conversationId: STREAM,
      messages: unfinished.map((row) => ({ ...row, content: [] })),
      checkpointer: async () => undefined,
      hasJob: async () => false,
    });
  const waitingState = () =>
    mongoose.connection
      .db!.collection('agent_checkpoint_writes')
      .insertOne({ thread_id: STREAM, channel: '__interrupt__' });

  it('is said to be lost when only the saved state still waits on it', async () => {
    await waitingState();

    const [row] = await close();

    expect(row.unfinished).toBe(false);
    expect(row.content).toEqual([
      { type: 'error', error: expect.stringContaining(APPROVAL_QUESTION_LOST) },
    ]);
  });

  it('is not said lost when it was answered, nor when nothing was asked', async () => {
    expect((await close())[0].unfinished).toBe(true);

    await waitingState();
    const store = await pausedProcess();
    expect(await answer(store)).toBe(true);

    expect((await close())[0].unfinished).toBe(true);
  });
});
