/**
 * A job paused for a person's answer, kept beside its checkpoint so any process can answer it
 * (LOR-1611): the head without Redis holds its jobs in memory, and an update replaces the process.
 * The record lives while the question waits: whoever takes it first answers, the others do not.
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
}

export interface PausedJobRepository {
  save(paused: PausedJob): Promise<void>;
  find(streamId: string): Promise<PausedJob | null>;
  streamIds(userId: string, tenantId?: string): Promise<string[]>;
  /** Removes the record of exactly this pause; false when another process already did. */
  take(streamId: string, createdAt: number, actionId: string): Promise<boolean>;
  remove(streamId: string): Promise<void>;
  /** Adds a part to the answer the pause left unfinished, and closes it. */
  closeAnswer(paused: PausedJob, part: { type: 'error'; error: string }): Promise<void>;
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

  return {
    async save(paused) {
      await ensureIndexes();
      await collection().updateOne({ _id: paused.streamId }, { $set: paused }, { upsert: true });
    },
    find: (streamId) => collection().findOne({ _id: streamId }, { readPreference: 'primary' }),
    async streamIds(userId, tenantId) {
      const rows = await collection()
        .find({ userId, ...(tenantId ? { tenantId } : {}) }, { projection: { _id: 1 } })
        .toArray();
      return rows.map((row) => row._id);
    },
    async take(streamId, createdAt, actionId) {
      const taken = await collection().deleteOne({ _id: streamId, createdAt, actionId });
      return taken.deletedCount === 1;
    },
    async remove(streamId) {
      await collection().deleteOne({ _id: streamId });
    },
    async closeAnswer({ userId, responseMessageId }, part) {
      if (responseMessageId == null) return;
      await checkpointDatabase()
        .collection(checkpointModelCollectionName('Message', 'messages'))
        .updateOne(
          { messageId: responseMessageId, user: userId },
          { $push: { content: part } as never, $set: { unfinished: false } },
        );
    },
  };
}
