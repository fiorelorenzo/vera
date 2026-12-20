/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Ending a person's access").
 *
 * What the head does when an administrator ends a person's access (`routes/tenantPeople.js`, `POST /end-access`). Taking an address out
 * of every role is not that: the person falls to the built-in member role and keeps a session for as long as a refresh token lives. Ending
 * access is, in this order:
 *
 *   1. the account is marked (`accessEndedAt`, `accessEndedBy`) and its credential cutoff re-dated in one write, so the very next request of
 *      a tab that is open is refused, and no sign-in kind lets the person in again: password, company sign-in and an invite link all stop at
 *      the mark (`accessEnded.js`) until an administrator adds the person again (`tenantInvites.js` clears it);
 *   2. what the old credentials made is retired with the one sequence a password reset uses (`retireCredentials.js`): passkeys, refresh
 *      sessions, the re-dated cutoff, the cached document;
 *   3. the person's machines stop answering (a machine key reaches the person's memory, skills and secrets with no session);
 *   4. their pending invite or reset link and their company sign-in authorisation are dropped.
 *
 * Their records (conversations, voices, browser profiles, memory) stay where they are, for the owner to reassign. The tenant file (the
 * rosters and the inbox senders) is changed by the Settings service, which the route asks next, so the change has a History entry that names
 * who made it. Every step is idempotent: running it again after a step failed finishes the job and keeps the first time and the first actor.
 */
const { logger } = require('@librechat/data-schemas');
const { tenantActive, mayManagePerson, rosterRoleOf } = require('./tenantAccess');
const { retireCredentials: retire } = require('./retireCredentials');

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const failure = (status, code) => ({ ok: false, status, code });

/**
 * @param {{
 *   User: import('mongoose').Model<any>,
 *   Session: import('mongoose').Model<any>,
 *   Passkey: import('mongoose').Model<any>,
 *   methods: { updateUser: Function, awaitAuthUserDocEviction: (userId: string) => Promise<void> },
 *   revokeMachines: (userId: unknown) => Promise<number>,
 *   forgetInvites: (email: string) => Promise<void>,
 *   now?: () => number,
 * }} deps
 */
function createEndAccess(deps) {
  const { User, Session, Passkey, methods, revokeMachines, forgetInvites } = deps;
  const now = deps.now ?? Date.now;

  /**
   * Ends `email`'s access. Refused for the owner, for the actor themselves, for someone the actor may not manage, and for an address no role lists
   * (nothing to end: an address that is not a person of this installation).
   * @returns {Promise<{ ok: true, email: string, userId: string | null, machines: number } | { ok: false, status: number, code: string }>}
   */
  async function end({ actor, email: rawEmail }) {
    if (!tenantActive()) {
      return failure(404, 'not_found');
    }
    const email = normalizeEmail(rawEmail);
    if (!EMAIL.test(email)) {
      return failure(400, 'bad_email');
    }
    const allowed = mayManagePerson(actor, email);
    if (!allowed.ok) {
      return failure(403, allowed.reason);
    }
    if (email === normalizeEmail(actor?.email)) {
      return failure(403, 'self');
    }
    if (rosterRoleOf(email) === null) {
      return failure(409, 'not_listed');
    }

    const account = await User.findOne({ email }, '_id accessEndedAt').lean();
    let machines = 0;
    if (account) {
      const userId = String(account._id);
      const stampedAt = new Date(now());
      /** The first end keeps its time and its actor: a second run only finishes what the first did not. */
      const update =
        account.accessEndedAt == null
          ? {
              accessEndedAt: stampedAt,
              accessEndedBy: String(actor?.id ?? actor?._id ?? ''),
              credentialsChangedAt: stampedAt,
            }
          : { credentialsChangedAt: stampedAt };
      const updated = await methods.updateUser(userId, update, {}, { preserveExpiresAt: true });
      if (!updated) {
        return failure(404, 'not_found');
      }
      await retire({ Session, Passkey, methods }, userId, update.credentialsChangedAt);
      machines = await revokeMachines(account._id);
    }
    await forgetInvites(email);
    logger.info(
      `[tenant/end-access] access of ${email} ended by ${String(actor?.id ?? actor?._id ?? '')}`,
    );
    return { ok: true, email, userId: account ? String(account._id) : null, machines };
  }

  return { end };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultEndAccess() {
  if (!shared) {
    const models = require('~/models');
    const { User, Session, Passkey } = require('~/db/models');
    const { revokeAllMachines } = require('./machines');
    const { defaultInvites } = require('./tenantInvites');
    shared = createEndAccess({
      User,
      Session,
      Passkey,
      methods: {
        updateUser: (...args) => models.updateUser(...args),
        awaitAuthUserDocEviction: (userId) => models.awaitAuthUserDocEviction(userId),
      },
      revokeMachines: revokeAllMachines,
      forgetInvites: (email) => defaultInvites().forget(email),
    });
  }
  return shared;
}

module.exports = { createEndAccess, defaultEndAccess };
