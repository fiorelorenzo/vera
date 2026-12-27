/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Guests").
 *
 * A guest is a person from outside the installation who reads what was shared with them, read only, for a limited time. A person whose role holds
 * `sharing.guests` (administrators until a role is given it) invites one from a share dialog; the guest is:
 *
 *   - an account of the head with the built-in `GUEST` role (`guestRole.js`), whose every permission is off, and one allowlist of routes (`middleware/guestSession.js`);
 *     a local account with a password, so it signs in under every sign-in kind (company sign-in hides the email form and leaves the password door open for accounts that
 *     have a password, `ALLOW_EMAIL_LOGIN_OVERRIDE`; a guest has no provider account), and no passkey or machine until it makes one;
 *   - a record (`TenantGuest`): the email, who invited it, the day it ends and what it was shared (`scope`: chats, artifacts);
 *   - a single-use link, which sets the account's password and signs it in (`tenantInvites.js`, the invite page).
 *
 * What a guest reads is only what a share names it for: a chat's shared-link access list, an artifact's `share.users`. The share routes check, through
 * `claimForShare`, that every guest a person names is one of their own, still active; nobody shares with another person's guest, and "everyone" never reaches one.
 *
 * It ends three ways, all the same end (`endGuest`): its days run out (a sweep once a minute, and a request or a sign-in is refused from the first moment
 * of the second after, with no sweep needed: `accessEnded.js` reads `guestExpiresAt`), its inviter ends it, or an administrator who manages people does. Ending marks the account
 * (`accessEndedAt`, the same mark as ending a person's access), then retires what it made: passkeys, refresh sessions and the bearer cutoff, the grants on every
 * share, its open connections and running generations, and its pending link. Every step after the mark is idempotent and the sweep repeats the ones that failed.
 *
 * The functions take their collaborators as `deps`, so a spec runs them on an in-memory database; `defaultGuests()` binds the head's own models.
 */
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { tenantSchema } = require('./tenantScope');
const { logger, runAsPerson, installationWork } = require('@librechat/data-schemas');
const { GUEST_ROLE } = require('./guestRole');
const { BARE_ADDRESS } = require('./tenantMail');
const { tenantActive, can, isListedAddress } = require('./tenantAccess');

/** What a guest can be shared: a chat or an artifact. */
const SCOPES = Object.freeze(['chats', 'artifacts']);
const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
const SWEEP_BATCH = 200;
/** How long an ended or run-out guest stays on the administrator's list, and how many rows it holds. */
const RECENT_DAYS = 30;
const LIST_LIMIT = 500;

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const idOf = (user) => String(user?.id ?? user?._id ?? '');
const failure = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });

/** The installation's limits, from the environment the head renders (`sharing.guestDays`, `guestMaxDays`, `guestsPerPerson`; 30, 90 and 10). */
function limitsFromEnv(env = process.env) {
  const whole = (value, fallback, max) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= max ? number : fallback;
  };
  const maxDays = whole(env.TENANT_GUEST_MAX_DAYS, 90, 365);
  return {
    days: Math.min(whole(env.TENANT_GUEST_DAYS, 30, 365), maxDays),
    maxDays,
    perPerson: whole(env.TENANT_GUESTS_PER_PERSON, 10, 100),
  };
}

function guestModel() {
  if (mongoose.models.TenantGuest) {
    return mongoose.models.TenantGuest;
  }
  const schema = tenantSchema({
    userId: { type: String, required: true, unique: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    inviterId: { type: String, required: true, index: true },
    inviterEmail: { type: String, default: '' },
    scope: { type: [String], default: [] },
    days: { type: Number, required: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    /** Set when the guest was ended before its day, by whom. */
    endedAt: { type: Date, default: null },
    endedBy: { type: String, default: null },
    /** Whether what ending leaves to do (sessions, grants, connections) is done: the sweep repeats it until it is. */
    swept: { type: Boolean, default: false },
  });
  /* One guest of an address in each tenant. */
  schema.index({ email: 1, tenantId: 1 }, { unique: true });
  return mongoose.model('TenantGuest', schema);
}

/**
 * @param {{
 *   Guest: import('mongoose').Model<any>, User: import('mongoose').Model<any>,
 *   createUser: (data: object) => Promise<{ _id: unknown }>,
 *   updateUser: (userId: unknown, update: object) => Promise<unknown>,
 *   mintLink: (args: { userId: unknown, email: string, guestExpiresAt: Date, by: string }) => Promise<{ token: string, expiresAt: Date }>,
 *   forgetLinks: (email: string) => Promise<void>,
 *   retire: (userId: string, stampedAt: Date) => Promise<void>,
 *   removeGrants: (userId: string) => Promise<unknown>,
 *   deleteAccount: (userId: string) => Promise<unknown>,
 *   allowedDomains?: () => Promise<string[]>,
 *   closeConnections?: (userId: string) => Promise<unknown>,
 *   abortGenerations?: (userId: string, tenantId?: string) => Promise<unknown>,
 *   limits?: () => { days: number, maxDays: number, perPerson: number },
 *   now?: () => number,
 * }} deps
 */
function createGuests(deps) {
  const {
    Guest,
    User,
    createUser,
    updateUser,
    mintLink,
    forgetLinks,
    retire,
    removeGrants,
    deleteAccount,
  } = deps;
  const allowedDomains = deps.allowedDomains ?? (async () => []);
  const closeConnections = deps.closeConnections ?? (async () => undefined);
  const abortGenerations = deps.abortGenerations ?? (async () => undefined);
  const limits = deps.limits ?? limitsFromEnv;
  const now = deps.now ?? Date.now;

  const activeQuery = (extra = {}) => ({
    endedAt: null,
    expiresAt: { $gt: new Date(now()) },
    ...extra,
  });

  /**
   * A guest's row and account are the guest's own, read and kept by whoever answers for them: the installation's work, named
   * query by query so that nothing else done on the way is excused.
   */
  const register = (work) => installationWork('guest-list', work);

  /** A username that is free: `guest-` and a random suffix (a guest's address is not a name worth keeping). */
  async function freeUsername() {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const candidate = `guest-${crypto.randomBytes(3).toString('hex')}`;
      if (!(await register(() => User.exists({ username: candidate })))) {
        return candidate;
      }
    }
    return `guest-${crypto.randomBytes(8).toString('hex')}`;
  }

  /**
   * Invites `email` as a guest of `actor`. The address must belong to no account the installation knows (a person of the roster, an account of
   * anyone, or another person's active guest): the answer for all of them is the same `has_account`, so an invite tells nobody who has an account. The guest lasts
   * `days` (the installation's default, at most its longest), counted from now; asking again for one's own active guest adds to what it was shared and makes no
   * new link.
   * @returns {Promise<{ ok: true, existing: boolean, token: string | null, linkExpiresAt: Date | null, guest: object } | { ok: false, status: number, code: string }>}
   */
  async function invite({ actor, email: rawEmail, days, scope }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    if (!can(actor, 'sharing.guests')) {
      return failure(403, 'forbidden');
    }
    const email = normalizeEmail(rawEmail);
    if (!BARE_ADDRESS.test(email)) {
      return failure(400, 'bad_email');
    }
    const { days: defaultDays, maxDays, perPerson } = limits();
    const lifetime = days === undefined || days === null ? defaultDays : days;
    if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > maxDays) {
      return failure(400, 'bad_days', { maxDays });
    }
    const asked = Array.isArray(scope) ? scope : SCOPES;
    const kinds = [...new Set(asked.filter((kind) => SCOPES.includes(kind)))];
    if (kinds.length === 0) {
      return failure(400, 'bad_scope');
    }
    if (isListedAddress(email)) {
      return failure(409, 'has_account');
    }
    if (await require('./tenantErasure').isErasingAddress(email)) {
      return failure(409, 'erasing');
    }
    /* An address of the company's own domain joins by company sign-in; a local account for it would shut that door, and it is not someone from outside. */
    const domain = email.split('@')[1];
    if ((await allowedDomains()).some((allowed) => String(allowed).toLowerCase() === domain)) {
      return failure(409, 'company_address');
    }
    const inviterId = idOf(actor);
    const account = await register(() => User.findOne({ email }, '_id role').lean());
    const record = await register(() => Guest.findOne({ email }).lean());
    const mine = record != null && record.inviterId === inviterId;
    const live = record != null && record.endedAt == null && record.expiresAt.getTime() > now();
    if (account && (account.role !== GUEST_ROLE || record == null)) {
      return failure(409, 'has_account');
    }
    if (account && live && !mine) {
      return failure(409, 'has_account');
    }
    if (account && live && mine) {
      const widened = [...new Set([...record.scope, ...kinds])];
      await register(() => Guest.updateOne({ _id: record._id }, { $set: { scope: widened } }));
      return {
        ok: true,
        existing: true,
        token: null,
        linkExpiresAt: null,
        guest: viewOf({ ...record, scope: widened }),
      };
    }
    const active = await register(() => Guest.countDocuments(activeQuery({ inviterId })));
    if (active >= perPerson) {
      return failure(409, 'limit', { limit: perPerson });
    }

    if (account) {
      /* An earlier guest of this address, ended or run out: what it left is finished first (its sessions, passkeys, grants, connections), and its account goes, so the
         new guest is a new account with a new id and takes nothing of the old one with it (not a grant, not an artifact an earlier inviter shared). */
      const failures = await endGuest(record, 'reinvite');
      if (failures === null || failures.length > 0) {
        return failure(503, 'ending');
      }
    }
    const expiresAt = new Date(now() + lifetime * DAY_MS);
    const username = await freeUsername();
    const created = await register(() =>
      createUser({
        provider: 'local',
        email,
        username,
        name: email.split('@')[0] || email,
        avatar: null,
        role: GUEST_ROLE,
        emailVerified: true,
        guestExpiresAt: expiresAt,
      }),
    );
    const userId = String(created._id);
    const fresh = {
      userId,
      email,
      inviterId,
      inviterEmail: normalizeEmail(actor?.email),
      scope: kinds,
      days: lifetime,
      createdAt: new Date(now()),
      expiresAt,
      endedAt: null,
      endedBy: null,
      swept: false,
    };
    await register(() =>
      Guest.findOneAndUpdate({ email }, { $set: fresh }, { upsert: true, new: true }),
    );
    const link = await mintLink({ userId, email, guestExpiresAt: expiresAt, by: inviterId });
    logger.info(
      `[tenant/guests] ${email} invited as a guest by ${inviterId} for ${lifetime} day(s)`,
    );
    return {
      ok: true,
      existing: false,
      token: link.token,
      linkExpiresAt: link.expiresAt,
      guest: viewOf(fresh),
    };
  }

  /** A guest as a dialog shows it: never the inviter's id. */
  const viewOf = (record) => ({
    id: String(record.userId),
    email: record.email,
    name: record.email.split('@')[0] || record.email,
    scope: [...record.scope],
    expiresAt: record.expiresAt,
  });

  /** `actor`'s own active guests, soonest to end first, and the limits the dialog states. */
  async function list(actor) {
    const { days, maxDays, perPerson } = limits();
    const records = await register(() =>
      Guest.find(activeQuery({ inviterId: idOf(actor) }))
        .sort({ expiresAt: 1 })
        .lean(),
    );
    return { ok: true, guests: records.map(viewOf), limits: { days, maxDays, perPerson } };
  }

  /**
   * Whether every id in `ids` is one of `inviter`'s own guests, still active, and notes `kind` as something they were shared (so `scope` says what a
   * guest was given). The one check a share route makes before it writes a grant to a guest.
   * @returns {Promise<boolean>}
   */
  async function claimForShare({ inviter, ids, kind }) {
    const wanted = [...new Set(ids.map(String))];
    if (wanted.length === 0) {
      return true;
    }
    if (!can(inviter, 'sharing.guests')) {
      return false;
    }
    const records = await register(() =>
      Guest.find(
        activeQuery({ userId: { $in: wanted }, inviterId: idOf(inviter) }),
        '_id userId',
      ).lean(),
    );
    if (records.length !== wanted.length) {
      return false;
    }
    if (SCOPES.includes(kind)) {
      await register(() =>
        Guest.updateMany(
          { _id: { $in: records.map((r) => r._id) } },
          { $addToSet: { scope: kind } },
        ),
      );
    }
    return true;
  }

  /**
   * Ends a guest now (`by` names who: an inviter's or an administrator's id, or `expiry`), then everything it made. The mark comes first, so from here the guest is
   * locked out whatever else fails; the steps after it are repeated by the sweep while `swept` is false.
   * `onEnded` is called when this is the call that marked it ended, and once only.
   * @returns {Promise<string[] | null>} the steps that failed, or null when the account is gone or is no longer a guest (nothing was touched)
   */
  async function endGuest(record, by, onEnded) {
    const stampedAt = new Date(now());
    const userId = String(record.userId);
    /* The record outlives the account it was made for. When that account is gone, or is no longer a guest (a member since: a former guest taken on by an
       invite), there is nothing to end, and nothing of a member's may be touched: the record is only closed. */
    const account = await register(() => User.findById(userId, 'role tenantId').lean());
    if (account == null || account.role !== GUEST_ROLE) {
      await register(() =>
        Guest.updateOne(
          { _id: record._id },
          {
            $set: {
              swept: true,
              endedAt: record.endedAt ?? stampedAt,
              endedBy: record.endedBy ?? by,
            },
          },
        ),
      );
      return null;
    }
    await register(() =>
      updateUser(userId, {
        accessEndedAt: stampedAt,
        accessEndedBy: by,
        credentialsChangedAt: stampedAt,
      }),
    );
    if (record.endedAt == null) {
      const marked = await register(() =>
        Guest.updateOne(
          { _id: record._id, endedAt: null },
          { $set: { endedAt: stampedAt, endedBy: by } },
        ),
      );
      if (marked.modifiedCount === 1) {
        onEnded?.();
      }
    }
    const failures = [];
    const step = async (name, run) => {
      try {
        /* What the guest made is taken away as the guest's own: anything else it reaches is judged. */
        await runAsPerson(userId, run);
      } catch (error) {
        failures.push(name);
        logger.error(`[tenant/guests] ${name} failed for a guest: ${error?.message ?? error}`);
      }
    };
    await step('retire', () => retire(userId, stampedAt));
    await step('grants', () => removeGrants(userId));
    await step('connections', () => closeConnections(userId));
    await step('generations', () => abortGenerations(userId, account.tenantId));
    await step('links', () => forgetLinks(record.email));
    if (failures.length === 0) {
      /* Last, once nothing of it is left to retire: the account goes, so the address is free for company sign-in or a new guest. */
      await step('account', () => deleteAccount(userId));
    }
    if (failures.length === 0) {
      await register(() => Guest.updateOne({ _id: record._id }, { $set: { swept: true } }));
    }
    return failures;
  }

  /**
   * Ends a guest of `actor`'s (an administrator who manages people may end anyone's). A guest that is not theirs is "not found".
   * @returns {Promise<{ ok: true, failures: string[] } | { ok: false, status: number, code: string }>}
   */
  async function end({ actor, userId }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    const record = await register(() => Guest.findOne({ userId: String(userId) }).lean());
    const allowed =
      record != null && (record.inviterId === idOf(actor) || can(actor, 'users.manage'));
    if (!allowed) {
      return failure(404, 'not_found');
    }
    let first = false;
    const failures = await endGuest(record, idOf(actor), () => {
      first = true;
    });
    if (failures === null) {
      return failure(404, 'not_found');
    }
    return {
      ok: true,
      failures,
      first,
      email: record.email,
      by: record.inviterId === idOf(actor) ? 'inviter' : 'administrator',
    };
  }

  const endedByOf = (record) => {
    if (record.endedAt == null) {
      return null;
    }
    return record.endedBy === 'expiry' ? 'expiry' : 'person';
  };
  const statusOf = (record, at) => {
    if (record.endedAt != null) {
      return 'ended';
    }
    return record.expiresAt.getTime() <= at ? 'expired' : 'active';
  };

  /** A guest as an administrator reads it: who invited it, what it was shared, when it ends, and how it stands. */
  const adminViewOf = (record) => {
    const at = now();
    const ended = record.endedAt != null;
    return {
      id: String(record.userId),
      email: record.email,
      inviterEmail: record.inviterEmail || null,
      scope: [...record.scope],
      days: record.days,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      endedAt: record.endedAt ?? null,
      endedBy: endedByOf(record),
      status: statusOf(record, at),
      /** How many days more it may be given before it reaches the longest a guest lasts (counted from the invitation). */
      extendableDays: ended ? 0 : extendable(record),
    };
  };

  /** Whole days an active guest can still be given: the longest lifetime counted from the invitation, less what it already has. */
  const extendable = (record) => {
    const { maxDays } = limits();
    const room = record.createdAt.getTime() + maxDays * DAY_MS - record.expiresAt.getTime();
    return Math.max(0, Math.floor(room / DAY_MS));
  };

  /**
   * Every guest of the installation an administrator who manages people sees: the active ones, and those that ended or ran out in the last `RECENT_DAYS` days, newest
   * expiry first, with the limits the page states.
   * @returns {Promise<{ ok: true, guests: object[], limits: object } | { ok: false, status: number, code: string }>}
   */
  async function listAll({ actor }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    if (!can(actor, 'users.manage')) {
      return failure(403, 'forbidden');
    }
    const since = new Date(now() - RECENT_DAYS * DAY_MS);
    const records = await register(() =>
      Guest.find({
        $or: [
          { endedAt: null, expiresAt: { $gt: new Date(now()) } },
          { endedAt: { $gte: since } },
          { expiresAt: { $gte: since } },
        ],
      })
        .sort({ expiresAt: -1 })
        .limit(LIST_LIMIT)
        .lean(),
    );
    const { days, maxDays, perPerson } = limits();
    return { ok: true, guests: records.map(adminViewOf), limits: { days, maxDays, perPerson } };
  }

  /**
   * Gives an active guest `days` more, never past the longest a guest lasts counted from its invitation. Only an administrator who manages people: a guest that ended or
   * ran out is not given more (it is invited again, which is a new account), and the new date is on the account at once, so the guest is refused from it on, not from the old one.
   * @returns {Promise<{ ok: true, guest: object } | { ok: false, status: number, code: string, maxDays?: number, remaining?: number }>}
   */
  async function extend({ actor, userId, days }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    if (!can(actor, 'users.manage')) {
      return failure(403, 'forbidden');
    }
    if (!Number.isInteger(days) || days < 1) {
      return failure(400, 'bad_days', { maxDays: limits().maxDays });
    }
    const record = await register(() => Guest.findOne({ userId: String(userId) }).lean());
    if (record == null || record.endedAt != null || record.expiresAt.getTime() <= now()) {
      return failure(404, 'not_found');
    }
    const account = await register(() => User.findById(String(userId), 'role').lean());
    if (account == null || account.role !== GUEST_ROLE) {
      return failure(404, 'not_found');
    }
    const remaining = extendable(record);
    if (days > remaining) {
      return failure(400, 'beyond_cap', { maxDays: limits().maxDays, remaining });
    }
    const expiresAt = new Date(record.expiresAt.getTime() + days * DAY_MS);
    /* The record first, and only if it is still as it was read: two administrators extending at once cannot both add to the same date, nor extend a guest that was ended in between. */
    const claimed = await register(() =>
      Guest.findOneAndUpdate(
        { _id: record._id, endedAt: null, expiresAt: record.expiresAt },
        { $set: { expiresAt }, $inc: { days } },
      ).lean(),
    );
    if (claimed == null) {
      return failure(409, 'changed');
    }
    try {
      await register(() => updateUser(String(userId), { guestExpiresAt: expiresAt }));
    } catch (error) {
      /* The account keeps the date it had: the record goes back to it, so the two never disagree about when the guest ends. */
      await register(() =>
        Guest.updateOne(
          { _id: record._id, expiresAt },
          { $set: { expiresAt: record.expiresAt }, $inc: { days: -days } },
        ),
      );
      throw error;
    }
    return { ok: true, guest: adminViewOf({ ...record, expiresAt, days: record.days + days }) };
  }

  /**
   * Ends every guest the person with account id `inviterId` invited that is not yet done with, for a person whose access has just ended (their guests were theirs to
   * answer for): the active ones, and any whose ending was left half done. Found by the id, which an address change does not move. Each goes the way an ending does; a
   * record whose account is gone or is no longer a guest is only closed and is neither ended nor failed.
   * @returns {Promise<{ ended: string[], failed: string[] }>}
   */
  async function endAllBy({ inviterId, by }) {
    const records = await register(() =>
      Guest.find({ inviterId: String(inviterId), swept: false }).lean(),
    );
    const ended = [];
    const failed = [];
    for (const record of records) {
      const failures = await endGuest(record, by).catch(() => ['mark']);
      if (failures === null) {
        continue;
      }
      (failures.length === 0 ? ended : failed).push(record.email);
    }
    return { ended, failed };
  }

  /**
   * Ends every guest whose days ran out, and finishes the ending of any that was left half done. Safe to run at any time and in several processes at once: every step is idempotent.
   * @returns {Promise<{ ended: number, failed: number }>}
   */
  async function sweep() {
    const due = await installationWork('timed-job', () =>
      Guest.find({
        swept: false,
        $or: [{ endedAt: { $ne: null } }, { expiresAt: { $lte: new Date(now()) } }],
      })
        .limit(SWEEP_BATCH)
        .lean(),
    );
    let ended = 0;
    let failed = 0;
    for (const record of due) {
      const failures = await endGuest(record, record.endedBy ?? 'expiry').catch((error) => {
        logger.error(`[tenant/guests] a guest could not be ended: ${error?.message ?? error}`);
        return ['mark'];
      });
      if (failures === null) {
        continue;
      }
      if (failures.length === 0) {
        ended += 1;
      } else {
        failed += 1;
      }
    }
    return { ended, failed };
  }

  return { invite, list, listAll, claimForShare, extend, end, endAllBy, sweep };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultGuests() {
  if (!shared) {
    const models = require('~/models');
    const { Session, Passkey } = require('~/db/models');
    const { retireCredentials } = require('./retireCredentials');
    const { defaultInvites } = require('./tenantInvites');
    shared = createGuests({
      Guest: guestModel(),
      User: mongoose.models.User,
      createUser: async (data) => {
        const { getAppConfig } = require('~/server/services/Config');
        const appConfig = await getAppConfig({});
        return models.createUser(data, appConfig?.balance, true, true);
      },
      updateUser: (userId, update) =>
        models.updateUser(userId, update, {}, { preserveExpiresAt: true }),
      mintLink: (args) => defaultInvites().mintGuest(args),
      forgetLinks: (email) => defaultInvites().forget(email),
      retire: (userId, stampedAt) =>
        retireCredentials(
          {
            Session,
            Passkey,
            methods: {
              updateUser: (...args) => models.updateUser(...args),
              awaitAuthUserDocEviction: (id) => models.awaitAuthUserDocEviction(id),
            },
          },
          userId,
          stampedAt,
        ),
      /* A user principal is stored by its ObjectId (a Mixed field is not cast), so the id is passed as stored. */
      removeGrants: (userId) =>
        models.deletePrincipalAclEntries({
          principalType: 'user',
          principalId: new mongoose.Types.ObjectId(userId),
        }),
      deleteAccount: async (userId) => {
        /* Before the account: a run that fails here is taken up again, and finds the guest still there. */
        await models.forgetSharedLinkViewer(userId);
        await mongoose.models.User.deleteOne({ _id: userId, role: GUEST_ROLE });
        await mongoose.models.Balance?.deleteMany({ user: userId });
      },
      allowedDomains: async () => {
        const { getAppConfig } = require('~/server/services/Config');
        const appConfig = await getAppConfig({});
        const domains = appConfig?.registration?.allowedDomains;
        return Array.isArray(domains) ? domains : [];
      },
      closeConnections: (userId) => require('./liveConnections').closeUser(userId),
      abortGenerations: async (userId, tenantId) => {
        const { GenerationJobManager } = require('@librechat/api');
        for (const id of await GenerationJobManager.getActiveJobIdsForUser(userId, tenantId)) {
          await GenerationJobManager.abortJob(id);
        }
      },
    });
  }
  return shared;
}

let timer = null;
/** Starts the sweep where the tenant layer is on (once a minute, never keeping the process alive). Returns whether it started. */
function startGuestSweep({ guests = defaultGuests, every = SWEEP_EVERY_MS } = {}) {
  if (timer != null || !tenantActive()) {
    return false;
  }
  timer = setInterval(() => {
    guests()
      .sweep()
      .catch((error) =>
        logger.error(`[tenant/guests] the sweep failed: ${error?.message ?? error}`),
      );
  }, every);
  timer.unref?.();
  return true;
}

function stopGuestSweep() {
  if (timer != null) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  SCOPES,
  createGuests,
  defaultGuests,
  limitsFromEnv,
  guestModel,
  startGuestSweep,
  stopGuestSweep,
};
