/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md.
 *
 * Who may let an app in, the accesses given, and their end.
 *
 * One record per access (`TenantOutsideAccess`), beside the authorization server's own grant: who gave it, to which app, when, until
 * when and, once over, when and why. It is what the request screen reads to say an earlier access ended, and what every use of a
 * token is checked against, together with the person as they are at that moment. Giving and ending are both in the head's audit log.
 *
 * An access ends when the person closes it, when its day passes or it is older than the longest access of this moment (at its next use, or at the sweep once a
 * minute), when the person's access to the installation is ended or they may no longer let apps in (for good: a role given back
 * gives no access back), when their password is set again (the same cut-off that retires their sessions), when the app gives its
 * token back, when a refresh token is used twice and, at the head's start, when the feature was turned off. A ban stops its tokens
 * for as long as it lasts.
 */
const mongoose = require('mongoose');
const { tenantSchema } = require('../tenantScope');
const { logger, getTenantId, installationWork } = require('@librechat/data-schemas');
const { isEnabled } = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');
const { getUserById, recordAuditEntry } = require('~/models');
const getLogStores = require('~/cache/getLogStores');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isOutsider } = require('~/server/services/guestRole');
const tenantAccess = require('~/server/services/tenantAccess');
const { outsideConfig } = require('./config');
const { choiceModel, lowerChoices } = require('./apps');
const { callModel } = require('./calls');
const asks = require('./asks');
const { destroyGrant, forgetIssued, keyOf, tokenKeys } = require('./store');
const { tell } = require('./notices');
const programKeys = require('./programKeys');

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
const SWEEP_BATCH = 200;
const PERSON_FIELDS = 'email role name username accessEndedAt guestExpiresAt credentialsChangedAt';
/** The ends after which an app that comes back is told to the person, and how many times it comes back first. */
const WATCHED_ENDS = new Set(['closed', 'reuse', 'credentials']);
const TRIES_TOLD = 3;

function accessModel() {
  if (mongoose.models.TenantOutsideAccess) {
    return mongoose.models.TenantOutsideAccess;
  }
  const schema = tenantSchema(
    {
      grantId: { type: String, required: true, unique: true },
      userId: { type: String, required: true },
      clientId: { type: String, required: true },
      /** The name shown on the request: the product's for an app it knows, else the app's own claim. */
      name: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
      expiresAt: { type: Date, required: true },
      endedAt: { type: Date, default: null },
      /** False between the person's yes and the app's code: an access nobody got is not listed and not told. */
      issued: { type: Boolean, default: true },
      /** The Google files this access made: the only existing ones it may change at write (`connectors.js`). */
      made: { type: [String], default: undefined },
      /** `closed` (by the person), `expired`, `app`, `reuse`, `person_ended`, `not_allowed`, `credentials` or `feature_off`. */
      endedReason: { type: String, default: null },
      /** After an end of `WATCHED_ENDS`: what the app's tokens were stored as, and how often one was presented since. */
      deadKeys: { type: [String], default: undefined },
      tries: { type: Number, default: 0 },
      /** When each notice of `notices.js` that is not said again was last sent. */
      told: { trying: Date, unusual: Date },
    },
    { versionKey: false },
  );
  schema.index({ userId: 1, clientId: 1 });
  schema.index({ endedAt: 1, expiresAt: 1 });
  schema.index({ deadKeys: 1 }, { sparse: true });
  return mongoose.model('TenantOutsideAccess', schema);
}

/** Whether `user` (the account as it is now) may let apps in, and keep the ones it let in. A guest never. */
function mayConnect(user) {
  return (
    user != null &&
    !isOutsider(user) &&
    !isAccessEnded(user) &&
    tenantAccess.can(user, 'outside.connect')
  );
}

/** Whether the account is banned at this moment, by the records `checkBan` reads. */
async function isBanned(userId) {
  if (!isEnabled(process.env.BAN_VIOLATIONS)) {
    return false;
  }
  const ban = await getLogStores(ViolationTypes.BAN).get(String(userId));
  if (ban == null) {
    return false;
  }
  const until = Number(ban.expiresAt);
  return !ban.expiresAt || !Number.isFinite(until) || until > Date.now();
}

/** Whether `user`, signed in to the head, may let an app in now. */
async function mayLetIn(user) {
  return mayConnect(user) && !(await isBanned(user.id));
}

/**
 * Ends, for good, every access of somebody who may no longer let apps in. Nothing while who may do what cannot be read: that
 * refuses everyone, and ends nobody's.
 */
async function endIfNoLongerAllowed(userId, user) {
  if (mayConnect(user) || (tenantAccess.tenantActive() && !tenantAccess.tenantAccess())) {
    return;
  }
  const reason = user == null || isAccessEnded(user) ? 'person_ended' : 'not_allowed';
  await endForUser(userId, reason);
}

/** The account a token stands for, as it is now, or null when it may not be let in through an app. */
async function personFor(userId) {
  if (!outsideConfig() || !mongoose.isValidObjectId(userId)) {
    return null;
  }
  const user = await getUserById(userId, PERSON_FIELDS);
  if (!mayConnect(user)) {
    await endIfNoLongerAllowed(String(userId), user);
    return null;
  }
  return (await isBanned(userId)) ? null : { ...user, id: String(userId) };
}

function audit(action, record, actor, metadata) {
  return recordAuditEntry({
    tenantId: getTenantId(),
    action,
    actor,
    target: { type: 'outside_app', id: record.grantId, name: record.name },
    metadata: { clientId: record.clientId, person: record.userId, ...metadata },
  });
}

/** Writes the record of an access the person just accepted, for `days` days. */
/**
 * Makes the record of an access. With `pending` the person said yes and the app has no code yet: it is not listed, recorded or
 * told until `issued`.
 */
async function give({ user, grantId, clientId, name, days, pending = false }) {
  const expiresAt = new Date(Date.now() + days * DAY_MS);
  const record = await accessModel().create({
    grantId,
    userId: String(user.id),
    clientId,
    name,
    expiresAt,
    issued: !pending,
  });
  if (!pending) {
    await granted(record, user.email);
  }
  return record;
}

async function granted(record, email) {
  await audit(
    'outside_access.granted',
    record,
    { type: 'user', id: record.userId, name: email },
    {
      days: Math.round((record.expiresAt - record.createdAt) / DAY_MS),
      expiresAt: record.expiresAt.toISOString(),
    },
  );
  void tell('connected', record);
}

/** The app's code is made: a pending access is given, once. */
async function issued(grantId) {
  const record = await accessModel()
    .findOneAndUpdate({ grantId, issued: false }, { $set: { issued: true } }, { new: true })
    .lean();
  if (record) {
    await granted(record, (await getUserById(record.userId, 'email'))?.email);
  }
}

/**
 * Ends one access, whatever it is doing: nothing issued under its grant is found again. Ending it twice records it once, with the
 * first reason.
 */
async function end(grantId, reason) {
  const dead = WATCHED_ENDS.has(reason) ? { deadKeys: await tokenKeys(grantId) } : {};
  /* TENANT-ONLY: an access is ended by its person, an administrator or a job; the caller has said which one. */
  const record = await installationWork('grant-change', () =>
    accessModel()
      .findOneAndUpdate(
        { grantId, endedAt: null },
        { $set: { endedAt: new Date(), endedReason: reason, ...dead } },
        { new: true },
      )
      .lean(),
  );
  await destroyGrant(grantId);
  /* One never announced, its app's code never made, ends without a word as it began. */
  if (record && record.issued !== false) {
    await audit('outside_access.ended', record, { type: 'system', name: 'vera' }, { reason });
  }
}

/** Sends the notice of `kind` for an access, unless it was sent since `since`: one caller of any number sends it. */
async function notify(grantId, kind, since) {
  const field = `told.${kind}`;
  const record = await accessModel()
    .findOneAndUpdate(
      { grantId, $or: [{ [field]: null }, { [field]: { $lt: since } }] },
      { $set: { [field]: new Date() } },
      { new: true },
    )
    .lean();
  if (record) {
    await tell(kind, record);
  }
}

/** Whether the notice of `kind` was sent for this access since `since`. */
async function toldSince(grantId, kind, since) {
  return (await accessModel().exists({ grantId, [`told.${kind}`]: { $gte: since } })) != null;
}

/** A token that holds nothing was presented: when it was a closed access's, the person is told once that the app still tries. */
async function retried(value) {
  if (typeof value !== 'string' || value === '' || value.length > 512) {
    return;
  }
  try {
    const record = await accessModel()
      .findOneAndUpdate(
        { deadKeys: { $in: [keyOf('AccessToken', value), keyOf('RefreshToken', value)] } },
        { $inc: { tries: 1 } },
        { new: true },
      )
      .lean();
    if (record && record.tries >= TRIES_TOLD) {
      await notify(record.grantId, 'trying', new Date(0));
    }
  } catch (error) {
    logger.warn(`[outside] a closed access's return could not be noted: ${error?.name}`);
  }
}

const madeBy = async (grantId) =>
  (await accessModel().findOne({ grantId }, 'made').lean())?.made ?? [];

/** Keeps the files an access made; the newest five hundred. */
async function addMade(grantId, ids) {
  if (ids.length > 0) {
    await accessModel().updateOne({ grantId }, { $push: { made: { $each: ids, $slice: -500 } } });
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
 * A person's accesses that are open or ended since `since`, newest first, each with when a tool of it was last called (null when
 * none was, or the calls are older than they are kept). One past its day and not swept yet is answered as ended then.
 */
async function recordsOf(userId, since) {
  const records = await accessModel()
    .find({
      userId: String(userId),
      issued: { $ne: false },
      $or: [{ endedAt: null }, { endedAt: { $gte: since } }],
    })
    .sort({ createdAt: -1 })
    .lean();
  const calls = await callModel().aggregate([
    { $match: { userId: String(userId), grantId: { $in: records.map(({ grantId }) => grantId) } } },
    { $group: { _id: '$grantId', at: { $max: '$at' } } },
  ]);
  const lastUsed = new Map(calls.map(({ _id, at }) => [_id, at]));
  return records.map((record) => {
    const past = record.endedAt == null && record.expiresAt.getTime() <= Date.now();
    return {
      ...record,
      endedAt: past ? record.expiresAt : record.endedAt,
      endedReason: past ? 'expired' : record.endedReason,
      lastUsedAt: lastUsed.get(record.grantId) ?? null,
    };
  });
}

/** An access made before this moment is past the longest access there is now, whatever day it was given until. */
const oldestAllowed = (config) => new Date(Date.now() - config.maxDays * DAY_MS);

/**
 * The record behind a token, when it still holds for `person` (from `personFor`): theirs, the same app's, not ended, not past its
 * day or the longest access, and not older than the last time their password was set.
 */
async function activeAccess(grantId, person, clientId) {
  const record = await accessModel().findOne({ grantId }).lean();
  if (
    !record ||
    record.endedAt != null ||
    record.userId !== person.id ||
    record.clientId !== clientId
  ) {
    return null;
  }
  if (
    record.expiresAt.getTime() <= Date.now() ||
    record.createdAt <= oldestAllowed(outsideConfig())
  ) {
    await end(grantId, 'expired');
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
    .find({ userId: String(userId), clientId, issued: { $ne: false } }, 'endedAt expiresAt')
    .lean();
  const ends = records.map((record) => (record.endedAt ?? record.expiresAt).getTime());
  if (ends.length === 0 || ends.some((at) => at > Date.now())) {
    return null;
  }
  return new Date(Math.max(...ends));
}

/**
 * Records the end of every access past its day, past the longest access, or whose person may no longer let apps in, and lowers the
 * switches that are past the administrator's limit.
 */
async function sweep() {
  const config = outsideConfig();
  if (!config) {
    return;
  }
  /* First: nothing below may keep a switch past a lowered limit waiting. */
  await lowerChoices(config);
  /* A yes whose code was never made: the request is over after ten minutes, and nothing of it stays. */
  const abandoned = await accessModel()
    .find({ issued: false, createdAt: { $lt: new Date(Date.now() - 15 * 60 * 1000) } }, 'grantId')
    .limit(SWEEP_BATCH)
    .lean();
  for (const { grantId } of abandoned) {
    await destroyGrant(grantId);
    await accessModel().deleteOne({ grantId });
  }
  const due = await accessModel()
    .find(
      {
        endedAt: null,
        $or: [{ expiresAt: { $lte: new Date() } }, { createdAt: { $lte: oldestAllowed(config) } }],
      },
      'grantId',
    )
    .limit(SWEEP_BATCH)
    .lean();
  for (const { grantId } of due) {
    await end(grantId, 'expired');
  }
  for (const userId of await accessModel().distinct('userId', { endedAt: null })) {
    await endIfNoLongerAllowed(userId, await getUserById(userId, PERSON_FIELDS));
  }
  await programKeys.sweep();
}

/** The feature is off: nothing issued stays, and every open access ends. What was issued goes first, whatever fails after. */
async function endAll() {
  await forgetIssued({});
  const open = await installationWork('maintenance', () =>
    accessModel().find({ endedAt: null }, 'grantId').lean(),
  );
  for (const { grantId } of open) {
    await end(grantId, 'feature_off');
  }
}

/** Removes everything kept about one person: their accesses, their own switches, all that was issued to them and their calls. */
function eraseUser(userId) {
  const id = String(userId);
  return installationWork('erasure', async () => {
    await forgetIssued({ accountId: id });
    await accessModel().deleteMany({ userId: id });
    await choiceModel().deleteMany({ userId: id });
    await callModel().deleteMany({ userId: id });
    await asks.eraseUser(id);
    await programKeys.erase(id);
  });
}

let timer = null;
/**
 * At the head's start: with the feature on, arms the sweep; with it off, ends what is open. A setting that is there and cannot be
 * read does neither. Never stops the head. Answers when the first pass is over.
 */
function startOutsideSweep() {
  const failed = (error) => logger.error(`[outside] the sweep failed: ${error?.message}`);
  if (!process.env.TENANT_OUTSIDE) {
    /* Kept up while it is off: a head still running with it on may have let an app in since. */
    if (!timer) {
      timer = setInterval(() => endAll().catch(failed), SWEEP_EVERY_MS);
      timer.unref();
    }
    return endAll().catch(failed);
  }
  if (timer || !outsideConfig()) {
    return Promise.resolve();
  }
  const run = () => installationWork('timed-job', sweep).catch(failed);
  timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return run();
}

/** The name an access was let in under: the app's own claim. */
async function nameOf(grantId) {
  const record = await accessModel().findOne({ grantId }, 'name').lean();
  return record?.name ?? 'an app';
}

/**
 * What is asked by the id of a grant, before there is a person or beside them: the sign-in of an app presents it, or a token
 * of it, and that is the check.
 */
const byGrant =
  (work) =>
  (...args) =>
    installationWork('grant-check', () => work(...args));

module.exports = {
  issued: byGrant(issued),
  addMade: byGrant(addMade),
  madeBy: byGrant(madeBy),
  nameOf: byGrant(nameOf),
  mayConnect,
  mayLetIn,
  personFor,
  give,
  end,
  endForUser,
  notify: byGrant(notify),
  toldSince: byGrant(toldSince),
  retried: byGrant(retried),
  activeAccess: byGrant(activeAccess),
  lastEnded,
  recordsOf,
  sweep: () => installationWork('timed-job', sweep),
  eraseUser,
  startOutsideSweep,
};
