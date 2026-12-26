// The chats an outside app's question made (`docs/develop/outside-doors.md`, "Asking a voice"). What is in one was written by
// the app and by what answered it, not by the person, so whatever learns from chats in the background leaves them out. The head
// keeps the mark (`api/server/services/outside/asks.js`) from before the chat's first turn, for as long as the person.

export const ASKED_CHATS = "tenantoutsideasks";

/** Those of `conversationIds` an app's question made or was copied into. @param {import("mongodb").Db} db */
export async function askedAmong(db, conversationIds) {
  if (conversationIds.length === 0) return new Set();
  const rows = await db.collection(ASKED_CHATS).find({ conversationId: { $in: conversationIds } }, { projection: { conversationId: 1 } }).toArray();
  return new Set(rows.map((row) => row.conversationId));
}
