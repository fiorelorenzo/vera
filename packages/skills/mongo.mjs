// One lazy connection to the head's Mongo. The compose file publishes it on loopback only
// (`127.0.0.1:27018`, `--noauth`), so this is a host-local read of the conversation history and
// a single-field write to `agents.skills`; nothing here is reachable from another machine.
import { MongoClient } from "mongodb";

import { DEFAULT_MONGO_URI, mongoUri } from "@assistant/core/mongo-uri.mjs";
export { DEFAULT_MONGO_URI };

export function createMongo({ uri = mongoUri(), dbName = "LibreChat" } = {}) {
  let client = null;
  let connecting = null;
  async function db() {
    if (!client) {
      connecting ??= (async () => {
        const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
        await c.connect();
        client = c;
      })().finally(() => {
        connecting = null;
      });
      await connecting;
    }
    return client.db(dbName);
  }
  async function close() {
    const c = client;
    client = null;
    await c?.close();
  }
  return { db, close };
}
