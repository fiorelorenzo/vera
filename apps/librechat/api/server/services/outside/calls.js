/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, rule R1.
 *
 * One row for every call of a tool by an app: who, which app and access, which tool of which function, how it ended and when.
 * Never an argument or an answer. Kept for ninety days, as a paired machine's calls are.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');

const KEPT_SECONDS = 90 * 24 * 60 * 60;

function callModel() {
  if (mongoose.models.TenantOutsideCall) {
    return mongoose.models.TenantOutsideCall;
  }
  const schema = new mongoose.Schema(
    {
      userId: { type: String, required: true },
      grantId: { type: String, required: true },
      clientId: { type: String, required: true },
      /** `unknown` for a name that is no tool: what an app sends is not kept. */
      tool: { type: String, required: true },
      function: { type: String, default: null },
      /** `ok`, `error`, or `refused` for a tool that is not there for this person now. */
      outcome: { type: String, required: true },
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

module.exports = { callModel, recordCall };
