import mongoose from 'mongoose';
import type { Filter, Binary, Db, MongoClient } from 'mongodb';
import type {
  CheckpointRepository,
  CheckpointReadOptions,
  CheckpointIdentity,
  CheckpointReference,
  CheckpointSelection,
  SerializedCheckpoint,
  SerializedCheckpointWrite,
  CheckpointGeneration,
} from './types';
import { checkpointStorageKey, CHECKPOINT_STORAGE_COLLECTION } from './catalog';
import { checkpointOwnerNamespacePrefix, SUBAGENT_CHECKPOINT_THREAD_PREFIX } from './identity';
import { buildIndexWithRetry } from '../utils';
import logger from '../config/winston';

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id?: string;
  lc_owner?: string;
  type: string;
  checkpoint: Binary;
  metadata: Binary;
  metadata_search: Record<string, unknown>;
  lc_chunks?: number | null;
}
interface WriteRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  task_id: string;
  idx: number;
  channel: string;
  type: string;
  value: Binary;
  lc_owner?: string;
  lc_chunks?: number | null;
}

/**
 * A serialized state larger than this is split into rows of its own, since one MongoDB document
 * holds 16 MB. The chunk rows live in the writes collection under the identity of the checkpoint
 * they belong to (thread, namespace, id, owner, root), so every deletion, the ownership indexes and
 * the TTL index reach them without knowing about them.
 */
export const CHECKPOINT_CHUNK_BYTES: number = 8 * 1024 * 1024;
/** The channel of a chunk row: never a graph channel, and never returned as a pending write. */
const CHUNK_CHANNEL = '__librechat_chunk__';
/** The slot a checkpoint's own chunks are filed under; a pending write's is its task and index. */
const CHECKPOINT_SLOT = 'checkpoint';

function chunkTaskId(slot: string): string {
  return `${CHUNK_CHANNEL}:${slot}`;
}

export interface MongoCheckpointRepositoryOptions {
  client?: Pick<MongoClient, 'db'>;
  dbName?: string;
  checkpointCollectionName?: string;
  checkpointWritesCollectionName?: string;
  enableTimestamps?: boolean;
  ttl?: number;
}

function generationNamespaceFilter(namespace: string): string | { $regex: string } {
  if (namespace === '') return '';
  return { $regex: `^${namespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[|]|$)` };
}
function legacyCheckpointStorageFilter() {
  return { checkpoint_ns: { $not: /^lcg:v2:/ }, lc_owner: { $exists: false } };
}
function physical(key: CheckpointIdentity) {
  return {
    thread_id: `${key.owner ?? ''}${key.threadId}`,
    checkpoint_ns: `${key.owner ?? ''}${key.checkpointNs}`,
    ...(key.checkpointId == null ? {} : { checkpoint_id: key.checkpointId }),
    ...(key.owner == null ? {} : { lc_owner: key.owner }),
  };
}
function decode(
  row: CheckpointRow,
  owner: string | undefined,
  bytes: Uint8Array,
): SerializedCheckpoint {
  return {
    identity: {
      threadId:
        owner && row.thread_id.startsWith(owner)
          ? row.thread_id.slice(owner.length)
          : row.thread_id,
      checkpointNs:
        owner && row.checkpoint_ns.startsWith(owner)
          ? row.checkpoint_ns.slice(owner.length)
          : row.checkpoint_ns,
      checkpointId: row.checkpoint_id,
    },
    parentCheckpointId: row.parent_checkpoint_id ?? undefined,
    checkpoint: { type: row.type, bytes },
    metadata: { type: row.type, bytes: row.metadata.value() },
    metadataSearch: row.metadata_search,
  };
}

/** Uses the selected app database, or an explicitly supplied client for constructor compatibility. */
export function createMongoCheckpointRepository(
  options: MongoCheckpointRepositoryOptions = {},
): CheckpointRepository {
  const db = options.client?.db(options.dbName) ?? mongoose.connection.db;
  if (!db || (!options.client && mongoose.connection.readyState !== 1))
    throw new Error('Checkpoint database is unavailable');
  return new MongoCheckpointRepository(db, options);
}

class MongoCheckpointRepository implements CheckpointRepository {
  private readonly checkpoints: string;
  private readonly writes: string;
  private readonly timestamps: boolean;
  constructor(
    private readonly db: Db,
    private readonly options: MongoCheckpointRepositoryOptions,
  ) {
    this.checkpoints = options.checkpointCollectionName ?? 'checkpoints';
    this.writes = options.checkpointWritesCollectionName ?? 'checkpoint_writes';
    this.timestamps = (options.enableTimestamps ?? false) || options.ttl != null;
  }
  private async recordStorage(key: CheckpointIdentity, storageOwner?: string): Promise<void> {
    const candidate =
      key.owner ?? key.checkpointNs.match(/^lcg:v2:[0-9a-f]{64}:/)?.[0] ?? storageOwner;
    if (typeof candidate !== 'string' || !/^lcg:v2:[0-9a-f]{64}:$/.test(candidate)) return;
    const storage = {
      type: 'mongo' as const,
      checkpointCollectionName: this.checkpoints,
      checkpointWritesCollectionName: this.writes,
    };
    await this.db
      .collection<{ _id: string }>(CHECKPOINT_STORAGE_COLLECTION)
      .updateOne(
        { _id: `${candidate}${checkpointStorageKey(storage)}` },
        { $setOnInsert: { owner: candidate, storage } },
        { upsert: true },
      );
  }
  async setup(): Promise<Error[]> {
    // Return individual errors; setupCheckpointIndexes owns the batch retry deadline.
    const options = { maxAttempts: 1, peerBuildDeadlineMs: 0 };
    const operations = [
      buildIndexWithRetry(
        () =>
          this.db
            .collection(this.checkpoints)
            .createIndex(
              { thread_id: 1, checkpoint_ns: 1, checkpoint_id: -1 },
              { name: 'thread_ns_checkpoint_idx' },
            ),
        `${this.checkpoints}.thread_ns_checkpoint_idx`,
        options,
      ),
      buildIndexWithRetry(
        () =>
          this.db
            .collection(this.writes)
            .createIndex(
              { thread_id: 1, checkpoint_ns: 1, checkpoint_id: 1, task_id: 1, idx: 1 },
              { name: 'thread_ns_checkpoint_task_idx' },
            ),
        `${this.writes}.thread_ns_checkpoint_task_idx`,
        options,
      ),
    ];
    if (this.options.ttl != null)
      for (const name of [this.checkpoints, this.writes])
        operations.push(
          buildIndexWithRetry(
            () =>
              this.db
                .collection(name)
                .createIndex({ upserted_at: 1 }, { expireAfterSeconds: this.options.ttl }),
            `${name}.checkpoint_expiry`,
            options,
          ),
        );
    return (await Promise.allSettled(operations)).flatMap((result) =>
      result.status === 'rejected' ? [result.reason as Error] : [],
    );
  }
  async setupOwnershipIndexes(): Promise<void> {
    const indexes: Record<string, 1>[] = [
      { checkpoint_ns: 1 },
      { lc_owner: 1, thread_id: 1 },
      { lc_parent_thread: 1 },
    ];
    for (const index of indexes) {
      await Promise.all(
        [this.checkpoints, this.writes].map(async (name) => {
          try {
            await buildIndexWithRetry(
              () => this.db.collection(name).createIndex(index),
              `${name}.checkpoint_ownership`,
            );
          } catch (error) {
            logger.warn('[checkpointer] Cleanup index unavailable:', error);
          }
        }),
      );
    }
  }
  async get(
    key: CheckpointIdentity,
    options?: CheckpointReadOptions,
  ): Promise<SerializedCheckpoint | null> {
    const checkpoints = this.db.collection<CheckpointRow>(this.checkpoints, {
      ...(options?.consistency === 'authoritative' ? { readPreference: 'primary' } : {}),
    });
    let row = await checkpoints.find(physical(key)).sort({ checkpoint_id: -1 }).limit(1).next();
    if (
      row == null &&
      key.owner != null &&
      key.checkpointId != null &&
      key.checkpointId === key.legacyCheckpointId
    ) {
      row = await checkpoints.findOne({
        thread_id: key.threadId,
        checkpoint_ns: key.checkpointNs,
        checkpoint_id: key.checkpointId,
        lc_owner: { $exists: false },
      });
    }
    return row == null ? null : decode(row, key.owner, await this.checkpointBytes(row, options));
  }

  private async checkpointBytes(
    row: CheckpointRow,
    options?: CheckpointReadOptions,
  ): Promise<Uint8Array> {
    return row.lc_chunks
      ? this.readChunks(row, CHECKPOINT_SLOT, row.lc_chunks, options)
      : row.checkpoint.value();
  }

  private async readChunks(
    row: Pick<CheckpointRow, 'thread_id' | 'checkpoint_ns' | 'checkpoint_id'>,
    slot: string,
    count: number,
    options?: CheckpointReadOptions,
  ): Promise<Uint8Array> {
    const chunks = await this.db
      .collection<WriteRow>(this.writes, {
        ...(options?.consistency === 'authoritative' ? { readPreference: 'primary' } : {}),
      })
      .find({
        thread_id: row.thread_id,
        checkpoint_ns: row.checkpoint_ns,
        checkpoint_id: row.checkpoint_id,
        task_id: chunkTaskId(slot),
        idx: { $lt: count },
      })
      .sort({ idx: 1 })
      .toArray();
    if (chunks.length !== count) {
      throw new Error(
        `Checkpoint ${row.checkpoint_id} is incomplete: ${chunks.length} of ${count} chunks`,
      );
    }
    return Buffer.concat(chunks.map((chunk) => chunk.value.value()));
  }

  /** Writes a large value as chunk rows, before the row that names them, and returns their count. */
  private async writeChunks(
    key: CheckpointIdentity & { checkpointId: string },
    slot: string,
    bytes: Uint8Array,
    options: { replace: boolean; rootConversationId?: string },
  ): Promise<number> {
    const count = Math.ceil(bytes.byteLength / CHECKPOINT_CHUNK_BYTES);
    const filter = { ...physical(key), task_id: chunkTaskId(slot) };
    for (let idx = 0; idx < count; idx++) {
      const fields = {
        channel: CHUNK_CHANNEL,
        type: 'bytes',
        value: bytes.subarray(idx * CHECKPOINT_CHUNK_BYTES, (idx + 1) * CHECKPOINT_CHUNK_BYTES),
        ...(key.owner == null ? {} : { lc_owner: key.owner }),
        ...(options.rootConversationId == null || key.threadId === options.rootConversationId
          ? {}
          : { lc_parent_thread: options.rootConversationId }),
      };
      await this.db.collection(this.writes).updateOne(
        { ...filter, idx },
        options.replace
          ? {
              $set: fields,
              ...(this.timestamps ? { $currentDate: { upserted_at: true as const } } : {}),
            }
          : {
              $setOnInsert: {
                ...fields,
                ...(this.timestamps ? { upserted_at: new Date() } : {}),
              },
            },
        { upsert: true },
      );
    }
    return count;
  }
  async *list(selection: CheckpointSelection): AsyncGenerator<SerializedCheckpoint> {
    const query: Filter<CheckpointRow> = {
      ...(selection.threadId ? { thread_id: `${selection.owner ?? ''}${selection.threadId}` } : {}),
      ...(selection.checkpointNs == null
        ? {}
        : { checkpoint_ns: `${selection.owner ?? ''}${selection.checkpointNs}` }),
      ...(selection.owner == null ? {} : { lc_owner: selection.owner }),
    };
    for (const [name, value] of Object.entries(selection.metadata ?? {})) {
      if (value !== null && typeof value === 'object')
        throw new Error('Checkpoint metadata filters must be primitive');
      query[`metadata_search.${name}`] = value;
    }
    if (selection.before != null) query.checkpoint_id = { $lt: selection.before };
    let cursor = this.db
      .collection<CheckpointRow>(this.checkpoints)
      .find(query)
      .sort({ checkpoint_id: -1 });
    if (selection.limit != null) cursor = cursor.limit(selection.limit);
    for await (const row of cursor) {
      yield decode(row, selection.owner, await this.checkpointBytes(row));
    }
  }
  async readWrites(
    key: CheckpointIdentity & { checkpointId: string },
    options?: CheckpointReadOptions,
  ): Promise<SerializedCheckpointWrite[]> {
    const legacy = key.owner != null && key.checkpointId === key.legacyCheckpointId;
    const rows = await this.db
      .collection<WriteRow>(this.writes, {
        ...(options?.consistency === 'authoritative' ? { readPreference: 'primary' } : {}),
      })
      .find({
        checkpoint_id: key.checkpointId,
        channel: { $ne: CHUNK_CHANNEL },
        $or: [
          physical(key),
          ...(legacy
            ? [
                {
                  thread_id: key.threadId,
                  checkpoint_ns: key.checkpointNs,
                  lc_owner: { $exists: false },
                },
              ]
            : []),
        ],
      })
      .toArray();
    const slots = new Map<string, WriteRow>();
    for (const row of rows) {
      const slot = JSON.stringify([row.task_id, row.idx]);
      if (!slots.has(slot) || row.checkpoint_ns === `${key.owner ?? ''}${key.checkpointNs}`)
        slots.set(slot, row);
    }
    return Promise.all(
      [...slots.values()].map(async (row) => ({
        taskId: row.task_id,
        index: row.idx,
        channel: row.channel,
        value: {
          type: row.type,
          bytes: row.lc_chunks
            ? await this.readChunks(row, `${row.task_id}:${row.idx}`, row.lc_chunks, options)
            : row.value.value(),
        },
      })),
    );
  }
  async save(
    key: CheckpointIdentity,
    checkpoint: SerializedCheckpoint,
    context: { rootConversationId?: string; storageOwner?: string },
  ): Promise<void> {
    await this.recordStorage(key, context.storageOwner);
    const chunks =
      checkpoint.checkpoint.bytes.byteLength > CHECKPOINT_CHUNK_BYTES
        ? await this.writeChunks(
            { ...key, checkpointId: checkpoint.identity.checkpointId },
            CHECKPOINT_SLOT,
            checkpoint.checkpoint.bytes,
            { replace: true, rootConversationId: context.rootConversationId },
          )
        : 0;
    await this.db.collection(this.checkpoints).updateOne(
      physical({ ...key, checkpointId: checkpoint.identity.checkpointId }),
      {
        $set: {
          ...(context.rootConversationId == null || key.threadId === context.rootConversationId
            ? {}
            : { lc_parent_thread: context.rootConversationId }),
          parent_checkpoint_id: checkpoint.parentCheckpointId,
          type: checkpoint.checkpoint.type,
          checkpoint: chunks ? new Uint8Array(0) : checkpoint.checkpoint.bytes,
          lc_chunks: chunks || null,
          metadata: checkpoint.metadata.bytes,
          metadata_search: checkpoint.metadataSearch,
        },
        ...(this.timestamps ? { $currentDate: { upserted_at: true as const } } : {}),
      },
      { upsert: true },
    );
  }
  async saveWrites(
    key: CheckpointIdentity & { checkpointId: string },
    writes: readonly SerializedCheckpointWrite[],
    options: { replace: boolean; rootConversationId?: string; storageOwner?: string },
  ): Promise<void> {
    await this.recordStorage(key, options.storageOwner);
    const legacy = key.owner != null && key.checkpointId === key.legacyCheckpointId;
    const existing =
      !options.replace && legacy
        ? await this.db
            .collection<WriteRow>(this.writes)
            .find(
              {
                thread_id: key.threadId,
                checkpoint_ns: key.checkpointNs,
                checkpoint_id: key.checkpointId,
                task_id: writes[0]?.taskId,
                lc_owner: { $exists: false },
              },
              { projection: { idx: 1 } },
            )
            .toArray()
        : [];
    const legacySlots = new Set(existing.map((row) => row.idx));
    const pending = writes.filter((write) => !legacySlots.has(write.index));
    const chunked = new Map<SerializedCheckpointWrite, number>();
    for (const write of pending) {
      if (write.value.bytes.byteLength > CHECKPOINT_CHUNK_BYTES) {
        chunked.set(
          write,
          await this.writeChunks(key, `${write.taskId}:${write.index}`, write.value.bytes, options),
        );
      }
    }
    const operations = pending.map((write) => {
      const chunks = chunked.get(write);
      const fields = {
        channel: write.channel,
        type: write.value.type,
        value: chunks == null ? write.value.bytes : new Uint8Array(0),
        lc_chunks: chunks ?? null,
        ...(key.owner == null ? {} : { lc_owner: key.owner }),
        ...(options.rootConversationId == null || key.threadId === options.rootConversationId
          ? {}
          : { lc_parent_thread: options.rootConversationId }),
      };
      return {
        updateOne: {
          filter: { ...physical(key), task_id: write.taskId, idx: write.index },
          update: options.replace
            ? {
                $set: fields,
                ...(this.timestamps ? { $currentDate: { upserted_at: true as const } } : {}),
              }
            : {
                $setOnInsert: {
                  ...fields,
                  ...(this.timestamps ? { upserted_at: new Date() } : {}),
                },
              },
          upsert: true,
        },
      };
    });
    if (operations.length > 0) {
      // eslint-disable-next-line no-restricted-syntax -- Native collection; every operation carries its exact checkpoint ownership.
      await this.db.collection(this.writes).bulkWrite(operations);
    }
  }
  async hasInterrupt(threadId: string): Promise<boolean> {
    return (
      (await this.db
        .collection<WriteRow>(this.writes)
        .countDocuments({ thread_id: threadId, channel: '__interrupt__' }, { limit: 1 })) > 0
    );
  }
  measureMetadata(metadata: Record<string, unknown>): number {
    return mongoose.mongo.BSON.calculateObjectSize(metadata);
  }
  async deleteThread(threadId: string): Promise<void> {
    if (typeof threadId !== 'string') throw new Error('Invalid threadId: expected a string');
    await this.db.collection(this.checkpoints).deleteMany({ thread_id: threadId });
    await this.db.collection(this.writes).deleteMany({ thread_id: threadId });
  }

  async captureGeneration(threadId: string, checkpointNamespace?: string): Promise<string[]> {
    const checkpoints = await this.db
      .collection<{ checkpoint_id?: string }>(this.checkpoints)
      .find(
        {
          thread_id: threadId,
          ...(checkpointNamespace != null
            ? { checkpoint_ns: generationNamespaceFilter(checkpointNamespace) }
            : legacyCheckpointStorageFilter()),
        },
        { projection: { _id: 0, checkpoint_id: 1 } },
      )
      .toArray();
    return checkpoints.reduce<string[]>((ids, checkpoint) => {
      if (typeof checkpoint.checkpoint_id === 'string') {
        ids.push(checkpoint.checkpoint_id);
      }
      return ids;
    }, []);
  }

  async deleteOwnedScope(threadId: string, checkpointNs: string, owner: string): Promise<void> {
    const filter = {
      thread_id: `${owner}${threadId}`,
      checkpoint_ns: generationNamespaceFilter(`${owner}${checkpointNs}`),
      lc_owner: owner,
    };
    await Promise.all([
      this.db.collection(this.checkpoints).deleteMany(filter),
      this.db.collection(this.writes).deleteMany(filter),
    ]);
  }

  async deleteOwned(
    userId: string,
    tenantId: string | undefined,
    conversationIds: readonly string[] | undefined,
  ): Promise<void> {
    const owner = checkpointOwnerNamespacePrefix(userId, tenantId);
    const ownership = { $or: [{ checkpoint_ns: { $regex: `^${owner}` } }, { lc_owner: owner }] };
    const ids = conversationIds == null ? undefined : [...new Set(conversationIds)];
    const batchSize = 128;
    for (let offset = 0; offset < (ids?.length ?? 1); offset += batchSize) {
      const filter = {
        ...ownership,
        ...(ids && {
          $and: [
            {
              $or: [
                {
                  thread_id: {
                    $in: ids
                      .slice(offset, offset + batchSize)
                      .flatMap((id) => [id, `${owner}${id}`]),
                  },
                },
                { lc_parent_thread: { $in: ids.slice(offset, offset + batchSize) } },
              ],
            },
          ],
        }),
      };
      await this.db.collection(this.checkpoints).deleteMany(filter);
      await this.db.collection(this.writes).deleteMany(filter);
    }
  }
  async deleteReference(reference: CheckpointReference, owner?: string): Promise<void> {
    const exact = {
      thread_id: reference.threadId,
      checkpoint_ns: reference.checkpointNs,
      checkpoint_id: reference.checkpointId,
      ...(owner == null
        ? { lc_owner: { $exists: false } }
        : { $or: [{ lc_owner: owner }, { lc_owner: { $exists: false } }] }),
    };
    await this.db.collection(this.writes).deleteMany(exact);
    await this.db.collection(this.checkpoints).deleteOne(exact);
  }
  async deleteReferences(
    references: readonly CheckpointReference[],
    owner?: string,
  ): Promise<void> {
    for (let offset = 0; offset < references.length; offset += 256) {
      const exact = {
        $and: [
          owner == null
            ? { lc_owner: { $exists: false } }
            : { $or: [{ lc_owner: owner }, { lc_owner: { $exists: false } }] },
          {
            $or: references.slice(offset, offset + 256).map((reference) => ({
              thread_id: reference.threadId,
              checkpoint_ns: reference.checkpointNs,
              checkpoint_id: reference.checkpointId,
            })),
          },
        ],
      };
      await this.db.collection(this.writes).deleteMany(exact);
      await this.db.collection(this.checkpoints).deleteMany(exact);
    }
  }
  async deleteGeneration(
    threadId: string,
    generation?: CheckpointGeneration,
    checkpointNamespace?: string,
  ): Promise<void> {
    if (generation && (generation.threadId !== threadId || generation.checkpointIds.length === 0))
      return;
    if (
      (generation &&
        Object.prototype.hasOwnProperty.call(generation, 'checkpointNamespace') &&
        !generation.checkpointNamespace) ||
      (!generation && checkpointNamespace === '')
    ) {
      throw new Error(
        'Legacy checkpoint cleanup requires a captured checkpoint generation, not an empty namespace',
      );
    }
    const namespace = generation ? generation.checkpointNamespace : checkpointNamespace;
    /** A terminal owner deletes its immutable namespace whole: the children the SDK checkpoints under their own
     *  `subagent:` thread ids live inside this generation's namespace, which no other generation or conversation
     *  shares. They are matched by that thread-id prefix, so rows written without a root tag are pruned too. */
    const wholeNamespace = generation == null && namespace != null;
    const filter = {
      ...(wholeNamespace
        ? {
            $or: [
              { thread_id: threadId },
              { thread_id: { $regex: `^${SUBAGENT_CHECKPOINT_THREAD_PREFIX}` } },
            ],
          }
        : { thread_id: threadId }),
      ...(namespace == null
        ? legacyCheckpointStorageFilter()
        : { checkpoint_ns: generationNamespaceFilter(namespace) }),
      ...(generation ? { checkpoint_id: { $in: generation.checkpointIds } } : {}),
    };
    await Promise.all([
      this.db.collection(this.checkpoints).deleteMany(filter),
      this.db.collection(this.writes).deleteMany(filter),
    ]);
  }
}
