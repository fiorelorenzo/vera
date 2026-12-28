/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/settings.md ("Invite and reset links").
 *
 * A person is added to an installation, and a lost password is reset, with a link an administrator makes (`docs/administer/multi-user.md`,
 * "Adding a person with a link"). The head shows the link once to whoever made it, and mails it where mail is configured
 * (`tenantAccountMail.js`, `docs/administer/mail.md`).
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
const { tenantSchema } = require('./tenantScope');
const { logger, runInTenant, installationWork } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');
const { isEnabled } = require('@librechat/api');
const { liftAddress } = require('./endedAddresses');
const { isAccessEnded } = require('./accessEnded');
const { GUEST_ROLE, isPerson } = require('./guestRole');
const {
  tenantActive,
  tenantAccess,
  can,
  rosterRoleOf,
  rosteredEmails,
  mayManagePerson,
  joinsByRoster,
  homeTeamName,
} = require('./tenantAccess');

/** `Token.type` of an invite, of a reset and of an address to confirm. */
const TYPES = Object.freeze({
  invite: 'tenant_invite',
  reset: 'tenant_reset',
  verify: 'tenant_verify',
});
const KINDS = Object.freeze(Object.keys(TYPES));
/** The kinds an administrator makes; a confirmation is made by the change of an address alone. */
const MADE_BY_HAND = Object.freeze(['invite', 'reset']);
/** `Token.type` of a guest's link: not in `TYPES`, so the People page's list of pending links never shows it. */
const GUEST_TYPE = 'tenant_guest';
/** Every type of link this file claims. */
/** `TEAM_INVITE_TYPE` of packages/api: an invitation into a team, whose link this door opens too. */
const TEAM_TYPE = 'tenant_team';
const CLAIMABLE_TYPES = Object.freeze([...Object.values(TYPES), GUEST_TYPE, TEAM_TYPE]);
/** How long a link lives, in seconds: an invite may wait days, a reset is wanted at once. */
const LIFETIME_SECONDS = Object.freeze({
  invite: 7 * 24 * 60 * 60,
  reset: 24 * 60 * 60,
  verify: 24 * 60 * 60,
});
/** A reset the person asked for from the sign-in page is read at once. */
const OWN_RESET_SECONDS = 60 * 60;
const PASSWORD_MIN = Math.max(parseInt(process.env.MIN_PASSWORD_LENGTH, 10) || 8, 8);
const PASSWORD_MAX = 128;
const NAME_MAX = 80;

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');
const mintToken = () => crypto.randomBytes(32).toString('base64url');
const failure = (status, code) => ({ ok: false, status, code });

/** A username that is free: the address's local part, with a short suffix when it is taken. */
async function freeUsername(User, email) {
  const base =
    email
      .split('@')[0]
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 40) || 'user';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${crypto.randomBytes(2).toString('hex')}`;
    if (!(await installationWork('sign-in', () => User.exists({ username: candidate })))) {
      return candidate;
    }
  }
  return `${base}-${crypto.randomBytes(6).toString('hex')}`;
}

/** The addresses an administrator invited under `oidc` (company sign-in), kept after the link is gone (see `isInvitedAddress`). */
function invitedModel() {
  if (mongoose.models.TenantInvited) {
    return mongoose.models.TenantInvited;
  }
  const schema = tenantSchema({
    email: { type: String, required: true, lowercase: true, trim: true },
    expiresAt: { type: Date, required: true },
    invitedBy: { type: String },
    createdAt: { type: Date, default: Date.now },
  });
  /* Each tenant invites an address for itself. */
  schema.index({ email: 1, tenantId: 1 }, { unique: true });
  return mongoose.model('TenantInvited', schema);
}

/** Whether people sign in with a password here (`email-only`): the install's own switch, rendered into the head's environment. */
const passwordsOn = () => isEnabled(process.env.ALLOW_EMAIL_LOGIN);
const passwordOk = (password) =>
  typeof password === 'string' &&
  password.length >= PASSWORD_MIN &&
  password.length <= PASSWORD_MAX &&
  password.trim() !== '';

/** Required when asked: it asks this file in turn. */
const teamInvites = () => require('./tenantTeamInvites').defaultTeamInvites();

/**
 * @param {{
 *   Token: import('mongoose').Model<any>, User: import('mongoose').Model<any>, Invited?: import('mongoose').Model<any>,
 *   createUser: (data: object) => Promise<{ _id: unknown }>,
 *   roleExists: (name: string) => Promise<boolean>,
 *   deleteAllUserSessions: (query: { userId: unknown }) => Promise<unknown>,
 *   updateUser?: (userId: unknown, update: object) => Promise<unknown>,
 *   mailOn?: () => boolean,
 *   teamsToLeave?: (userId: unknown) => Promise<Array<{ id: string, name: string }>>,
 *   now?: () => number,
 * }} deps `updateUser` writes an account through the head's own method, which also drops the cached document; a spec lets it fall back to a plain update.
 */
function createInvites(deps) {
  const { Token, User, createUser, roleExists, deleteAllUserSessions } = deps;
  const now = deps.now ?? Date.now;
  const mailOn = deps.mailOn ?? (() => require('./tenantMail').mailOn());
  const teamsToLeave =
    deps.teamsToLeave ?? ((userId) => require('./tenantTeamPermissions').teamsToLeave(userId));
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
    return KINDS.find((kind) => TYPES[kind] === record.type) ?? 'invite';
  };

  /** Writes a new link for `email`, stopping any earlier one of its type, and answers its token. */
  async function write({ type, email, userId, seconds, metadata, replaces = {} }) {
    const token = mintToken();
    const expiresAt = new Date(now() + seconds * 1000);
    await installationWork('invitation-list', () => Token.deleteMany({ email, type, ...replaces }));
    await installationWork('invitation-list', () =>
      Token.create({
        userId,
        email,
        type,
        token: hashOf(token),
        createdAt: new Date(now()),
        expiresAt,
        metadata,
      }),
    );
    return { token, expiresAt };
  }

  /**
   * A link the head mails by itself, so it needs no administrator: a password the person asked for (the owner's too: it reaches the
   * owner's mailbox alone), or a new address to confirm. Null where the address has no account that may use it.
   * @param {{ email: string, kind: 'reset' | 'verify' }} args
   * @returns {Promise<{ token: string, expiresAt: Date } | null>}
   */
  async function mintOwn({ email: rawEmail, kind }) {
    const email = normalizeEmail(rawEmail);
    if (!tenantActive() || !EMAIL.test(email) || (kind === 'reset' && !passwordsOn())) {
      return null;
    }
    const account = await installationWork('sign-in', () =>
      User.findOne({ email }, '_id provider accessEndedAt guestExpiresAt').lean(),
    );
    if (
      !account ||
      isAccessEnded(account, now()) ||
      (kind === 'reset' && (account.provider ?? 'local') !== 'local') ||
      (await require('./tenantErasure').isErasingAddress(email))
    ) {
      return null;
    }
    return write({
      type: TYPES[kind],
      email,
      userId: account._id,
      seconds: kind === 'reset' ? OWN_RESET_SECONDS : LIFETIME_SECONDS[kind],
      metadata: { mailed: true },
      /* Anyone who knows an address can ask: an administrator's link, which may be the only one that reaches them, stays. */
      replaces: { 'metadata.mailed': true },
    });
  }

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
    return write({
      type: GUEST_TYPE,
      email,
      userId,
      seconds: Math.min(
        LIFETIME_SECONDS.invite,
        (new Date(guestExpiresAt).getTime() - now()) / 1000,
      ),
      metadata: { role: GUEST_ROLE, by: String(by ?? '') },
    });
  }

  /** The head's own role name for a declared role: the administrators' is `ADMIN`; a custom one only once `sync-roles` made it. */
  async function headRoleOf(role) {
    if (role.admin) {
      return SystemRoles.ADMIN;
    }
    return (await roleExists(role.name)) ? role.name : SystemRoles.USER;
  }

  /**
   * Makes a link. `kind` is `invite` (the address must be in a declared role and have no account of the installation yet) or
   * `reset` (the address must have a password account of the installation). Any earlier link of the same kind for the address
   * stops working.
   *
   * A person account is not the installation's to open: no reset link is made for one (they ask for their own, by mail), and an
   * invite of theirs is `mailOnly`, a token for their mailbox that the caller never shows.
   * @returns {Promise<{ ok: true, token: string, kind: string, email: string, role: string | null, expiresAt: Date, mailOnly?: boolean } | { ok: false, status: number, code: string }>}
   */
  async function mint({ actor, email: rawEmail, kind }) {
    if (!tenantActive() || tenantAccess() === null) {
      return failure(404, 'not_found');
    }
    if (!MADE_BY_HAND.includes(kind)) {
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
    const account = await installationWork('invitation-list', () =>
      User.findOne({ email }, '_id provider role accessEndedAt').lean(),
    );
    /** An account being erased is never given back, whatever address it is asked by. */
    if (account && (await require('./tenantErasureRecords').isErased(account._id))) {
      return failure(409, 'erasing');
    }
    const ended = account?.accessEndedAt != null;
    const role = rosterRoleOf(email);
    const person = isPerson(account);
    if (person && kind === 'reset') {
      return failure(403, 'person_account');
    }
    if (kind === 'invite') {
      if (!role) {
        return failure(409, 'no_role');
      }
      /* A person's own account of a listed address is taken into the installation by this invitation. */
      if (account && !ended && !person) {
        return failure(409, 'has_account');
      }
      /* With a password to sign in by, mail is the only way the link can reach them and nobody else. */
      if (person && passwordsOn() && !mailOn()) {
        return failure(409, 'needs_mail');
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

    const { token, expiresAt } = await write({
      type: TYPES[kind],
      email,
      userId: account?._id ?? new mongoose.Types.ObjectId(),
      seconds: LIFETIME_SECONDS[kind],
      metadata: { role: role?.name ?? null, by: String(actor?.id ?? actor?._id ?? '') },
    });
    if (kind === 'invite' && !passwordsOn()) {
      await installationWork('invitation-list', () =>
        Invited().findOneAndUpdate(
          { email },
          { email, expiresAt, invitedBy: String(actor?.id ?? actor?._id ?? '') },
          { upsert: true, new: true },
        ),
      );
      // Company sign-in has no password to set at the link: the invite is the moment the person is added again.
      if (ended) {
        await installationWork('invitation-list', () => updateAccount(account._id, LIFT));
      }
      await liftAddress(email);
    }
    logger.info(
      `[tenant/invites] ${kind} link made for ${email} by ${String(actor?.id ?? actor?._id ?? '')}`,
    );
    return {
      ok: true,
      token,
      kind,
      email,
      role: role?.name ?? null,
      expiresAt,
      ...(person ? { mailOnly: true } : {}),
    };
  }

  /** What the page behind a link needs to say, or null for any link that does not work (unknown, used, expired). */
  async function inspect(token) {
    const query = claimable(token);
    const record = query
      ? await installationWork('sign-in', () => Token.findOne(query).lean())
      : null;
    if (!record) {
      return failure(404, 'invalid_link');
    }
    if (record.type === TEAM_TYPE) {
      return teamInvites().inspect(token);
    }
    const kind = kindOf(record);
    const account = await installationWork('sign-in', () =>
      User.findOne({ email: record.email }, '_id role accessEndedAt guestExpiresAt').lean(),
    );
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
    if (kind === 'invite' ? live && !isPerson(account) : !live) {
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
      /* A person account is taken in as it is: they accept signed in, or, one whose access was ended, sign in after. */
      ...(kind === 'invite' && isPerson(account)
        ? { hasAccount: true, ended: account.accessEndedAt != null, team: homeTeamName() }
        : {}),
    };
  }

  /**
   * The type of the link `token` still stands for (not claimed), or null: a guest may set its password where company sign-in turned
   * passwords off, and a confirmation of an address sets none.
   */
  async function pendingType(token) {
    const query = claimable(token);
    if (!query) {
      return null;
    }
    const record = await installationWork('sign-in', () => Token.findOne(query, 'type').lean());
    return record?.type ?? null;
  }

  /** Uses a confirmation link: mail reaches the person at this address. It signs nobody in and changes no password. */
  async function confirmAddress(token) {
    const claimed = await installationWork('sign-in', () =>
      Token.findOneAndDelete(claimable(token)).lean(),
    );
    if (!claimed) {
      return failure(404, 'invalid_link');
    }
    const account = await installationWork('sign-in', () =>
      User.findOne({ email: claimed.email }, '_id accessEndedAt').lean(),
    );
    if (!account || account.accessEndedAt != null) {
      return failure(404, 'invalid_link');
    }
    await updateAccount(account._id, { emailVerified: true });
    logger.info(`[tenant/invites] address confirmed for ${claimed.email}`);
    return { ok: true, kind: 'verify', userId: account._id, email: claimed.email };
  }

  /** Whether the address the link of `token` was made for holds a person account. */
  async function holdsPersonAccount(token) {
    const query = claimable(token);
    const record = query
      ? await installationWork('sign-in', () => Token.findOne(query, 'email').lean())
      : null;
    if (!record) {
      return false;
    }
    return isPerson(
      await installationWork('sign-in', () => User.findOne({ email: record.email }, 'role').lean()),
    );
  }

  /**
   * An invite of an address that holds a person account: the account is taken into the installation as it is, so nothing of how
   * it signs in changes and nobody is signed in. A live one accepts signed in as itself (`signedInAs`), past its second factor;
   * one whose access was ended has no session to show, and signs in after with what it had. Its teams come first: the
   * installation is a team of its own, and a person is in one. An ended account still in a team cannot sign in to leave it, so
   * for it the link only opens the account again, as it was and in no role, and stays good for joining after.
   */
  async function takeIn(token, signedInAs) {
    const query = claimable(token);
    const record = query
      ? await installationWork('sign-in', () => Token.findOne(query).lean())
      : null;
    if (!record) {
      return failure(404, 'invalid_link');
    }
    const { email } = record;
    if (await require('./tenantErasure').isErasingAddress(email)) {
      return failure(409, 'erasing');
    }
    const account = await installationWork('sign-in', () =>
      User.findOne({ email }, '_id role accessEndedAt').lean(),
    );
    const role = rosterRoleOf(email);
    if (!role || !isPerson(account)) {
      return failure(404, 'invalid_link');
    }
    if (await require('./tenantErasureRecords').isErased(account._id)) {
      return failure(409, 'erasing');
    }
    const ended = account.accessEndedAt != null;
    if (!ended && String(account._id) !== String(signedInAs ?? '')) {
      return failure(409, 'sign_in_to_accept');
    }
    const teams = await teamsToLeave(account._id);
    if (teams.length > 0) {
      if (!ended) {
        return { ...failure(409, 'leave_teams_first'), teams };
      }
      await openAgain(account._id, email);
      return { ok: true, kind: 'reopened', userId: account._id, email };
    }
    /* Claimed last, so a refusal above leaves the link, and atomically, so it works once. */
    const claimed = await installationWork('sign-in', () => Token.findOneAndDelete(query).lean());
    if (!claimed) {
      return failure(404, 'invalid_link');
    }
    if (ended) {
      await openAgain(account._id, email);
    }
    await updateAccount(account._id, { role: await headRoleOf(role) });
    logger.info(`[tenant/invites] invite used for ${email} (a person account taken in)`);
    return { ok: true, kind: 'join', userId: account._id, email };
  }

  /** Lifts the end of an account's access and leaves how it signs in alone, every credential of before retired. */
  async function openAgain(userId, email) {
    await updateAccount(userId, { ...LIFT, credentialsChangedAt: new Date(now()) });
    await deleteAllUserSessions({ userId });
    await liftAddress(email);
    logger.info(`[tenant/invites] the account of ${email} was opened again by its invite`);
  }

  /**
   * Uses a link: sets the password the person typed. An invite makes the account (the role read from the file now) and a reset
   * changes the password and ends that person's other sessions. The record is claimed first, atomically, so a link works once.
   * A person account is given no password by any of them but its own mailed reset.
   * @returns {Promise<{ ok: true, kind: string, userId: unknown, email: string } | { ok: false, status: number, code: string }>}
   */
  async function redeem({ token, password, name, signedInAs }) {
    const pending = await pendingType(token);
    if (pending === TYPES.verify) {
      return confirmAddress(token);
    }
    if (pending === TEAM_TYPE) {
      return teamInvites().redeem({ token, password, name });
    }
    /* A guest's link needs no company password door: the guest's own is the one it signs in by. */
    if (!passwordsOn() && pending !== GUEST_TYPE) {
      return failure(400, 'passwords_off');
    }
    if (pending === TYPES.invite && (await holdsPersonAccount(token))) {
      return takeIn(token, signedInAs);
    }
    if (!passwordOk(password)) {
      return failure(400, 'weak_password');
    }
    const query = claimable(token);
    const claimed = query
      ? await installationWork('sign-in', () => Token.findOneAndDelete(query).lean())
      : null;
    if (!claimed) {
      return failure(404, 'invalid_link');
    }
    const kind = kindOf(claimed);
    const email = claimed.email;
    const restore = async () => {
      try {
        await installationWork('sign-in', () => Token.create(claimed));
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
        const account = await installationWork('sign-in', () =>
          User.findOne({ email }, '_id role accessEndedAt guestExpiresAt').lean(),
        );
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
        const account = await installationWork('sign-in', () =>
          User.findOne({ email }, '_id role provider accessEndedAt').lean(),
        );
        /* A link that came by mail proves the address too. */
        const mailed = claimed.metadata?.get?.('mailed') ?? claimed.metadata?.mailed;
        if (
          !account ||
          account.accessEndedAt != null ||
          (account.provider ?? 'local') !== 'local' ||
          (isPerson(account) && mailed !== true)
        ) {
          return failure(404, 'invalid_link');
        }
        /* The cutoff retires every token issued before now, sessions or not: who changes a password may have been broken into. */
        await updateAccount(account._id, {
          password: hash,
          credentialsChangedAt: new Date(now()),
          ...(mailed === true ? { emailVerified: true } : {}),
        });
        await deleteAllUserSessions({ userId: account._id });
        /* Another reset link of theirs, mailed or handed over, is done with too. */
        await installationWork('sign-in', () => Token.deleteMany({ email, type: TYPES.reset }));
        logger.info(`[tenant/invites] reset link used for ${email}`);
        return { ok: true, kind, userId: account._id, email };
      }
      const role = rosterRoleOf(email);
      const earlier = await installationWork('sign-in', () =>
        User.findOne({ email }, '_id role accessEndedAt').lean(),
      );
      if (!role || (earlier && earlier.accessEndedAt == null && !isPerson(earlier))) {
        return failure(404, 'invalid_link');
      }
      /* The account was made while the link was being used: it is theirs, and no password is set on it. */
      if (isPerson(earlier)) {
        await restore();
        return failure(409, 'sign_in_to_accept');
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
        username: await freeUsername(User, email),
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
    const records = await installationWork('invitation-list', () =>
      Token.find({
        type: { $in: Object.values(TYPES) },
        expiresAt: { $gt: new Date(now()) },
      })
        .sort({ createdAt: -1 })
        .lean(),
    );
    const pending = records
      .filter((record) => mayManagePerson(actor, record.email).ok)
      .map((record) => ({
        email: record.email,
        kind: kindOf(record),
        role: record.metadata?.get?.('role') ?? record.metadata?.role ?? null,
        expiresAt: record.expiresAt,
      }));
    const listed = rosteredEmails();
    /* A listed person with a person account has none of the installation yet: what their row offers is the invite. */
    const accounts =
      listed.length > 0
        ? await installationWork('invitation-list', () =>
            User.find(
              { email: { $in: listed }, accessEndedAt: null, role: { $ne: SystemRoles.PERSON } },
              'email',
            ).lean(),
          )
        : [];
    return {
      ok: true,
      pending,
      accounts: accounts.map((account) => account.email),
      lifetimeHours: Object.fromEntries(
        MADE_BY_HAND.map((kind) => [kind, LIFETIME_SECONDS[kind] / 3600]),
      ),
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
    if (!MADE_BY_HAND.includes(kind) || !EMAIL.test(email)) {
      return failure(400, 'bad_request');
    }
    const allowed = mayManagePerson(actor, email);
    if (!allowed.ok) {
      return failure(403, allowed.reason);
    }
    await installationWork('invitation-list', () => Token.deleteMany({ email, type: TYPES[kind] }));
    if (
      kind === 'invite' &&
      !passwordsOn() &&
      !(await installationWork('invitation-list', () => User.exists({ email })))
    ) {
      await installationWork('invitation-list', () => Invited().deleteOne({ email }));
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
    const record = await installationWork('sign-in', () =>
      Invited().findOne({ email: address }).lean(),
    );
    if (!record) {
      return false;
    }
    return (
      record.expiresAt.getTime() > now() ||
      Boolean(await installationWork('sign-in', () => User.exists({ email: address })))
    );
  }

  /** Drops what lets an address in by an invitation: its pending links and, under company sign-in, its authorisation. Run when access is ended. */
  async function forget(rawEmail) {
    const email = normalizeEmail(rawEmail);
    await installationWork('invitation-list', () =>
      Token.deleteMany({ email, type: { $in: CLAIMABLE_TYPES } }),
    );
    await installationWork('invitation-list', () => Invited().deleteOne({ email }));
  }

  /**
   * A person taken out of every role takes their pending invite with them: left there, it would open again if the address were listed anew before its days ran
   * out. The company sign-in authorisation goes too, for an address that has no account. Run when who holds which role changes (`watchRemovals`).
   */
  async function forgetUnlisted() {
    /* With no roles to read, everyone would look removed. */
    if (!tenantActive() || tenantAccess() === null) {
      return;
    }
    const pending = [
      ...(await installationWork('invitation-list', () =>
        Token.find({ type: TYPES.invite }, 'email').lean(),
      )),
      ...(await installationWork('invitation-list', () => Invited().find({}, 'email').lean())),
    ];
    for (const email of new Set(pending.map((record) => record.email))) {
      if (rosterRoleOf(email) !== null) {
        continue;
      }
      await installationWork('invitation-list', () =>
        Token.deleteMany({ email, type: TYPES.invite }),
      );
      if (!(await installationWork('invitation-list', () => User.exists({ email })))) {
        await installationWork('invitation-list', () => Invited().deleteOne({ email }));
      }
    }
  }

  return {
    mint,
    mintOwn,
    mintGuest,
    inspect,
    redeem,
    list,
    revoke,
    forget,
    forgetUnlisted,
    isInvitedAddress,
  };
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

/**
 * Drops the invites of people no role lists whenever a tenant's roles are read anew: as this head starts (a removal restarts it) and as they change under it.
 * @returns {() => void} stops watching
 */
function watchRemovals(invites = defaultInvites) {
  return require('./tenantSettings').onChange(({ tenantId }) => {
    runInTenant(tenantId, async () => invites().forgetUnlisted()).catch((error) =>
      logger.error(
        `[tenant/invites] the links of removed people were not dropped: ${error?.message ?? error}`,
      ),
    );
  });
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
  passwordsOn,
  passwordOk,
  freeUsername,
  createInvites,
  defaultInvites,
  isInvitedAddress,
  watchRemovals,
};
