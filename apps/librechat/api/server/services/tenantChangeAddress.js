/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's address changes").
 *
 * What the head does when an administrator changes a person's address (`routes/tenantPeople.js`, `POST /change-address`). The tenant file keys a person's role and
 * everything that is theirs by their email address (`roles[].members`, the owners of voices and servers, the inbox sender that routes pushes to them), and the head
 * takes a new address from the provider at the next sign-in, so an address changed at the provider alone leaves the person a member who has lost what was theirs.
 * Changing the address is one operation in three steps, in this order:
 *
 *   1. the Settings service is asked to judge it without writing (`settings.changeAddress` with `dryRun`): it refuses an address the file already names or one it does not
 *      list, and answers the head accounts the file ties to the person;
 *   2. the head gives the person's account the new address. This comes before the file moves because the apply that follows the file's change syncs the roles, which it looks
 *      up by address: an account still under the old one would be demoted there, an administrator's included;
 *   3. the Settings service rewrites every slot of the file that holds the old address, as one audited change under its lock. When it refuses now (the file moved between
 *      the two asks), the account gets its old address back.
 *
 * Where mail is configured, the new address is then mailed a link to confirm that mail reaches it, and the owner's own address is the owner's to change: whoever
 * held it could ask for a password link there and sign in as the owner.
 *
 * Before any of it: `users.manage`, the owner's address only by an administrator, anyone else's only by someone who holds as much, and an address another account
 * already holds is refused (two accounts, one of them the person's, is a conflict no rename can settle). Asking again after a failure finishes the job: with the file already
 * moved the judgement says `unchanged`, and the head renames the account only when the file ties that very account to the person, so a repeat can never hand a role to a
 * stranger. An account the provider already renamed (the head took the new address at a sign-in) needs nothing from the head: the file is all that was left. What proves that
 * account is theirs: the file ties it to them, or an earlier attempt of this operation renamed it (`pending`, kept until the file has moved), or the administrator confirms
 * that very account (`confirmAccount`) after being shown whose it is. Any other account holding the new address is refused.
 */
const { logger } = require('@librechat/data-schemas');
const mongoose = require('mongoose');
const { tenantSchema } = require('./tenantScope');
const { tenantAccess, tenantActive, accessOf, can, mayManagePerson } = require('./tenantAccess');
const { isPerson } = require('./guestRole');

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
/** How long a rename an attempt began is honoured by a retry. */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const failure = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });

/**
 * The rename an attempt made and has not finished (the file has not moved yet): `{ userId, from, to, by, at }`, one per account. A retry after a timeout finds its own
 * account holding the new address and is let through by it. Kept beside the account, not on it, so the user schema of the fork stays as upstream has it.
 */
function pendingStore() {
  const Model =
    mongoose.models.TenantAddressChange ??
    mongoose.model(
      'TenantAddressChange',
      tenantSchema({
        userId: { type: String, required: true, unique: true },
        from: { type: String, required: true },
        to: { type: String, required: true },
        by: { type: String },
        // Expires a day after it was written, the same time a retry honours it for; the code checks the age as well, since the sweep is not instant.
        at: { type: Date, default: Date.now, expires: 24 * 60 * 60 },
      }),
    );
  return {
    find: (userId) => Model.findOne({ userId: String(userId) }).lean(),
    set: (record) =>
      Model.updateOne(
        { userId: String(record.userId) },
        { $set: { ...record, at: new Date() } },
        { upsert: true },
      ),
    clear: (userId) => Model.deleteOne({ userId: String(userId) }),
  };
}

/**
 * @param {{
 *   User: import('mongoose').Model<any>,
 *   methods: { updateUser: Function },
 *   askSettings: (request: { actor: object, email: string, newEmail: string, dryRun?: boolean, vouched?: boolean }) => Promise<{ ok: true, data: { unchanged?: boolean, userIds?: string[], job?: object } } | { ok: false, status: number, code?: string }>,
 *   forgetInvites: (email: string) => Promise<void>,
 *   renamePushState?: (userId: string, email: string) => void,
 *   pending?: ReturnType<typeof pendingStore>,
 *   mailsLinks?: () => boolean,
 *   verifyAddress?: (email: string) => Promise<unknown>,
 * }} deps
 */
function createChangeAddress(deps) {
  const { User, methods, askSettings, forgetInvites } = deps;
  const mailsLinks = deps.mailsLinks ?? (() => false);
  const pending = deps.pending ?? pendingStore();

  /**
   * Changes `email` to `newEmail`, or with `dryRun` only judges the change as it would and answers `{ ok: true, dryRun: true, ... }` having changed nothing.
   * @returns {Promise<{ ok: true, email: string, from: string, userId: string | null, renamed: boolean, settings: object } | { ok: false, status: number, code: string }>}
   */
  async function change({
    actor,
    email: rawFrom,
    newEmail: rawTo,
    confirmAccount,
    dryRun = false,
  }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    const from = normalizeEmail(rawFrom);
    const to = normalizeEmail(rawTo);
    if (!EMAIL.test(from) || !EMAIL.test(to)) {
      return failure(400, 'bad_email');
    }
    if (from === to) {
      return failure(422, 'same_address');
    }
    // The head keeps no audit trail of its own: a refusal of its own is also put to the Settings service as a dry run, which refuses it the same way and records it.
    const denied = async (status, code) => {
      await askSettings({ actor, email: from, newEmail: to, dryRun: true }).catch(() => undefined);
      return failure(status, code);
    };
    if (!can(actor, 'users.manage')) {
      return denied(403, 'forbidden');
    }
    // The owner is who `mayManagePerson` refuses for a link; changing the owner's address is an administrator's.
    const owner = normalizeEmail(tenantAccess()?.owner);
    if (from === owner) {
      if (accessOf(actor).kind !== 'admin') {
        return denied(403, 'owner');
      }
      if (mailsLinks() && normalizeEmail(actor?.email) !== owner) {
        return denied(403, 'owner_only');
      }
    } else {
      const allowed = mayManagePerson(actor, from);
      if (!allowed.ok) {
        return denied(403, allowed.reason);
      }
    }
    const { isErasingAddress } = require('./tenantErasure');
    if ((await isErasingAddress(from)) || (await isErasingAddress(to))) {
      return failure(409, 'erasing');
    }
    const [account, taken] = await Promise.all([
      User.findOne({ email: from }, '_id role').lean(),
      User.findOne({ email: to }, '_id role name accessEndedAt').lean(),
    ]);
    /* A person account's address is their own to change: whoever moves it receives their password links. Nor is a role handed to one by hand. */
    if (isPerson(account) || isPerson(taken)) {
      return denied(403, 'person_account');
    }
    if (account && taken) {
      return failure(409, 'taken');
    }

    // The first look only reads: which accounts the file ties to the person, and whether it has moved. It is sent as vouched, since it decides nothing; the judgement that
    // counts comes below, with the flag the head can stand behind.
    const judged = await askSettings({
      actor,
      email: from,
      newEmail: to,
      dryRun: true,
      vouched: true,
    });
    if (!judged.ok) {
      return failure(judged.status, judged.code ?? 'settings_failed');
    }
    const tied = (judged.data.userIds ?? []).map(String);
    const person = account ?? taken;
    const userId = person ? String(person._id) : null;
    // An account that already holds the new address while the person has none is theirs when the file ties it to them (the provider renamed it), when an earlier attempt of
    // this operation renamed it (a record younger than a day, for this very pair of addresses), or when the administrator confirms it after being shown whose it is. Any other is
    // refused, with who it is so the page can ask, and one whose access ended never is: nothing hands a person's role to it.
    let resumed = false;
    if (!account && taken) {
      const record = await pending.find(userId);
      resumed =
        record != null &&
        record.from === from &&
        record.to === to &&
        Date.now() - new Date(record.at).getTime() < PENDING_TTL_MS;
      if (!resumed && !tied.includes(userId)) {
        if (taken.accessEndedAt != null) {
          return failure(409, 'ended');
        }
        if (String(confirmAccount ?? '') !== userId) {
          return failure(409, 'taken', { account: { id: userId, name: taken.name ?? '' } });
        }
      }
    }
    const rename = account != null && (judged.data.unchanged !== true || tied.includes(userId));
    // The head stands behind the move when the account at the old address exists and is renamed, or the file ties the account holding the new one to the person, or an earlier
    // attempt renamed it. Anything else (a person with no account yet, an account confirmed by hand) is judged by the Settings service as unvouched: it asks for more than
    // `users.manage` when the person owns voices, servers or keys, and fails closed when told nothing.
    const vouched = rename || resumed || (taken != null && tied.includes(userId));
    if (!vouched) {
      const judgedAgain = await askSettings({ actor, email: from, newEmail: to, dryRun: true });
      if (!judgedAgain.ok) {
        return failure(judgedAgain.status, judgedAgain.code ?? 'settings_failed');
      }
    }
    // A dry run is every judgement above, the head's and the Settings service's, and then stops: the page draws its last step from it, so a refusal shows before the click
    // that would apply the change. Nothing is renamed, recorded or written.
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        email: to,
        from,
        userId,
        renamed: rename,
        settings: { unchanged: judged.data.unchanged === true },
      };
    }
    if (rename) {
      /** Who had which address, so an erasure never matches one that was somebody else's (`tenantErasureRecords.js`). */
      const { rememberAddress } = require('./tenantErasureRecords');
      await rememberAddress(userId, from);
      await rememberAddress(userId, to);
      try {
        await pending.set({ userId, from, to, by: String(actor?.id ?? actor?._id ?? '') });
        await methods.updateUser(userId, { email: to }, {}, { preserveExpiresAt: true });
      } catch (error) {
        logger.error(
          `[tenant/change-address] the account of ${from} was not renamed: ${error?.message ?? error}`,
        );
        await pending.clear(userId).catch(() => undefined);
        return failure(500, 'account_not_renamed');
      }
    }

    const asked = await askSettings({
      actor,
      email: from,
      newEmail: to,
      ...(vouched ? { vouched: true } : {}),
    });
    if (!asked.ok) {
      // Only a refusal that carries a code (a 4xx the service chose to give) proves nothing was changed. A network error, a timeout or a 5xx may have come after the commit:
      // the account stays on the new address, which is where the file is or will be, the pending record says whose it is on the next attempt, and asking again settles it.
      const definitive =
        asked.status >= 400 && asked.status < 500 && typeof asked.code === 'string';
      // An account an earlier attempt moved is given back on a definitive refusal as much as one this attempt moved.
      if ((rename || resumed) && definitive) {
        try {
          await methods.updateUser(userId, { email: from }, {}, { preserveExpiresAt: true });
          await pending.clear(userId);
        } catch (error) {
          // The account is under the new address and the file under the old: asking again moves the file, which is also what the doctor's `people-addresses` row reports.
          logger.error(
            `[tenant/change-address] the account of ${from} was not given its address back: ${error?.message ?? error}`,
          );
          return failure(asked.status, 'account_not_restored');
        }
      }
      return failure(asked.status, asked.code ?? 'settings_unreachable');
    }
    const settings = asked.data;
    // The file has moved: nothing is pending any more.
    if (userId) {
      await pending.clear(userId).catch(() => undefined);
    }

    // Their devices are recorded under the address they subscribed with.
    if (userId) {
      try {
        deps.renamePushState?.(userId, to);
      } catch (error) {
        logger.error(
          `[tenant/change-address] the devices of ${from} were not renamed: ${error?.message ?? error}`,
        );
      }
    }

    // A link made for the old address would make a second account under it.
    try {
      await forgetInvites(from);
    } catch (error) {
      logger.error(
        `[tenant/change-address] the invite of ${from} was not dropped: ${error?.message ?? error}`,
      );
    }
    logger.info(
      `[tenant/change-address] ${from} is now ${to} (asked by ${String(actor?.id ?? actor?._id ?? '')})`,
    );
    if (userId && deps.verifyAddress) {
      void deps.verifyAddress(to);
    }
    return { ok: true, email: to, from, userId, renamed: rename, settings };
  }

  return { change };
}

/** The head's own instance, with the model and the invites bound on use so requiring this file touches no database. `askSettings` is the route's call to the Settings service. */
function defaultChangeAddress(askSettings) {
  const models = require('~/models');
  const { User } = require('~/db/models');
  const { defaultInvites } = require('./tenantInvites');
  return createChangeAddress({
    User,
    methods: { updateUser: (...args) => models.updateUser(...args) },
    askSettings,
    forgetInvites: (email) => defaultInvites().forget(email),
    renamePushState: (userId, email) =>
      require('../routes/tenant').renameUserPushState(userId, email),
    mailsLinks: () => require('./tenantMail').mailOn(),
    verifyAddress: (email) =>
      require('./tenantAccountMail').defaultAccountMail().verifyAddress(email),
  });
}

module.exports = { createChangeAddress, defaultChangeAddress, pendingStore };
