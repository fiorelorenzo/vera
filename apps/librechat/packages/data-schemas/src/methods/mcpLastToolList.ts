import type { Collection, Document, ObjectId } from 'mongodb';

const COLLECTION_NAME = 'mcp_last_tool_lists';

export interface MCPLastToolListScope {
  userId: string;
  serverName: string;
}

export interface MCPLastToolList extends MCPLastToolListScope {
  /** A digest of the server's configuration and the release that wrote the list. */
  key: string;
  /** The catalog as JSON text: tool names carry characters a document key may not. */
  tools: string;
}

/** The people who hold kept lists, with what says whether they still may. `person` is null once the account is gone or ended. */
export interface MCPLastToolListHolder {
  userId: string;
  serverNames: string[];
  person: { _id: ObjectId; email?: string; role?: string } | null;
}

export interface MCPLastToolListMethods {
  findMCPLastToolList: (scope: MCPLastToolListScope, key: string) => Promise<string | null>;
  /** Keeps nothing for a person whose access has ended or whose account is gone or being deleted. */
  saveMCPLastToolList: (list: MCPLastToolList) => Promise<void>;
  findMCPLastToolListHolders: () => Promise<MCPLastToolListHolder[]>;
  /** Every list of a person, or only those of the named servers. */
  deleteMCPLastToolLists: (userId: string, serverNames?: readonly string[]) => Promise<void>;
  /**
   * Removes every list that is not of one of these servers under one of these keys. A server stored in the database (one a person
   * added) is not judged here: its key is known only per turn.
   */
  pruneMCPLastToolLists: (current: Array<{ serverName: string; key: string }>) => Promise<void>;
}

type ListDocument = MCPLastToolList & { _id: string };

const listId = (userId: string, serverName: string): string =>
  JSON.stringify([String(userId), serverName]);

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

  return {
    async findMCPLastToolList({ userId, serverName }, key) {
      const found = await collection().findOne({ _id: listId(userId, serverName), key });
      return found?.tools ?? null;
    },
    async saveMCPLastToolList({ userId, serverName, key, tools }) {
      await collection().updateOne(
        { _id: listId(userId, serverName) },
        { $set: { userId: String(userId), serverName, key, tools } },
        { upsert: true },
      );
      /** Read after the write: an access that ends from here on removes the row itself, one that ended before is seen here. */
      if ((await peopleWithAccess([String(userId)])).length === 0) {
        await collection().deleteOne({ _id: listId(userId, serverName) });
      }
    },
    async findMCPLastToolListHolders() {
      const rows = await collection()
        .find({}, { projection: { userId: 1, serverName: 1 } })
        .toArray();
      const held = new Map<string, string[]>();
      for (const { userId, serverName } of rows) {
        held.set(userId, [...(held.get(userId) ?? []), serverName]);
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
          ? { _id: { $in: serverNames.map((serverName) => listId(userId, serverName)) } }
          : { userId: String(userId) },
      );
    },
    async pruneMCPLastToolLists(current) {
      const added: string[] = await mongoose.connection
        .collection('mcpservers')
        .distinct('serverName');
      const kept = [...current, ...added.map((serverName) => ({ serverName }))];
      await collection().deleteMany(kept.length ? { $nor: kept } : {});
    },
  };
}
