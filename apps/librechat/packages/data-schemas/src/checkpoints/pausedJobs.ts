/**
 * A job paused for a person's answer, kept beside its checkpoint so any process can answer it
 * (LOR-1611): the head without Redis holds its jobs in memory, and an update replaces the process.
 * Whoever takes the record first answers, the others do not. A taken record stays until it expires:
 * it says the question was answered, so a later restart does not call it lost, and it is never
 * offered again.
 */
import { checkpointDatabase, checkpointModelCollectionName } from './database';
import { buildIndexWithRetry } from '../utils';
import logger from '../config/winston';

export const PAUSED_JOBS_COLLECTION = 'agent_paused_jobs';
/** The shape of the serialized fields. A record of another version cannot be restored. */
export const PAUSED_JOB_VERSION = 1;

export interface PausedJob {
  streamId: string;
  userId: string;
  tenantId?: string;
  createdAt: number;
  actionId: string;
  responseMessageId?: string;
  expiresAt: Date;
  version: number;
  /** JSON, since a job's keys are not all valid document keys. */
  job: string;
  content?: string;
  runSteps?: string;
  answered?: boolean;
}

export interface PausedJobRepository {
  /** Writes the record of a new pause, unanswered. */
  save(paused: PausedJob): Promise<void>;
  /**
   * Rewrites the record of exactly this pause while it is unanswered; false otherwise.
   * `previousActionId` is what the record says when the save renames the action.
   */
  update(paused: PausedJob, previousActionId?: string): Promise<boolean>;
  /** The record of a question still waiting. */
  find(streamId: string): Promise<PausedJob | null>;
  /** The streams with a question still waiting, all of them or one person's. */
  streamIds(userId?: string, tenantId?: string): Promise<string[]>;
  /** Whether the stream has a record, waiting or answered. */
  has(streamId: string): Promise<boolean>;
  /** Marks exactly this pause answered; false when another process already did. */
  take(streamId: string, createdAt: number, actionId: string): Promise<boolean>;
  remove(streamId: string): Promise<void>;
  /** Adds a part to the answer the pause left unfinished, and closes it. */
  closeAnswer(
    paused: Pick<PausedJob, 'userId' | 'responseMessageId'>,
    part: { type: 'error'; error: string },
  ): Promise<void>;
}

export function createPausedJobRepository(): PausedJobRepository {
  let indexed = false;
  const collection = () =>
    checkpointDatabase().collection<PausedJob & { _id: string }>(PAUSED_JOBS_COLLECTION);

  async function ensureIndexes(): Promise<void> {
    if (indexed) return;
    indexed = true;
    for (const [index, options] of [
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
      [{ userId: 1 }, {}],
    ] as const) {
      try {
        await buildIndexWithRetry(
          () => collection().createIndex(index, options),
          `${PAUSED_JOBS_COLLECTION}.index`,
        );
      } catch (error) {
        logger.warn('[pausedJobs] Index unavailable:', error);
      }
    }
  }

  const waiting = { answered: { $ne: true } };
  const exactly = (streamId: string, createdAt: number, actionId: string) => ({
    _id: streamId,
    createdAt,
    actionId,
    ...waiting,
  });

  return {
    async save(paused) {
      await ensureIndexes();
      await collection().updateOne(
        { _id: paused.streamId },
        { $set: { ...paused, answered: false } },
        { upsert: true },
      );
    },
    async update(paused, previousActionId = paused.actionId) {
      const updated = await collection().updateOne(
        {
          ...exactly(paused.streamId, paused.createdAt, paused.actionId),
          actionId: { $in: [previousActionId, paused.actionId] },
        },
        { $set: paused },
      );
      return updated.matchedCount === 1;
    },
    find: (streamId) =>
      collection().findOne({ _id: streamId, ...waiting }, { readPreference: 'primary' }),
    async streamIds(userId, tenantId) {
      const rows = await collection()
        .find(
          { ...waiting, ...(userId ? { userId } : {}), ...(tenantId ? { tenantId } : {}) },
          { projection: { _id: 1 } },
        )
        .toArray();
      return rows.map((row) => row._id);
    },
    async has(streamId) {
      return (await collection().countDocuments({ _id: streamId }, { limit: 1 })) > 0;
    },
    async take(streamId, createdAt, actionId) {
      const taken = await collection().updateOne(exactly(streamId, createdAt, actionId), {
        $set: { answered: true },
      });
      return taken.matchedCount === 1;
    },
    async remove(streamId) {
      await collection().deleteOne({ _id: streamId });
    },
    async closeAnswer({ userId, responseMessageId }, part) {
      if (responseMessageId == null) return;
      await checkpointDatabase()
        .collection(checkpointModelCollectionName('Message', 'messages'))
        .updateOne(
          { messageId: responseMessageId, user: userId, unfinished: true },
          { $push: { content: part } as never, $set: { unfinished: false } },
        );
    },
  };
}
