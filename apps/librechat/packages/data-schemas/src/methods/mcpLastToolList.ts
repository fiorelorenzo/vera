import type { Collection, Document, ObjectId } from 'mongodb';
import { buildIndexWithRetry } from '~/utils/retry';

const COLLECTION_NAME = 'mcp_last_tool_lists';

export interface MCPLastToolListScope {
  userId: string;
  serverName: string;
  /** Which client capabilities the list was read with; each profile has its own row. What removes rows removes both. */
  capabilityProfile?: string;
}

export interface MCPLastToolList extends MCPLastToolListScope {
  /** A digest of the server's configuration and the release that wrote the list. */
  key: string;
  /** The catalog as JSON text: tool names carry characters a document key may not. */
  tools: string;
  /** Of a server that signs the person in: which sign-in the list was read under (`api`'s `readMCPSignIn`). */
  credential?: string;
}

/** A note that a server did not answer a person (`api`'s `mcp/holds.ts`), in the row of the list it takes the place of. */
export interface MCPServerHoldRow {
  needsSignIn: boolean;
  failures: number;
  /** Before this the server is not tried. */
  retryAt: Date;
  /** When the note stops standing; the database removes the row then. */
  expireAt: Date;
}

/** The people who hold kept lists, with what says whether they still may. `person` is null once the account is gone or ended. */
export interface MCPLastToolListHolder {
  userId: string;
  serverNames: string[];
  person: { _id: ObjectId; email?: string; role?: string } | null;
}

export interface MCPLastToolListMethods {
  findMCPLastToolList: (
    scope: MCPLastToolListScope,
    key: string,
    credential?: string,
  ) => Promise<string | null>;
  /** What a person's row for a server holds, whatever its key: to say why a list was not found. */
  findMCPKeptRow: (
    scope: MCPLastToolListScope,
  ) => Promise<{ key: string; credential?: string; list: boolean } | null>;
  /** Removes the row unless it is a list kept under this sign-in. */
  deleteMCPListUnlessUnder: (scope: MCPLastToolListScope, credential: string) => Promise<void>;
  /** Removes a kept list, unless it is of the sign-in given, and never a note. */
  deleteMCPKeptList: (scope: MCPLastToolListScope, unless?: string) => Promise<void>;
  /** Keeps nothing for a person whose access has ended or whose account is gone or being deleted. */
  saveMCPLastToolList: (list: MCPLastToolList) => Promise<void>;
  findMCPLastToolListHolders: () => Promise<MCPLastToolListHolder[]>;
  findMCPServerHold: (scope: MCPLastToolListScope, key: string) => Promise<MCPServerHoldRow | null>;
  /** Writes the note where the list was, under the same access rule. */
  saveMCPServerHold: (
    note: MCPLastToolListScope & MCPServerHoldRow & { key: string },
  ) => Promise<void>;
  /** Removes a note and never a list. */
  deleteMCPServerHold: (scope: MCPLastToolListScope) => Promise<void>;
  /** Every list of a person, or only those of the named servers. */
  deleteMCPLastToolLists: (userId: string, serverNames?: readonly string[]) => Promise<void>;
  /**
   * Removes every list that is not of one of these servers under one of these keys, and answers whose they were. A server given
   * without a key keeps all of its own, and one stored in the database (one a person added) is not judged here: its key is known only
   * per turn.
   */
  pruneMCPLastToolLists: (
    current: Array<{ serverName: string; key?: string }>,
  ) => Promise<string[]>;
}

type ListDocument = MCPLastToolListScope & { _id: string; key: string } & Partial<
    Pick<MCPLastToolList, 'tools' | 'credential'> & MCPServerHoldRow
  >;

/**
 * A connection without MCP Apps (a runner's connector list, the head reading on its own, the sync) asks the same person's server as
 * their chats do, under another key: in one row it would take the chats' list with it. The row without a suffix is the MCP Apps one,
 * which is what chats read where Apps is on.
 */
const listId = (userId: string, serverName: string, capabilityProfile?: string): string =>
  JSON.stringify(
    capabilityProfile === 'standard'
      ? [String(userId), serverName, capabilityProfile]
      : [String(userId), serverName],
  );

const everyListId = (userId: string, serverName: string): string[] => [
  listId(userId, serverName),
  listId(userId, serverName, 'standard'),
];

/** TENANT-ONLY (LOR-1704): the last tool list each person got from each MCP server, one row per pair, kept across restarts. */
export function createMCPLastToolListMethods(
  mongoose: typeof import('mongoose'),
): MCPLastToolListMethods {
  const collection = (): Collection<ListDocument> =>
    mongoose.connection.collection<ListDocument>(COLLECTION_NAME);

  const peopleWithAccess = (userIds: string[]) =>
    mongoose.connection
      .collection('users')
      .find<Document & { _id: ObjectId; email?: string; role?: string }>(
        {
          _id: {
            $in: userIds
              .filter((id) => mongoose.isValidObjectId(id))
              .map((id) => new mongoose.Types.ObjectId(id)),
          },
          accessEndedAt: null,
          agentTriggerDeletionStartedAt: null,
          $or: [{ guestExpiresAt: null }, { guestExpiresAt: { $gt: new Date() } }],
        },
        { projection: { email: 1, role: 1 } },
      )
      .toArray();

  let expiryIndexed: Promise<string> | undefined;

  /** Writes a person's row for a server, leaving of it only what was written. */
  async function write(
    { userId, serverName, capabilityProfile }: MCPLastToolListScope,
    set: { key: string } & Partial<
      Pick<MCPLastToolList, 'tools' | 'credential'> & MCPServerHoldRow
    >,
    unset: Partial<Record<'tools' | 'credential' | keyof MCPServerHoldRow, ''>>,
  ): Promise<void> {
    const _id = listId(userId, serverName, capabilityProfile);
    await collection().updateOne(
      { _id },
      { $set: { userId: String(userId), serverName, ...set }, $unset: unset },
      { upsert: true },
    );
    /** Read after the write: an access that ends from here on removes the row itself, one that ended before is seen here. */
    if ((await peopleWithAccess([String(userId)])).length === 0) {
      await collection().deleteOne({ _id });
    }
  }

  return {
    async findMCPKeptRow({ userId, serverName, capabilityProfile }) {
      const found = await collection().findOne(
        { _id: listId(userId, serverName, capabilityProfile) },
        { projection: { key: 1, credential: 1, expireAt: 1 } },
      );
      return found
        ? { key: found.key, credential: found.credential, list: found.expireAt == null }
        : null;
    },
    async findMCPServerHold({ userId, serverName, capabilityProfile }, key) {
      const found = await collection().findOne({
        _id: listId(userId, serverName, capabilityProfile),
        key,
        expireAt: { $gt: new Date() },
      });
      return found?.retryAt != null && found.expireAt != null
        ? {
            needsSignIn: found.needsSignIn === true,
            failures: found.failures ?? 1,
            retryAt: found.retryAt,
            expireAt: found.expireAt,
          }
        : null;
    },
    async saveMCPServerHold({ key, needsSignIn, failures, retryAt, expireAt, ...scope }) {
      /** Only rows with `expireAt` expire: a kept list has none. */
      expiryIndexed ??= buildIndexWithRetry(
        () => collection().createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
        `createIndex(${COLLECTION_NAME}.expireAt)`,
      ).catch((error: unknown) => {
        expiryIndexed = undefined;
        throw error;
      });
      await expiryIndexed;
      await write(
        scope,
        { key, needsSignIn, failures, retryAt, expireAt },
        { tools: '', credential: '' },
      );
    },
    async deleteMCPServerHold({ userId, serverName }) {
      await collection().deleteMany({
        _id: { $in: everyListId(userId, serverName) },
        retryAt: { $exists: true },
      });
    },
    async deleteMCPListUnlessUnder({ userId, serverName }, credential) {
      await collection().deleteMany({
        _id: { $in: everyListId(userId, serverName) },
        credential: { $ne: credential },
      });
    },
    async deleteMCPKeptList({ userId, serverName }, unless) {
      await collection().deleteMany({
        _id: { $in: everyListId(userId, serverName) },
        tools: { $exists: true },
        ...(unless != null && { credential: { $ne: unless } }),
      });
    },
    async findMCPLastToolList({ userId, serverName, capabilityProfile }, key, credential) {
      const found = await collection().findOne({
        _id: listId(userId, serverName, capabilityProfile),
        key,
        ...(credential != null && { credential }),
      });
      return found?.tools ?? null;
    },
    async saveMCPLastToolList({ key, tools, credential, ...scope }) {
      await write(
        scope,
        { key, tools, ...(credential != null && { credential }) },
        {
          needsSignIn: '',
          failures: '',
          retryAt: '',
          expireAt: '',
          ...(credential == null && { credential: '' }),
        },
      );
    },
    async findMCPLastToolListHolders() {
      const rows = await collection()
        .find({}, { projection: { userId: 1, serverName: 1 } })
        .toArray();
      const held = new Map<string, string[]>();
      for (const { userId, serverName } of rows) {
        held.set(userId, [...new Set([...(held.get(userId) ?? []), serverName])]);
      }
      const people = new Map(
        (await peopleWithAccess([...held.keys()])).map((person) => [String(person._id), person]),
      );
      return Array.from(held, ([userId, serverNames]) => ({
        userId,
        serverNames,
        person: people.get(userId) ?? null,
      }));
    },
    async deleteMCPLastToolLists(userId, serverNames) {
      await collection().deleteMany(
        serverNames
          ? { _id: { $in: serverNames.flatMap((serverName) => everyListId(userId, serverName)) } }
          : { userId: String(userId) },
      );
    },
    async pruneMCPLastToolLists(current) {
      const added: string[] = await mongoose.connection
        .collection('mcpservers')
        .distinct('serverName');
      const kept = [...current, ...added.map((serverName) => ({ serverName }))];
      const stale = kept.length ? { $nor: kept } : {};
      const names: string[] = await collection().distinct('serverName', stale);
      await collection().deleteMany(stale);
      return names;
    },
  };
}
