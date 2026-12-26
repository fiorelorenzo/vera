/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Asking a voice".
 *
 * The chats an outside app's question made (`asks.js`): what Vera learns or prepares in the background leaves them out, since
 * what they hold is the app's words and what answered them. Its own module, with no dependency, so any reader can ask it.
 */
const mongoose = require('mongoose');

/** `conversationIds` without the asked ones, in order. `src/shared/asked-chats.mjs` is the services' same read. */
async function withoutAsked(conversationIds, connection = mongoose.connection) {
  if (conversationIds.length === 0) {
    return [];
  }
  const rows = await connection
    .collection('tenantoutsideasks')
    .find({ conversationId: { $in: conversationIds } }, { projection: { conversationId: 1 } })
    .toArray();
  const asked = new Set(rows.map((row) => row.conversationId));
  return conversationIds.filter((id) => !asked.has(id));
}

module.exports = { withoutAsked };
