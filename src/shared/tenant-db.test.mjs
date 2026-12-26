import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantDb } from "./tenant-db.mjs";

/** Two tenants' records in one collection, read by equality on each key of a filter, which is all these calls write. */
function database() {
  const rows = [{ tenantId: "alpha", user: "u1" }, { tenantId: "beta", user: "u1" }, { user: "u1" }];
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => row[key] === value);
  const found = (filter) => rows.filter((row) => matches(row, filter));
  return {
    rows,
    collection: () => ({
      find: (filter) => found(filter),
      findOne: (filter) => found(filter)[0] ?? null,
      countDocuments: (filter) => found(filter).length,
      aggregate: ([first, ...rest]) => ({ first: first.$match, rest, rows: found(first.$match) }),
      insertOne: (doc) => rows.push(doc),
      updateOne: (filter, { $set }) => Object.assign(found(filter)[0] ?? {}, $set),
      replaceOne: (filter, doc) => ({ filter, doc }),
      deleteMany: (filter) => {
        for (const row of found(filter)) rows.splice(rows.indexOf(row), 1);
      },
    }),
  };
}

test("a service reads, counts, writes and erases in its own tenant alone", () => {
  const db = database();
  const alpha = tenantDb(db, "alpha").collection("things");
  assert.deepEqual(alpha.find({ user: "u1" }).map((row) => row.tenantId), ["alpha"]);
  assert.equal(alpha.countDocuments(), 1);
  assert.equal(alpha.findOne({ tenantId: "beta" }).tenantId, "alpha", "a filter naming another tenant still reads its own");
  const summed = alpha.aggregate([{ $count: "n" }]);
  assert.deepEqual([summed.first, summed.rows.length, summed.rest], [{ tenantId: "alpha" }, 1, [{ $count: "n" }]]);
  alpha.insertOne({ user: "u2" });
  assert.equal(db.rows.at(-1).tenantId, "alpha");
  assert.deepEqual(alpha.replaceOne({ _id: 1 }, { n: 2 }), { filter: { _id: 1, tenantId: "alpha" }, doc: { n: 2, tenantId: "alpha" } });
  alpha.deleteMany({});
  assert.deepEqual(db.rows.map((row) => row.tenantId), ["beta", undefined]);
});

test("nothing is read without a tenant, and no call the rule was not written for exists", () => {
  for (const none of [undefined, "", "__SYSTEM__ x", 7]) assert.throws(() => tenantDb(database(), none), /needs the tenant/);
  assert.equal(tenantDb(database(), "alpha").collection("things").estimatedDocumentCount, undefined);
});
