/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * The one small document a person's quick prompts live in: collection `quickprompts`, one row per person, written by the
 * job and by the person's own "Clear suggestions", read by the new chat screen. Native collections, not a mongoose model of the
 * fork's data-schemas: nothing here is upstream's, so nothing rebuilds a shared package.
 *
 *   user          the person's id, a string (unique)
 *   prompts[]     { text, source, kind, ref }: `source` is `recent | waiting | again`, `ref` what the prompt is about (a run's
 *                 identifier, a schedule's id), checked again when the screen reads
 *   computedAt    when the prompts were written
 *   attemptedAt   when the job last tried (success or not): the hourly bound reads it
 *   coveredUntil  the last conversation activity the last attempt had seen: the job runs again only after newer activity
 *   inputsHash    the digest's hash: an unchanged digest stops the job before the model
 *   model         the reference of the model that wrote them
 *   cleared       the person cleared their suggestions: the set is gone and the job no longer runs for them
 */
const mongoose = require('mongoose');
const { buildIndexWithRetry, tenantCollection } = require('@librechat/data-schemas');

const COLLECTION = 'quickprompts';
let indexed = null;

/** The collection, in the tenant of the context, with its unique index on `user` created once per process. */
async function quickPromptsCollection() {
  const collection = mongoose.connection.collection(COLLECTION);
  indexed ??= buildIndexWithRetry(
    () => collection.createIndex({ user: 1 }, { unique: true }),
    `${COLLECTION}.user_1`,
  ).catch((error) => {
    indexed = null;
    throw error;
  });
  await indexed;
  return tenantCollection(collection);
}

/** The person's document, or null. */
async function getSet(userId) {
  const collection = await quickPromptsCollection();
  return collection.findOne({ user: String(userId) });
}

/** Deletes the person's set and stops the job for them. One write; a repeat is the same document. */
async function clearSet(userId, now = new Date()) {
  const collection = await quickPromptsCollection();
  await collection.updateOne(
    { user: String(userId) },
    {
      $set: { prompts: [], cleared: true, clearedAt: now },
      $unset: { inputsHash: '', computedAt: '', model: '' },
    },
    { upsert: true },
  );
}

/** Removes the person's document altogether: the person is deleted, and nothing of theirs stays. */
async function deleteSet(userId) {
  const collection = await quickPromptsCollection();
  await collection.deleteOne({ user: String(userId) });
}

module.exports = { COLLECTION, quickPromptsCollection, getSet, clearSet, deleteSet };
