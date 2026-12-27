// The head's database as one tenant's: what a service reads and writes there carries the tenant of the installation it serves, as the head's own queries
// do (`apps/librechat`, the isolation plugin; docs/develop/identity.md, "Keeping tenants apart"). Every filter and every inserted document names it and an
// aggregation starts with it. Only the calls written here exist, so one the rule was never written for fails instead of reading every tenant.
const TENANT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * @param {import("mongodb").Db} db
 * @param {string} tenantId the id of the tenant file the service loaded; without one nothing is read
 */
export function tenantDb(db, tenantId) {
  if (typeof tenantId !== "string" || !TENANT.test(tenantId)) throw new Error("a query of the head's database needs the tenant it is for");
  const scoped = (filter) => ({ ...filter, tenantId });
  return {
    collection(name) {
      const c = db.collection(name);
      return {
        find: (filter, options) => c.find(scoped(filter), options),
        findOne: (filter, options) => c.findOne(scoped(filter), options),
        countDocuments: (filter, options) => c.countDocuments(scoped(filter), options),
        distinct: (key, filter, options) => c.distinct(key, scoped(filter), options),
        aggregate: (pipeline, options) => c.aggregate([{ $match: { tenantId } }, ...pipeline], options),
        insertOne: (doc) => c.insertOne(scoped(doc)),
        updateOne: (filter, update, options) => c.updateOne(scoped(filter), update, options),
        updateMany: (filter, update, options) => c.updateMany(scoped(filter), update, options),
        replaceOne: (filter, replacement, options) => c.replaceOne(scoped(filter), scoped(replacement), options),
        deleteOne: (filter, options) => c.deleteOne(scoped(filter), options),
        deleteMany: (filter, options) => c.deleteMany(scoped(filter), options),
        createIndex: (keys, options) => c.createIndex(keys, options),
      };
    },
  };
}
