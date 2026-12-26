/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * A note is a message the system posted into a conversation as the assistant (`POST /api/tenant/inbox` and the artifact
 * answers, both through `routes/tenant.js`): a closed handoff, a schedule's notice, a watch alert. It is not a reply about the
 * work, so whatever reads where a conversation stands leaves it out.
 */

/** What `routes/tenant.js` stores on a note's `metadata`. */
const NOTE_METADATA = Object.freeze({ note: true });

/**
 * A query filter for messages that are no note. Notes stored before the mark existed are told by their shape: the route wrote
 * them with an empty `text`, content parts, and none of the `tokenCount` and `metadata` an agent's own reply is saved with.
 */
const NOT_A_NOTE = Object.freeze({
  'metadata.note': { $ne: true },
  $nor: [{ text: '', tokenCount: { $exists: false }, metadata: { $exists: false } }],
});

module.exports = { NOTE_METADATA, NOT_A_NOTE };
