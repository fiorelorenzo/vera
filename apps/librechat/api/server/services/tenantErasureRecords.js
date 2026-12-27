/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * What the head keeps so an erasure touches the right things, in native collections. Accounts are found by address across tenants
 * on purpose, and ids name one record in one tenant (`config/tenant-stamp.js`):
 *
 *   tenanterasedaccounts    `{ _id: <opaque id> }` of every account that is being or has been erased. Background passes ask before they
 *                           start and before their last write, so nothing writes such a person back. The opaque id names nobody.
 *   tenantsharedprojects    `{ _id: <project id> }` of every project that was ever shared. Such a project passes to the owner when its
 *                           owner is erased, even if nobody reads it now: colleagues may have written in it.
 *   tenantaddresses         `{ userId, email }`: every address a live account has been seen with, so an address that was somebody else's
 *                           before is never used to match. A person's rows go when they are erased.
 */
const mongoose = require('mongoose');
const { runAsSystem, tenantMatch } = require('@librechat/data-schemas');
const { erasedIdOf } = require('./tenantIdentity');

const ERASED = 'tenanterasedaccounts';
const SHARED = 'tenantsharedprojects';
const ADDRESSES = 'tenantaddresses';

const collection = (name) => mongoose.connection.collection(name);
const normalize = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

async function markErased(userId) {
  const opaque = erasedIdOf(userId);
  if (!opaque) {
    throw new Error('there is no identity key to name an erased account with');
  }
  await collection(ERASED).replaceOne({ _id: opaque }, {}, { upsert: true });
}

/** Only for an erasure that was cancelled before anything was erased. */
async function unmarkErased(userId) {
  const opaque = erasedIdOf(userId);
  if (opaque) {
    await collection(ERASED).deleteOne({ _id: opaque });
  }
}

async function isErased(userId) {
  const opaque = userId ? erasedIdOf(String(userId)) : null;
  return (
    opaque != null && (await collection(ERASED).countDocuments({ _id: opaque }, { limit: 1 })) > 0
  );
}

/** Records these projects as shared once, whatever becomes of their grants, each with the tenant of the context. */
async function rememberShared(ids) {
  if (ids.length === 0) {
    return;
  }
  const tenant = tenantMatch('Remembering shared projects');
  await collection(SHARED).bulkWrite(
    ids.map((id) => ({
      updateOne: {
        filter: { _id: String(id) },
        update: { $setOnInsert: { _id: String(id), ...tenant } },
        upsert: true,
      },
    })),
  );
}

/** Every project of the tenant that has a grant now. */
async function rememberAllShared() {
  await rememberShared(
    await mongoose.models.AclEntry.collection.distinct('resourceId', {
      resourceType: 'project',
      ...tenantMatch('Listing shared projects'),
    }),
  );
}

/** Which of these project ids were ever shared. */
async function everShared(ids) {
  const rows = await collection(SHARED)
    .find({ _id: { $in: ids.map(String) } })
    .toArray();
  return new Set(rows.map((row) => String(row._id)));
}

async function forgetShared(ids) {
  await collection(SHARED).deleteMany({ _id: { $in: ids.map(String) } });
}

async function rememberAddress(userId, email) {
  const address = normalize(email);
  if (!userId || !address) {
    return;
  }
  const row = { userId: String(userId), email: address };
  await collection(ADDRESSES).replaceOne(row, row, { upsert: true });
}

/** The address every account has now. */
async function rememberAllAddresses() {
  /** Across tenants: an address is matched only when no account of any tenant has had it. */
  const accounts = await runAsSystem(async () => mongoose.models.User.find({}, '_id email').lean());
  for (const account of accounts) {
    await rememberAddress(account._id, account.email);
  }
}

/**
 * The addresses that may be matched for this account: the ones it has or had that no other account has or had. An address is not a
 * person, so one that was somebody else's too names nothing.
 */
async function exclusiveAddresses(userId, email) {
  const rows = await collection(ADDRESSES)
    .find({ userId: String(userId) })
    .toArray();
  const mine = [...new Set([normalize(email), ...rows.map((row) => row.email)])].filter(Boolean);
  const exclusive = [];
  const ObjectId = mongoose.Types.ObjectId;
  for (const address of mine) {
    /** Across tenants, as above: an account of another tenant keeps the address out of the match. */
    const account = await runAsSystem(async () =>
      mongoose.models.User.exists({ email: address, _id: { $ne: new ObjectId(userId) } }),
    );
    const held =
      account != null ||
      (await collection(ADDRESSES).countDocuments(
        { email: address, userId: { $ne: String(userId) } },
        { limit: 1 },
      )) > 0;
    if (!held) {
      exclusive.push(address);
    }
  }
  /** The identity header has room for a few: the current one first. */
  return exclusive.slice(0, 6);
}

async function forgetAddresses(userId) {
  return (await collection(ADDRESSES).deleteMany({ userId: String(userId) })).deletedCount ?? 0;
}

module.exports = {
  COLLECTIONS: [ERASED, SHARED, ADDRESSES],
  markErased,
  unmarkErased,
  isErased,
  rememberShared,
  rememberAllShared,
  everShared,
  forgetShared,
  rememberAddress,
  rememberAllAddresses,
  exclusiveAddresses,
  forgetAddresses,
};
