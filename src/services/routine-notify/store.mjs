// The Mongo reads `tick` needs, against the head's `schedules` and `scheduleruns` collections
// (`packages/data-schemas/src/schema/schedule.ts` and `scheduleRun.ts` in the fork). Read only,
// and scoped to one owner: the inbox token delivers to exactly one user, so a run of anybody
// else's must never reach that phone.
import { ObjectId } from "mongodb";
import { firstLineOf, presentsCard, saysSomething } from "./result-line.mjs";

const OUTCOMES = ["success", "error", "requires_action", "interrupted"];

/** The accounts that have a schedule and still have access: who else the notifier runs a pass for. */
export async function scheduleOwners(mongo) {
  const db = await mongo.db();
  const owners = await db.collection("schedules").distinct("user", { deleting: { $ne: true } });
  if (owners.length === 0) return [];
  const there = await db.collection("users").find({ _id: { $in: owners }, accessEndedAt: null }, { projection: { _id: 1 } }).toArray();
  return there.map((user) => String(user._id));
}

export function createStore({ mongo, ownerUserId }) {
  const owner = new ObjectId(ownerUserId);
  return {
    async runsSince(cursor) {
      const db = await mongo.db();
      return db
        .collection("scheduleruns")
        .find({ user: owner, status: { $in: OUTCOMES }, updatedAt: { $gte: cursor } })
        .project({ scheduleId: 1, status: 1, error: 1, mcp: 1, unanswered: 1, conversationId: 1, updatedAt: 1 })
        .sort({ updatedAt: 1 })
        .limit(200)
        .toArray();
    },
    async disabledSchedules() {
      const db = await mongo.db();
      const rows = await db
        .collection("schedules")
        .find({ user: owner, enabled: false, deleting: { $ne: true }, disabledReason: { $exists: true, $ne: null } })
        .project({ id: 1, name: 1, disabledReason: 1, agent_id: 1, ownerDeletedAgent: 1 })
        .toArray();
      // One the owner switched off by deleting its agent is no news to them. Once on another agent, it is told of as any.
      return rows
        .filter((r) => !(r.disabledReason === "agent_deleted" && r.ownerDeletedAgent === r.agent_id))
        .map((r) => ({ id: r.id, name: r.name, disabledReason: r.disabledReason }));
    },
    /**
     * The first line of the newest answer each of these conversations holds, by conversation id; `""` for an answer that is only a card, `false`
     * for one that wrote only before its last step, null for one with nothing to read, and no entry while no finished answer is saved. `messages.user` is the owner's id as
     * the head stores it, a string (unlike `scheduleruns.user`, an ObjectId), so a conversation of anybody else's is never read.
     */
    async resultLines(conversationIds) {
      if (conversationIds.length === 0) return {};
      const db = await mongo.db();
      const rows = await db
        .collection("messages")
        .find({ user: ownerUserId, conversationId: { $in: conversationIds }, isCreatedByUser: false })
        .project({ conversationId: 1, content: 1, text: 1, unfinished: 1 })
        .sort({ createdAt: -1 })
        .limit(500)
        .toArray();
      const lines = {};
      const read = new Set();
      for (const row of rows) {
        // The newest answer alone: one with no line of its own never takes an older one's, which could be the quiet marker of an earlier check.
        if (read.has(row.conversationId)) continue;
        read.add(row.conversationId);
        if (row.unfinished !== true) lines[row.conversationId] = firstLineOf(row) ?? (presentsCard(row) ? "" : saysSomething(row) ? false : null);
      }
      return lines;
    },
    async scheduleNames(ids) {
      const db = await mongo.db();
      const rows = await db.collection("schedules").find({ user: owner, id: { $in: ids } }).project({ id: 1, name: 1 }).toArray();
      return Object.fromEntries(rows.map((r) => [r.id, r.name]));
    },
  };
}
