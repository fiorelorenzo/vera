// One lazy connection to the head's Mongo. The compose file publishes it on loopback only
// (`127.0.0.1:27018`, `--noauth`), so this is a host-local read of the conversation history and
// a single-field write to `agents.skills`; nothing here is reachable from another machine.
import { MongoClient, ObjectId } from "mongodb";

import { DEFAULT_MONGO_URI, mongoUri } from "../../shared/mongo-uri.mjs";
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
  /**
   * The head's database as a whole, every tenant's records, for the system's own questions: `reason` says which, at the call. Reading a
   * person's or a tenant's records goes through `db()`.
   */
  async function everyTenant(reason) {
    if (!reason) throw new Error("a read across every tenant says why");
    await db();
    return client.db(dbName);
  }
  async function close() {
    const c = client;
    client = null;
    await c?.close();
  }
  return { db, everyTenant, close };
}

/**
 * The person of a head user id as a background job pays for them: `{ userId, email }`, or null for an account that is gone or is a
 * guest's (the head signs nothing for a guest, so no service spends anything on one's behalf).
 */
export async function personOf(mongo, userId) {
  const id = String(userId ?? "").toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  const user = await (await mongo.db()).collection("users").findOne({ _id: new ObjectId(id) }, { projection: { email: 1, role: 1 } });
  return user?.email && user.role !== "GUEST" ? { userId: id, email: user.email } : null;
}
