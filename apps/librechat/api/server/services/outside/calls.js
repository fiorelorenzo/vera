/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, rule R1.
 *
 * One row for every call of a tool by an app: who, which app and access, which tool of which function, how it ended and when.
 * Never an argument or an answer, except the ids and names that say what a write
 * changed; of the answer, only how long it was, which the limits add up. Kept for ninety days, as a paired
 * machine's calls are.
 */
const mongoose = require('mongoose');
const { tenantSchema } = require('../tenantScope');
const { logger } = require('@librechat/data-schemas');

const KEPT_SECONDS = 90 * 24 * 60 * 60;

function callModel() {
  if (mongoose.models.TenantOutsideCall) {
    return mongoose.models.TenantOutsideCall;
  }
  const schema = tenantSchema(
    {
      userId: { type: String, required: true },
      grantId: { type: String, required: true },
      clientId: { type: String, required: true },
      /** `unknown` for a name that is no tool: what an app sends is not kept. */
      tool: { type: String, required: true },
      function: { type: String, default: null },
      /**
       * `ok`, `error`, `refused` for a tool that is not there for this person now, `limited` for a call past a limit, or `unknown`
       * for a write that may or may not have been done: what a write's row says until the call ends.
       */
      outcome: { type: String, required: true },
      /** `write` or `send` for a call that changes something; null for a read. */
      level: { type: String, default: null },
      /** What a write changed, as ids and names: never what was written. */
      target: { type: String, default: null },
      /** Characters answered. */
      size: { type: Number, default: 0 },
      at: { type: Date, default: Date.now },
    },
    { versionKey: false },
  );
  schema.index({ userId: 1, at: -1 });
  schema.index({ at: 1 }, { expireAfterSeconds: KEPT_SECONDS });
  return mongoose.model('TenantOutsideCall', schema);
}

/** Writes the row; a record that cannot be written is said in the log and does not fail the call. */
async function recordCall(row) {
  try {
    await callModel().create(row);
  } catch (error) {
    logger.error(`[outside] a call could not be recorded: ${error?.name}`);
  }
}

/**
 * Writes the row of a call before it runs, as `unknown`, and answers how to close it and how to say that it changes something.
 * Where the row cannot be written nothing is read and nothing is changed: the failure is the caller's.
 */
async function openCall(row) {
  const { _id } = await callModel().create({ ...row, outcome: 'unknown' });
  return {
    id: _id,
    changing: async (change) => {
      await callModel().updateOne({ _id, userId: row.userId }, change);
    },
    close: async (end) => {
      try {
        await callModel().updateOne({ _id, userId: row.userId }, end);
      } catch (error) {
        logger.error(`[outside] a call could not be recorded: ${error?.name}`);
      }
    },
  };
}

module.exports = { callModel, openCall, recordCall };
