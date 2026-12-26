/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Ending a person's access").
 *
 * An address whose access was ended before it had an account: a person listed in a role who never signed in, whom company sign-in would otherwise
 * create the moment they do. The mark an account carries (`accessEndedAt`) cannot exist yet, so it is kept here, by address, and the company
 * sign-in asks it for an address with no account. Adding the person again (an invite) lifts it.
 */
const { tenantSchema } = require('./tenantScope');
const mongoose = require('mongoose');

const normalize = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

function endedModel() {
  if (mongoose.models.TenantAccessEnded) {
    return mongoose.models.TenantAccessEnded;
  }
  const schema = tenantSchema({
    email: { type: String, required: true, lowercase: true, trim: true },
    endedAt: { type: Date, default: Date.now },
    endedBy: { type: String },
  });
  /* An address is ended in a tenant, and may be another tenant's member. */
  schema.index({ email: 1, tenantId: 1 }, { unique: true });
  return mongoose.model('TenantAccessEnded', schema);
}

/** Keeps the first time and the first administrator when it is asked twice. */
async function markAddress(email, endedBy) {
  await endedModel().updateOne(
    { email: normalize(email) },
    {
      $setOnInsert: {
        email: normalize(email),
        endedAt: new Date(),
        endedBy: String(endedBy ?? ''),
      },
    },
    { upsert: true },
  );
}

async function isEndedAddress(email) {
  const address = normalize(email);
  return address !== '' && (await endedModel().exists({ email: address })) != null;
}

async function liftAddress(email) {
  await endedModel().deleteOne({ email: normalize(email) });
}

module.exports = { markAddress, isEndedAddress, liftAddress };
