// What a pay-per-use provider billed each person over a period, read from the head's `transactions` ledger. The same rows
// and the same dollars as `GET /api/tenant/usage` (a credit row is never a spend; a million credits is a dollar; a subscription's rows
// are what a plan covered, not what was billed; a row a person's own API key paid is theirs, not the installation's). Throws when the
// database cannot be read: the caller logs `unmeasured`, never a zero in its place.
import { mongoUri } from "../shared/mongo-uri.mjs";
import { tenantDb } from "../shared/tenant-db.mjs";

const CREDITS_PER_USD = 1e6;
const SUBSCRIPTION_KINDS = ["subscription"];

/** The aggregation: billable US dollars per user over `[from, to)`. Exported for the test. */
export function spendPipeline(from, to) {
  return [
    { $match: { createdAt: { $gte: from, $lt: to }, tokenType: { $in: ["prompt", "completion"] }, providerKind: { $nin: SUBSCRIPTION_KINDS }, ownKey: { $ne: true } } },
    { $group: { _id: "$user", credits: { $sum: { $abs: "$tokenValue" } } } },
  ];
}

/** Which of these account ids the head still has in the tenant. Throws when the database cannot be read. */
export async function readAccounts(ids, { tenantId, uri = mongoUri(), connect = async (u) => new (await import("mongodb")).MongoClient(u, { serverSelectionTimeoutMS: 10_000 }) } = {}) {
  const { ObjectId } = await import("mongodb");
  const client = await connect(uri);
  try {
    await client.connect();
    const users = tenantDb(client.db(), tenantId).collection("users");
    const rows = await users.find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { _id: 1 } }).toArray();
    // A database that holds no account at all (the wrong one, one being restored) says nothing about anybody.
    if (rows.length === 0 && !(await users.findOne({}, { projection: { _id: 1 } }))) throw new Error("the head's database holds no account");
    return rows.map((row) => String(row._id));
  } finally {
    await client.close();
  }
}

/**
 * @param {{ from: Date, to: Date }} period
 * @param {{ tenantId: string, uri?: string, connect?: (uri: string) => Promise<{ connect: () => Promise<unknown>, db: () => any, close: () => Promise<void> }> }} [deps]
 * @returns {Promise<Array<{ userId: string, costUsd: number }>>}
 */
export async function readSpend({ from, to }, { tenantId, uri = mongoUri(), connect = async (u) => new (await import("mongodb")).MongoClient(u, { serverSelectionTimeoutMS: 10_000 }) } = {}) {
  const client = await connect(uri);
  try {
    await client.connect();
    const rows = await tenantDb(client.db(), tenantId).collection("transactions").aggregate(spendPipeline(from, to)).toArray();
    return rows.filter((row) => row._id != null).map((row) => ({ userId: String(row._id), costUsd: row.credits / CREDITS_PER_USD }));
  } finally {
    await client.close();
  }
}
