/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("A person's address changes").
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
 * Before any of it: `users.manage`, the owner's address only by an administrator, anyone else's only by someone who holds as much, and an address another account
 * already holds is refused (two accounts, one of them the person's, is a conflict no rename can settle). Asking again after a failure finishes the job: with the file already
 * moved the judgement says `unchanged`, and the head renames the account only when the file ties that very account to the person, so a repeat can never hand a role to a
 * stranger. An account the provider already renamed (the head took the new address at a sign-in) needs nothing from the head: the file is all that was left.
 */
const { logger } = require('@librechat/data-schemas');
const { tenantAccess, tenantActive, accessOf, can, mayManagePerson } = require('./tenantAccess');

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const failure = (status, code) => ({ ok: false, status, code });

/**
 * @param {{
 *   User: import('mongoose').Model<any>,
 *   methods: { updateUser: Function },
 *   askSettings: (request: { actor: object, email: string, newEmail: string, dryRun?: boolean }) => Promise<{ ok: true, data: { unchanged?: boolean, userIds?: string[], job?: object } } | { ok: false, status: number, code?: string }>,
 *   forgetInvites: (email: string) => Promise<void>,
 * }} deps
 */
function createChangeAddress(deps) {
  const { User, methods, askSettings, forgetInvites } = deps;

  /**
   * Changes `email` to `newEmail`.
   * @returns {Promise<{ ok: true, email: string, from: string, userId: string | null, renamed: boolean, settings: object } | { ok: false, status: number, code: string }>}
   */
  async function change({ actor, email: rawFrom, newEmail: rawTo }) {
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
    if (!can(actor, 'users.manage')) {
      return failure(403, 'forbidden');
    }
    // The owner is who `mayManagePerson` refuses for a link; changing the owner's address is an administrator's.
    const owner = normalizeEmail(tenantAccess()?.owner);
    if (from === owner) {
      if (accessOf(actor).kind !== 'admin') {
        return failure(403, 'owner');
      }
    } else {
      const allowed = mayManagePerson(actor, from);
      if (!allowed.ok) {
        return failure(403, allowed.reason);
      }
    }
    const [account, taken] = await Promise.all([
      User.findOne({ email: from }, '_id').lean(),
      User.findOne({ email: to }, '_id').lean(),
    ]);
    if (account && taken) {
      return failure(409, 'taken');
    }

    const judged = await askSettings({ actor, email: from, newEmail: to, dryRun: true });
    if (!judged.ok) {
      return failure(judged.status, judged.code ?? 'settings_failed');
    }
    const tied = (judged.data.userIds ?? []).map(String);
    // An account that already holds the new address while the person has none is theirs only when the file ties that very account to them (the provider renamed it);
    // any other account holding it is someone else's.
    if (!account && taken && !tied.includes(String(taken._id))) {
      return failure(409, 'taken');
    }
    const person = account ?? taken;
    const userId = person ? String(person._id) : null;
    const rename = account != null && (judged.data.unchanged !== true || tied.includes(userId));
    if (rename) {
      try {
        await methods.updateUser(userId, { email: to }, {}, { preserveExpiresAt: true });
      } catch (error) {
        logger.error(
          `[tenant/change-address] the account of ${from} was not renamed: ${error?.message ?? error}`,
        );
        return failure(500, 'account_not_renamed');
      }
    }

    const asked = await askSettings({ actor, email: from, newEmail: to });
    if (!asked.ok) {
      // Only a refusal that carries a code (a 4xx the service chose to give) proves nothing was changed. A network error, a timeout or a 5xx may have come after the commit:
      // the account stays on the new address, which is where the file is or will be, and asking again settles it.
      const definitive =
        asked.status >= 400 && asked.status < 500 && typeof asked.code === 'string';
      if (rename && definitive) {
        try {
          await methods.updateUser(userId, { email: from }, {}, { preserveExpiresAt: true });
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
  });
}

module.exports = { createChangeAddress, defaultChangeAddress };
