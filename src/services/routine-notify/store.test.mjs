import { test } from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createStore } from "./store.mjs";

const OWNER = "aaaaaaaaaaaaaaaaaaaaaaaa";

/** A Mongo stand-in that records every find() filter and returns canned rows. */
function recordingMongo(rows = []) {
  const finds = [];
  const cursor = (filter) => {
    const c = { project: () => c, sort: () => c, limit: () => c, toArray: async () => rows };
    finds.push(filter);
    return c;
  };
  return { finds, mongo: { db: async () => ({ collection: (name) => ({ find: (f) => cursor({ collection: name, ...f }) }) }) } };
}

test("every query is scoped to the owner as an ObjectId, never a string", async () => {
  const { finds, mongo } = recordingMongo();
  const store = createStore({ mongo, ownerUserId: OWNER });
  await store.runsSince(new Date());
  await store.disabledSchedules();
  await store.scheduleNames(["s1"]);
  assert.equal(finds.length, 3);
  for (const f of finds) {
    assert.ok(f.user instanceof ObjectId, `${f.collection} filter has a string user: it would match nothing`);
    assert.equal(f.user.toString(), OWNER);
  }
});

test("runs are limited to outcome statuses; started and skipped rows never come back", async () => {
  const { finds, mongo } = recordingMongo();
  await createStore({ mongo, ownerUserId: OWNER }).runsSince(new Date());
  const statuses = finds[0].status.$in;
  assert.deepEqual([...statuses].sort(), ["error", "interrupted", "requires_action", "success"]);
});

test("the cursor is inclusive and a deleting schedule is never reported as switched off", async () => {
  const { finds, mongo } = recordingMongo();
  const store = createStore({ mongo, ownerUserId: OWNER });
  const cursor = new Date("2026-10-05T10:00:00Z");
  await store.runsSince(cursor);
  await store.disabledSchedules();
  assert.deepEqual(finds[0].updatedAt, { $gte: cursor });
  assert.deepEqual(finds[1].deleting, { $ne: true });
  assert.equal(finds[1].enabled, false);
});

test("a schedule the owner switched off by deleting its agent is not reported; any other switch-off is", async () => {
  const off = (id, more) => ({ id, name: id, disabledReason: "agent_deleted", agent_id: "agent_1", ...more });
  const { mongo } = recordingMongo([
    off("mine", { ownerDeletedAgent: "agent_1" }),
    off("gone"),
    off("moved", { ownerDeletedAgent: "agent_0" }),
    off("failing", { ownerDeletedAgent: "agent_1", disabledReason: "too_many_failures" }),
  ]);
  const reported = await createStore({ mongo, ownerUserId: OWNER }).disabledSchedules();
  assert.deepEqual(reported.map((each) => each.id), ["gone", "moved", "failing"]);
});

test("an owner id that is not an ObjectId is refused at construction", () => {
  assert.throws(() => createStore({ mongo: {}, ownerUserId: "not-an-id" }));
});

test("the first line of a result is read for the owner's own messages only, as the head stores the id: a string", async () => {
  const rows = [
    { conversationId: "c1", content: [{ type: "text", text: "# Newest answer\nbody" }] },
    { conversationId: "c1", content: [{ type: "text", text: "Older answer" }] },
    { conversationId: "c2", content: [{ type: "think", think: "x" }] },
    { conversationId: "c2", content: [{ type: "text", text: "An earlier check's answer" }] },
  ];
  const { finds, mongo } = recordingMongo(rows);
  const lines = await createStore({ mongo, ownerUserId: OWNER }).resultLines(["c1", "c2"]);
  assert.deepEqual(lines, { c1: "Newest answer", c2: null }, "c2's newest answer has nothing to read: the older one is not taken for it");
  assert.equal(finds[0].collection, "messages");
  assert.equal(finds[0].user, OWNER);
  assert.equal(finds[0].isCreatedByUser, false);
  assert.deepEqual(finds[0].conversationId, { $in: ["c1", "c2"] });
});
