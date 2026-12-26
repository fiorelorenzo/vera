/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/settings.md ("Invite and reset links").
 *
 * A person is added to an installation, and a lost password is reset, with a link an administrator hands over (* `docs/administer/multi-user.md`, "Adding a person with a link"). No email is sent: the head shows the link once to whoever made it.
 *
 *   - The link is `<domain>/invite#<token>`: the token sits in the fragment, so no server, proxy or log ever sees it in a URL,
 *     and the page posts it in a body. The token is 32 random bytes; only its SHA-256 is stored (the `Token` collection, TTL
 *     index on `expiresAt`), so a copy of the database holds nothing that opens a link. Nothing here logs a token.
 *   - It is single use: redeeming claims the record with one atomic delete-and-return, so two requests racing for the same link
 *     cannot both win. A failure after the claim puts the record back, so a database hiccup does not burn a link; a failure
 *     because the situation changed (the person left the role meanwhile) does not.
 *   - The role is never an input. It is read from the rendered `TENANT_ACCESS` (the tenant file's `roles[].members`) by the
 *     address, when the link is made and again when it is used, and an invite is made only for an address a declared role lists,
 *     by someone who may give that role (`mayManagePerson`: `users.manage`, and nothing beyond what they hold themselves).
 *   - A guest's link (`tenant_guest`, made by `tenantGuests.js` for an account it already created) sets the password of that account and signs it in, under every
 *     sign-in kind: a guest is from outside the installation, so company sign-in and the roster do not apply to it, and it ends on its own date.
 *   - `email-only`: the link sets a password (an invite creates the account with the role's head role, and signs the person in; a
 *     reset changes the password and signs every session of that person out). `oidc` (company sign-in): passwords are off, a reset is refused,
 *     and an invite records the address as authorised, which lets that Google account in even where the install's allowed domain
 *     would not (`isInvitedAddress`, read by the OpenID strategy), for as long as the address stays in a declared role.
 *
 * The functions take their collaborators as `deps`, so a spec runs them on an in-memory database; `defaultInvites()` binds the
 * head's own models.
 */
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');
const { isEnabled } = require('@librechat/api');
const { liftAddress } = require('./endedAddresses');
const { isAccessEnded } = require('./accessEnded');
const { GUEST_ROLE } = require('./guestRole');
const {
  tenantActive,
  tenantAccess,
  can,
  rosterRoleOf,
  mayManagePerson,
  joinsByRoster,
} = require('./tenantAccess');

/** `Token.type` of an invite and of a reset. */
const TYPES = Object.freeze({ invite: 'tenant_invite', reset: 'tenant_reset' });
const KINDS = Object.freeze(Object.keys(TYPES));
/** `Token.type` of a guest's link: not in `TYPES`, so the People page's list of pending links never shows it. */
const GUEST_TYPE = 'tenant_guest';
/** Every type of link this file claims. */
const CLAIMABLE_TYPES = Object.freeze([...Object.values(TYPES), GUEST_TYPE]);
/** How long a link lives, in seconds: an invite is passed on by hand and may wait days, a reset is wanted at once. */
const LIFETIME_SECONDS = Object.freeze({ invite: 7 * 24 * 60 * 60, reset: 24 * 60 * 60 });
const PASSWORD_MIN = Math.max(parseInt(process.env.MIN_PASSWORD_LENGTH, 10) || 8, 8);
const PASSWORD_MAX = 128;
const NAME_MAX = 80;

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');
const mintToken = () => crypto.randomBytes(32).toString('base64url');
const failure = (status, code) => ({ ok: false, status, code });

/** The addresses an administrator invited under `oidc` (company sign-in), kept after the link is gone (see `isInvitedAddress`). */
function invitedModel() {
  if (mongoose.models.TenantInvited) {
    return mongoose.models.TenantInvited;
  }
  return mongoose.model(
    'TenantInvited',
    new mongoose.Schema({
      email: { type: String, required: true, unique: true, lowercase: true, trim: true },
      expiresAt: { type: Date, required: true },
      invitedBy: { type: String },
      createdAt: { type: Date, default: Date.now },
    }),
  );
}

/** Whether people sign in with a password here (`email-only`): the install's own switch, rendered into the head's environment. */
const passwordsOn = () => isEnabled(process.env.ALLOW_EMAIL_LOGIN);

/**
 * @param {{
 *   Token: import('mongoose').Model<any>, User: import('mongoose').Model<any>, Invited?: import('mongoose').Model<any>,
 *   createUser: (data: object) => Promise<{ _id: unknown }>,
 *   roleExists: (name: string) => Promise<boolean>,
 *   deleteAllUserSessions: (query: { userId: unknown }) => Promise<unknown>,
 *   updateUser?: (userId: unknown, update: object) => Promise<unknown>,
 *   now?: () => number,
 * }} deps `updateUser` writes an account through the head's own method, which also drops the cached document; a spec lets it fall back to a plain update.
 */
function createInvites(deps) {
  const { Token, User, createUser, roleExists, deleteAllUserSessions } = deps;
  const now = deps.now ?? Date.now;
  const Invited = () => deps.Invited ?? invitedModel();
  const updateAccount =
    deps.updateUser ?? ((userId, update) => User.updateOne({ _id: userId }, { $set: update }));

  /** Adding a person again lifts the end of their access (`tenantEndAccess.js`); the account, its records and its id are the ones they had. */
  /** `guestExpiresAt` too: a former guest taken on as a member is not ended by the date it had as a guest. */
  const LIFT = Object.freeze({ accessEndedAt: null, accessEndedBy: null, guestExpiresAt: null });

  /** The pending record for a token, or null: unknown, used and expired are one answer. */
  const claimable = (token) =>
    typeof token === 'string' && token.length >= 20 && token.length <= 200
      ? {
          token: hashOf(token),
          type: { $in: CLAIMABLE_TYPES },
          expiresAt: { $gt: new Date(now()) },
        }
      : null;

  const kindOf = (record) => {
    if (record.type === GUEST_TYPE) {
      return 'guest';
    }
    return record.type === TYPES.reset ? 'reset' : 'invite';
  };

  /** Whether a guest's link still means something: its account is a guest's and neither ended nor past its days. */
  const liveGuest = (account) =>
    account != null && account.role === GUEST_ROLE && !isAccessEnded(account, now());

  /**
   * Makes a guest's link for the account `userId` (`tenantGuests.js` made it). Any earlier link of the address stops working. The link lives a week or until the guest
   * ends, whichever is first.
   * @returns {Promise<{ token: string, expiresAt: Date }>}
   */
  async function mintGuest({ userId, email: rawEmail, guestExpiresAt, by }) {
    const email = normalizeEmail(rawEmail);
    const token = mintToken();
    const expiresAt = new Date(
      Math.min(now() + LIFETIME_SECONDS.invite * 1000, new Date(guestExpiresAt).getTime()),
    );
    await Token.deleteMany({ email, type: GUEST_TYPE });
    await Token.create({
      userId,
      email,
      type: GUEST_TYPE,
      token: hashOf(token),
      createdAt: new Date(now()),
      expiresAt,
      metadata: { role: GUEST_ROLE, by: String(by ?? '') },
    });
    return { token, expiresAt };
  }

  /** The head's own role name for a declared role: the administrators' is `ADMIN`; a custom one only once `sync-roles` made it. */
  async function headRoleOf(role) {
    if (role.admin) {
      return SystemRoles.ADMIN;
    }
    return (await roleExists(role.name)) ? role.name : SystemRoles.USER;
  }

  /**
   * Makes a link. `kind` is `invite` (the address must be in a declared role and have no account yet) or `reset` (the address
   * must have a password account). Any earlier link of the same kind for the address stops working.
   * @returns {Promise<{ ok: true, token: string, kind: string, email: string, role: string | null, expiresAt: Date } | { ok: false, status: number, code: string }>}
   */
  async function mint({ actor, email: rawEmail, kind }) {
    if (!tenantActive() || tenantAccess() === null) {
      return failure(404, 'not_found');
    }
    if (!KINDS.includes(kind)) {
      return failure(400, 'bad_kind');
    }
    const email = normalizeEmail(rawEmail);
    if (!EMAIL.test(email)) {
      return failure(400, 'bad_email');
    }
    const allowed = mayManagePerson(actor, email);
    if (!allowed.ok) {
      return failure(403, allowed.reason);
    }
    /** An address being erased is nobody's until that is over (`tenantErasure.js`). */
    if (await require('./tenantErasure').isErasingAddress(email)) {
      return failure(409, 'erasing');
    }
    const account = await User.findOne({ email }, '_id provider accessEndedAt').lean();
    /** An account being erased is never given back, whatever address it is asked by. */
    if (account && (await require('./tenantErasureRecords').isErased(account._id))) {
      return failure(409, 'erasing');
    }
    const ended = account?.accessEndedAt != null;
    const role = rosterRoleOf(email);
    if (kind === 'invite') {
      if (!role) {
        return failure(409, 'no_role');
      }
      if (account && !ended) {
        return failure(409, 'has_account');
      }
    } else {
      if (!passwordsOn()) {
        return failure(400, 'passwords_off');
      }
      if (!account || ended) {
        return failure(404, 'no_account');
      }
      if ((account.provider ?? 'local') !== 'local') {
        return failure(409, 'not_local');
      }
    }

    const token = mintToken();
    const expiresAt = new Date(now() + LIFETIME_SECONDS[kind] * 1000);
    await Token.deleteMany({ email, type: TYPES[kind] });
    await Token.create({
      userId: account?._id ?? new mongoose.Types.ObjectId(),
      email,
      type: TYPES[kind],
      token: hashOf(token),
      createdAt: new Date(now()),
      expiresAt,
      metadata: { role: role?.name ?? null, by: String(actor?.id ?? actor?._id ?? '') },
    });
    if (kind === 'invite' && !passwordsOn()) {
      await Invited().findOneAndUpdate(
        { email },
        { email, expiresAt, invitedBy: String(actor?.id ?? actor?._id ?? '') },
        { upsert: true, new: true },
      );
      // Company sign-in has no password to set at the link: the invite is the moment the person is added again.
      if (ended) {
        await updateAccount(account._id, LIFT);
      }
      await liftAddress(email);
    }
    logger.info(
      `[tenant/invites] ${kind} link made for ${email} by ${String(actor?.id ?? actor?._id ?? '')}`,
    );
    return { ok: true, token, kind, email, role: role?.name ?? null, expiresAt };
  }

  /** What the page behind a link needs to say, or null for any link that does not work (unknown, used, expired). */
  async function inspect(token) {
    const query = claimable(token);
    const record = query ? await Token.findOne(query).lean() : null;
    if (!record) {
      return failure(404, 'invalid_link');
    }
    const kind = kindOf(record);
    const account = await User.findOne(
      { email: record.email },
      '_id role accessEndedAt guestExpiresAt',
    ).lean();
    if (kind === 'guest') {
      return liveGuest(account)
        ? {
            ok: true,
            kind,
            email: record.email,
            role: null,
            passwords: true,
            expiresAt: record.expiresAt,
            guestUntil: account.guestExpiresAt,
          }
        : failure(404, 'invalid_link');
    }
    const live = account && account.accessEndedAt == null;
    if ((kind === 'invite' && live) || (kind === 'reset' && !live)) {
      return failure(404, 'invalid_link');
    }
    const role = kind === 'invite' ? rosterRoleOf(record.email) : null;
    if (kind === 'invite' && !role) {
      return failure(404, 'invalid_link');
    }
    return {
      ok: true,
      kind,
      email: record.email,
      role: role?.name ?? null,
      passwords: passwordsOn(),
      expiresAt: record.expiresAt,
    };
  }

  /** Whether `token` is a guest's link that still stands (not claimed): so a guest may set its password where company sign-in turned passwords off. */
  async function guestLinkPending(token) {
    const query = claimable(token);
    return query ? (await Token.exists({ ...query, type: GUEST_TYPE })) != null : false;
  }

  /** A username that is free: the address's local part, with a short suffix when it is taken. */
  async function freeUsername(email) {
    const base =
      email
        .split('@')[0]
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .slice(0, 40) || 'user';
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${crypto.randomBytes(2).toString('hex')}`;
      if (!(await User.exists({ username: candidate }))) {
        return candidate;
      }
    }
    return `${base}-${crypto.randomBytes(6).toString('hex')}`;
  }

  /**
   * Uses a link: sets the password the person typed. An invite makes the account (the role read from the file now) and a reset
   * changes the password and ends that person's other sessions. The record is claimed first, atomically, so a link works once.
   * @returns {Promise<{ ok: true, kind: string, userId: unknown, email: string } | { ok: false, status: number, code: string }>}
   */
  async function redeem({ token, password, name }) {
    /* A guest's link needs no company password door: the guest's own is the one it signs in by. */
    if (!passwordsOn() && !(typeof token === 'string' && (await guestLinkPending(token)))) {
      return failure(400, 'passwords_off');
    }
    if (
      typeof password !== 'string' ||
      password.length < PASSWORD_MIN ||
      password.length > PASSWORD_MAX ||
      password.trim() === ''
    ) {
      return failure(400, 'weak_password');
    }
    const query = claimable(token);
    const claimed = query ? await Token.findOneAndDelete(query).lean() : null;
    if (!claimed) {
      return failure(404, 'invalid_link');
    }
    const kind = kindOf(claimed);
    const email = claimed.email;
    const restore = async () => {
      try {
        await Token.create(claimed);
      } catch (error) {
        logger.error(`[tenant/invites] a link could not be put back: ${error?.message ?? error}`);
      }
    };
    if (await require('./tenantErasure').isErasingAddress(email)) {
      await restore();
      return failure(409, 'erasing');
    }
    try {
      const hash = bcrypt.hashSync(password, bcrypt.genSaltSync(10));
      if (kind === 'guest') {
        const account = await User.findOne(
          { email },
          '_id role accessEndedAt guestExpiresAt',
        ).lean();
        if (!liveGuest(account)) {
          return failure(404, 'invalid_link');
        }
        await updateAccount(account._id, {
          password: hash,
          emailVerified: true,
          credentialsChangedAt: new Date(now()),
        });
        await deleteAllUserSessions({ userId: account._id });
        logger.info(`[tenant/invites] guest link used for ${email}`);
        return { ok: true, kind, userId: account._id, email };
      }
      if (kind === 'reset') {
        const account = await User.findOne({ email }, '_id provider accessEndedAt').lean();
        if (
          !account ||
          account.accessEndedAt != null ||
          (account.provider ?? 'local') !== 'local'
        ) {
          return failure(404, 'invalid_link');
        }
        await User.updateOne({ _id: account._id }, { $set: { password: hash } });
        await deleteAllUserSessions({ userId: account._id });
        logger.info(`[tenant/invites] reset link used for ${email}`);
        return { ok: true, kind, userId: account._id, email };
      }
      const role = rosterRoleOf(email);
      const earlier = await User.findOne({ email }, '_id accessEndedAt').lean();
      if (!role || (earlier && earlier.accessEndedAt == null)) {
        return failure(404, 'invalid_link');
      }
      if (earlier && (await require('./tenantErasureRecords').isErased(earlier._id))) {
        await restore();
        return failure(409, 'erasing');
      }
      if (earlier) {
        // The person is added again: the same account (and so their records) with the password they just chose, the role the file gives now, and
        // every credential of the time before retired by the new cutoff.
        const stamp = new Date(now());
        await updateAccount(earlier._id, {
          ...LIFT,
          password: hash,
          role: await headRoleOf(role),
          emailVerified: true,
          credentialsChangedAt: stamp,
        });
        await deleteAllUserSessions({ userId: earlier._id });
        await liftAddress(email);
        logger.info(`[tenant/invites] invite used for ${email} (access restored)`);
        return { ok: true, kind, userId: earlier._id, email };
      }
      const given =
        typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').slice(0, NAME_MAX) : '';
      const local = email.split('@')[0];
      const display = [given, local, email].find((candidate) => candidate.length >= 3) ?? email;
      await liftAddress(email);
      const created = await createUser({
        provider: 'local',
        email,
        username: await freeUsername(email),
        name: display,
        avatar: null,
        role: await headRoleOf(role),
        password: hash,
        emailVerified: true,
      });
      logger.info(`[tenant/invites] invite used for ${email}`);
      return { ok: true, kind, userId: created._id, email };
    } catch (error) {
      logger.error(`[tenant/invites] a ${kind} link could not be used: ${error?.message ?? error}`);
      await restore();
      return failure(500, 'failed');
    }
  }

  /**
   * What the People page needs: the links still pending that `actor` may manage, and which listed people have an account.
   * Only for someone who holds `users.manage`: the addresses of the people listed are not for every signed-in person.
   * @returns {Promise<{ ok: true, pending: Array<{ email: string, kind: string, role: string | null, expiresAt: Date }>, accounts: string[], lifetimeHours: Record<string, number>, passwords: boolean, joinPolicy: 'domain' | 'roster' | null } | { ok: false, status: number, code: string }>}
   */
  async function list(actor) {
    if (!tenantActive() || !can(actor, 'users.manage')) {
      return failure(403, 'forbidden');
    }
    const records = await Token.find({
      type: { $in: Object.values(TYPES) },
      expiresAt: { $gt: new Date(now()) },
    })
      .sort({ createdAt: -1 })
      .lean();
    const pending = records
      .filter((record) => mayManagePerson(actor, record.email).ok)
      .map((record) => ({
        email: record.email,
        kind: kindOf(record),
        role: record.metadata?.get?.('role') ?? record.metadata?.role ?? null,
        expiresAt: record.expiresAt,
      }));
    const listed = (Array.isArray(tenantAccess()?.roles) ? tenantAccess().roles : [])
      .flatMap((role) => (Array.isArray(role.members) ? role.members : []))
      .map(normalizeEmail)
      .filter((email) => email !== '');
    const accounts =
      listed.length > 0
        ? await User.find({ email: { $in: listed }, accessEndedAt: null }, 'email').lean()
        : [];
    return {
      ok: true,
      pending,
      accounts: accounts.map((account) => account.email),
      lifetimeHours: Object.fromEntries(KINDS.map((kind) => [kind, LIFETIME_SECONDS[kind] / 3600])),
      passwords: passwordsOn(),
      joinPolicy: joinPolicyShown(),
    };
  }

  /** What People shows of who may join: nothing where people have passwords. */
  function joinPolicyShown() {
    if (passwordsOn()) {
      return null;
    }
    return joinsByRoster() ? 'roster' : 'domain';
  }

  /** Stops a pending link (and, under `oidc` (company sign-in), the address's authorisation while it has no account). */
  async function revoke({ actor, email: rawEmail, kind }) {
    const email = normalizeEmail(rawEmail);
    if (!KINDS.includes(kind) || !EMAIL.test(email)) {
      return failure(400, 'bad_request');
    }
    const allowed = mayManagePerson(actor, email);
    if (!allowed.ok) {
      return failure(403, allowed.reason);
    }
    await Token.deleteMany({ email, type: TYPES[kind] });
    if (kind === 'invite' && !passwordsOn() && !(await User.exists({ email }))) {
      await Invited().deleteOne({ email });
    }
    return { ok: true };
  }

  /**
   * Whether an administrator invited `email` and it still counts (`oidc` (company sign-in)): the address is in a declared role, and either
   * the link has not run out or the person has signed in since (the account exists), so one who never came is not left authorised
   * for ever, and one who did is not locked out when the link's days are over. Taking the person out of every role ends it.
   */
  async function isInvitedAddress(email) {
    const address = normalizeEmail(email);
    if (!tenantActive() || address === '' || rosterRoleOf(address) === null) {
      return false;
    }
    const record = await Invited().findOne({ email: address }).lean();
    if (!record) {
      return false;
    }
    return record.expiresAt.getTime() > now() || Boolean(await User.exists({ email: address }));
  }

  /** Drops what lets an address in by an invitation: its pending links and, under company sign-in, its authorisation. Run when access is ended. */
  async function forget(rawEmail) {
    const email = normalizeEmail(rawEmail);
    await Token.deleteMany({ email, type: { $in: CLAIMABLE_TYPES } });
    await Invited().deleteOne({ email });
  }

  return { mint, mintGuest, inspect, redeem, list, revoke, forget, isInvitedAddress };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultInvites() {
  if (!shared) {
    const models = require('~/models');
    const { getAppConfig } = require('~/server/services/Config');
    shared = createInvites({
      Token: mongoose.models.Token,
      User: mongoose.models.User,
      roleExists: async (name) => (await models.getRoleByName(name, '_id')) != null,
      deleteAllUserSessions: (query) => models.deleteAllUserSessions(query),
      updateUser: (userId, update) =>
        models.updateUser(userId, update, {}, { preserveExpiresAt: true }),
      createUser: async (data) => {
        const appConfig = await getAppConfig({});
        return models.createUser(data, appConfig?.balance, true, true);
      },
    });
  }
  return shared;
}

/** For the OpenID strategy: false, with no database read, wherever there is no tenant layer. */
async function isInvitedAddress(email) {
  if (!tenantActive()) {
    return false;
  }
  try {
    return await defaultInvites().isInvitedAddress(email);
  } catch (error) {
    logger.error(`[tenant/invites] an address could not be checked: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = {
  TYPES,
  GUEST_TYPE,
  KINDS,
  LIFETIME_SECONDS,
  PASSWORD_MIN,
  createInvites,
  defaultInvites,
  isInvitedAddress,
};
