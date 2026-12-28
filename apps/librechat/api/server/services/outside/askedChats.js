/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Asking a voice".
 *
 * The chats an outside app's question made (`asks.js`): what Vera learns or prepares in the background leaves them out, since
 * what they hold is the app's words and what answered them. Its own module, with no dependency of Vera's own, so any reader can ask it.
 */
const mongoose = require('mongoose');
const { tenantCollection } = require('@librechat/data-schemas');

/** The person's `conversationIds` without the asked ones, in order. `src/shared/asked-chats.mjs` is the services' same read. */
async function withoutAsked(userId, conversationIds, connection = mongoose.connection) {
  if (conversationIds.length === 0) {
    return [];
  }
  /* A chat's mark, a copy's included, is written under the id of the person whose chat it is. */
  const rows = await tenantCollection(connection.collection('tenantoutsideasks'))
    .find(
      { userId: String(userId), conversationId: { $in: conversationIds } },
      { projection: { conversationId: 1 } },
    )
    .toArray();
  const asked = new Set(rows.map((row) => row.conversationId));
  return conversationIds.filter((id) => !asked.has(id));
}

/**
 * The app behind each of the viewer's asked chats among `conversationIds`, by the name its access was let in under: what waits
 * in one is the app's question, and is said to be where it is answered outside the thread that says it.
 */
async function appsOfChats(userId, conversationIds, connection = mongoose.connection) {
  const asked = await tenantCollection(connection.collection('tenantoutsideasks'))
    .find(
      { userId: String(userId), conversationId: { $in: conversationIds } },
      { projection: { conversationId: 1, grantId: 1 } },
    )
    .toArray();
  if (asked.length === 0) {
    return new Map();
  }
  const accesses = await tenantCollection(connection.collection('tenantoutsideaccesses'))
    .find(
      { grantId: { $in: asked.map((row) => row.grantId) } },
      { projection: { grantId: 1, name: 1 } },
    )
    .toArray();
  const names = new Map(accesses.map((access) => [access.grantId, access.name]));
  return new Map(
    asked
      .filter((row) => names.has(row.grantId))
      .map((row) => [row.conversationId, names.get(row.grantId)]),
  );
}

module.exports = { appsOfChats, withoutAsked };
