import type { Collection } from 'mongodb';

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

export interface MCPLastToolListMethods {
  findMCPLastToolList: (scope: MCPLastToolListScope, key: string) => Promise<string | null>;
  saveMCPLastToolList: (list: MCPLastToolList) => Promise<void>;
  /** Every list of a person, or only those of the named servers. */
  deleteMCPLastToolLists: (userId: string, serverNames?: readonly string[]) => Promise<void>;
  /** Removes every list that is not of one of these servers under one of these keys. */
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
    },
    async deleteMCPLastToolLists(userId, serverNames) {
      await collection().deleteMany(
        serverNames
          ? { _id: { $in: serverNames.map((serverName) => listId(userId, serverName)) } }
          : { userId: String(userId) },
      );
    },
    async pruneMCPLastToolLists(current) {
      await collection().deleteMany(current.length ? { $nor: current } : {});
    },
  };
}
