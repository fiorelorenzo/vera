/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md.
 *
 * Who may let an app in, the accesses given, and their end.
 *
 * One record per access (`TenantOutsideAccess`), beside the authorization server's own grant: who gave it, to which app, when, until
 * when and, once over, when and why. It is what the request screen reads to say an earlier access ended, and what every use of a
 * token is checked against, together with the person as they are at that moment. Giving and ending are both in the head's audit log.
 *
 * An access ends when its day passes (a sweep once a minute; a use is refused from the first moment after), when the person's access
 * to the installation is ended, when their password is set again (the same cut-off that retires their sessions), when the app gives
 * its token back, and when a refresh token is used twice.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { getUserById, recordAuditEntry } = require('~/models');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isGuest } = require('~/server/services/guestRole');
const tenantAccess = require('~/server/services/tenantAccess');
const { outsideConfig } = require('./config');
const { destroyGrant } = require('./store');

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
const SWEEP_BATCH = 200;
const PERSON_FIELDS = 'email role name username accessEndedAt guestExpiresAt credentialsChangedAt';

function accessModel() {
  if (mongoose.models.TenantOutsideAccess) {
    return mongoose.models.TenantOutsideAccess;
  }
  const schema = new mongoose.Schema(
    {
      grantId: { type: String, required: true, unique: true },
      userId: { type: String, required: true },
      clientId: { type: String, required: true },
      /** The name shown on the request: the product's for an app it knows, else the app's own claim. */
      name: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
      expiresAt: { type: Date, required: true },
      endedAt: { type: Date, default: null },
      /** `expired`, `app`, `reuse`, `person_ended` or `credentials`. */
      endedReason: { type: String, default: null },
    },
    { versionKey: false },
  );
  schema.index({ userId: 1, clientId: 1 });
  schema.index({ endedAt: 1, expiresAt: 1 });
  return mongoose.model('TenantOutsideAccess', schema);
}

/** Whether `user` (the account as it is now) may let apps in, and keep the ones it let in. A guest never. */
function mayConnect(user) {
  return (
    user != null &&
    !isGuest(user) &&
    !isAccessEnded(user) &&
    tenantAccess.can(user, 'outside.connect')
  );
}

/** The account a token stands for, as it is now, or null when it may no longer be let in through an app. */
async function personFor(userId) {
  if (!outsideConfig() || !mongoose.isValidObjectId(userId)) {
    return null;
  }
  const user = await getUserById(userId, PERSON_FIELDS);
  return mayConnect(user) ? { ...user, id: String(userId) } : null;
}

function audit(action, record, actor, metadata) {
  return recordAuditEntry({
    action,
    actor,
    target: { type: 'outside_app', id: record.grantId, name: record.name },
    metadata: { clientId: record.clientId, person: record.userId, ...metadata },
  });
}

/** Writes the record of an access the person just accepted, for `days` days. */
async function give({ user, grantId, clientId, name, days }) {
  const expiresAt = new Date(Date.now() + days * DAY_MS);
  const record = await accessModel().create({
    grantId,
    userId: String(user.id),
    clientId,
    name,
    expiresAt,
  });
  await audit(
    'outside_access.granted',
    record,
    { type: 'user', id: String(user.id), name: user.email },
    { days, expiresAt: expiresAt.toISOString() },
  );
  return record;
}

/**
 * Ends one access, whatever it is doing: nothing issued under its grant is found again. Ending it twice records it once, with the
 * first reason.
 */
async function end(grantId, reason) {
  const record = await accessModel()
    .findOneAndUpdate(
      { grantId, endedAt: null },
      { $set: { endedAt: new Date(), endedReason: reason } },
      { new: true },
    )
    .lean();
  await destroyGrant(grantId);
  if (record) {
    await audit('outside_access.ended', record, { type: 'system', name: 'vera' }, { reason });
  }
}

/** Ends every access of one person: their access to the installation was ended. */
async function endForUser(userId, reason) {
  const records = await accessModel()
    .find({ userId: String(userId), endedAt: null }, 'grantId')
    .lean();
  for (const { grantId } of records) {
    await end(grantId, reason);
  }
  return records.length;
}

/**
 * The record behind a token, when it still holds for `person` (from `personFor`): theirs, the same app's, not ended, not past its
 * day, and not older than the last time their password was set.
 */
async function activeAccess(grantId, person, clientId) {
  const record = await accessModel().findOne({ grantId }).lean();
  if (
    !record ||
    record.endedAt != null ||
    record.userId !== person.id ||
    record.clientId !== clientId ||
    record.expiresAt.getTime() <= Date.now()
  ) {
    return null;
  }
  const cutoff = person.credentialsChangedAt;
  if (cutoff != null && new Date(cutoff).getTime() > record.createdAt.getTime()) {
    await end(grantId, 'credentials');
    return null;
  }
  return record;
}

/** When this person's last access for this app ended, if they gave one before and none holds now; else null. */
async function lastEnded(userId, clientId) {
  const records = await accessModel()
    .find({ userId: String(userId), clientId }, 'endedAt expiresAt')
    .lean();
  const ends = records.map((record) => (record.endedAt ?? record.expiresAt).getTime());
  if (ends.length === 0 || ends.some((at) => at > Date.now())) {
    return null;
  }
  return new Date(Math.max(...ends));
}

/** Records the end of every access whose day has passed. */
async function sweep() {
  const due = await accessModel()
    .find({ endedAt: null, expiresAt: { $lte: new Date() } }, 'grantId')
    .limit(SWEEP_BATCH)
    .lean();
  for (const { grantId } of due) {
    await end(grantId, 'expired');
  }
}

let timer = null;
/** Arms the sweep while apps may be let in; never stops the head. */
function startOutsideSweep() {
  if (timer || !outsideConfig()) {
    return;
  }
  const run = () =>
    sweep().catch((error) => logger.error(`[outside] the sweep failed: ${error.message}`));
  run();
  timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
}

module.exports = {
  mayConnect,
  personFor,
  give,
  end,
  endForUser,
  activeAccess,
  lastEnded,
  sweep,
  startOutsideSweep,
};
