/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Ending a person's access").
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
 *   4. the chats they shared are unshared: their shared links and the grants on them are deleted, so nobody keeps reading what a person
 *      without access shared (a link is also refused at every view while its owner's access has ended). The grants on their projects
 *      stay, and open nothing while their access is ended: they say what was shared, which decides what an erasure passes on;
 *   5. their pending invite or reset link and their company sign-in authorisation are dropped;
 *   6. the access of every app they let in is ended and recorded (`outside/access.js`);
 *   7. what a host service still runs for them is stopped (the workspace service's open desktops).
 *
 * Their records (conversations, voices, browser profiles, memory) stay where they are, for the owner to reassign. The tenant file (the
 * rosters and the inbox senders) is changed by the Settings service, which the route asks next, so the change has a History entry that names
 * who made it. Every step is idempotent: running it again after a step failed finishes the job and keeps the first time and the first actor.
 */
const { logger } = require('@librechat/data-schemas');
const { tenantActive, mayManagePerson, isListedAddress } = require('./tenantAccess');
const { isPerson } = require('./guestRole');

const { retireCredentials: retire } = require('./retireCredentials');

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const failure = (status, code) => ({ ok: false, status, code });
const SERVICE_TIMEOUT_MS = 60_000;

/**
 * Tells each host service that has something of the person's running that their access has ended (`accessEnded` of `TENANT_ERASURE`, which
 * the render writes from `src/erasure/registry.mjs`), with the identity only the head signs for erasing. Nothing of theirs is erased.
 */
async function tellAccessEnded(
  { userId, email, tenantId, outside },
  env = process.env,
  send = fetch,
) {
  const urls = env.TENANT_ERASURE ? (JSON.parse(env.TENANT_ERASURE).accessEnded ?? []) : [];
  for (const url of urls) {
    const { erasureHeaders } = require('./tenantIdentity');
    const headers = erasureHeaders({ userId, email, tenantId, outside }, { env });
    if (!headers) {
      throw new Error('no identity could be signed');
    }
    const response = await send(url, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`${url} answered ${response.status}`);
    }
  }
}

/**
 * @param {{
 *   User: import('mongoose').Model<any>,
 *   Session: import('mongoose').Model<any>,
 *   Passkey: import('mongoose').Model<any>,
 *   methods: { updateUser: Function, awaitAuthUserDocEviction: (userId: string) => Promise<void> },
 *   revokeMachines: (userId: unknown) => Promise<number>,
 *   forgetInvites: (email: string) => Promise<void>,
 *   markAddress?: Function, closeConnections?: Function, abortGenerations?: Function, forgetPushState?: Function, pauseSchedules?: Function, deleteApiKeys?: Function,
 *   deleteSharedLinks?: Function, deleteToolLists?: Function, stopRunning?: Function,
 *   now?: () => number,
 * }} deps
 */
function createEndAccess(deps) {
  const { User, Session, Passkey, methods, revokeMachines, forgetInvites } = deps;
  for (const optional of [
    'markAddress',
    'closeConnections',
    'abortGenerations',
    'forgetPushState',
    'pauseSchedules',
    'deleteApiKeys',
    'deleteSharedLinks',
    'deleteToolLists',
    'endOutsideAccess',
    'tellEnded',
    'stopRunning',
  ]) {
    deps[optional] ??= async () => undefined;
  }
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
    const account = await User.findOne({ email }, '_id role accessEndedAt tenantId').lean();
    if (!account && !isListedAddress(email)) {
      return failure(409, 'not_listed');
    }
    const by = String(actor?.id ?? actor?._id ?? '');
    const ended = await lockOut({ account, email, by });
    /* Told once, the first time, to someone who had an account. Mail that fails or hangs holds nothing here. */
    if (ended.ok && account && account.accessEndedAt == null) {
      void deps.tellEnded(email);
    }
    return ended;
  }

  /**
   * The ending itself, for whoever already decided it may happen (`end`, and the erasure of a person, `tenantErasure.js`). `devices`
   * is how many push subscriptions it removed.
   * @param {{ account: { _id: unknown, accessEndedAt?: Date, tenantId?: string } | null, email: string, by: string }} args
   */
  async function lockOut({ account, email, by }) {
    // The mark first: from here the person is locked out, whatever else fails.
    let userId = null;
    let stampedAt;
    if (account) {
      userId = String(account._id);
      stampedAt = new Date(now());
      /** The first end keeps its time and its actor: a second run only finishes what the first did not. */
      const update =
        account.accessEndedAt == null
          ? { accessEndedAt: stampedAt, accessEndedBy: by, credentialsChangedAt: stampedAt }
          : { credentialsChangedAt: stampedAt };
      const updated = await methods.updateUser(userId, update, {}, { preserveExpiresAt: true });
      if (!updated) {
        return failure(404, 'not_found');
      }
    } else {
      // A listed person with no account yet: the address is marked, so their first company sign-in is refused.
      await deps.markAddress(email, by);
    }

    // Everything after the mark runs whatever one step does; the steps that failed are named, and asking again repeats them all.
    const failures = [];
    let machines = 0;
    let devices = 0;
    const step = async (name, run) => {
      try {
        return await run();
      } catch (error) {
        failures.push(name);
        logger.error(`[tenant/end-access] ${name} failed for ${email}: ${error?.message ?? error}`);
        return undefined;
      }
    };
    if (userId !== null) {
      /* Their other roles go with their access, so a role given back later is not the sum again until the sync says so. */
      await step('extraRoles', () =>
        User.updateOne({ _id: account._id }, { $unset: { extraRoles: '', extraRolesFor: '' } }),
      );
      await step('retire', () => retire({ Session, Passkey, methods }, userId, stampedAt));
      machines = (await step('machines', () => revokeMachines(account._id))) ?? 0;
      await step('connections', () => deps.closeConnections(userId));
      await step('generations', () => deps.abortGenerations(userId, account.tenantId));
      await step('running', () =>
        deps.stopRunning({
          userId,
          email,
          tenantId: account.tenantId,
          ...(isPerson(account) ? { outside: true } : {}),
        }),
      );
      devices = (await step('push', () => deps.forgetPushState(userId))) ?? 0;
      await step('schedules', () => deps.pauseSchedules(account._id));
      await step('apiKeys', () => deps.deleteApiKeys(account._id));
      await step('outside', () => deps.endOutsideAccess(userId));
      await step('sharedLinks', () => deps.deleteSharedLinks(userId));
      await step('toolLists', () => deps.deleteToolLists(userId));
    }
    await step('invites', () => forgetInvites(email));
    logger.info(`[tenant/end-access] access of ${email} ended by ${by}`);
    return { ok: true, email, userId, machines, devices, failures };
  }

  return { end, lockOut };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultEndAccess() {
  if (!shared) {
    const models = require('~/models');
    const { User, Session, Passkey, Schedule, AgentApiKey } = require('~/db/models');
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
      tellEnded: (email) => require('./tenantAccountMail').defaultAccountMail().ended(email),
      markAddress: require('./endedAddresses').markAddress,
      closeConnections: (userId) => require('./liveConnections').closeUser(userId),
      abortGenerations: async (userId, tenantId) => {
        const { GenerationJobManager } = require('@librechat/api');
        for (const id of await GenerationJobManager.getActiveJobIdsForUser(userId, tenantId)) {
          await GenerationJobManager.abortJob(id);
        }
      },
      forgetPushState: (userId) => require('../routes/tenant').forgetUserPushState(userId),
      pauseSchedules: (userId) =>
        Schedule.updateMany({ user: userId }, { $set: { enabled: false } }),
      deleteApiKeys: (userId) => AgentApiKey.deleteMany({ userId }),
      endOutsideAccess: (userId) => require('./outside/access').endForUser(userId, 'person_ended'),
      deleteToolLists: (userId) => models.deleteMCPLastToolLists(userId),
      stopRunning: (person) => tellAccessEnded(person),
      deleteSharedLinks: (userId) =>
        require('@librechat/api').deleteAllSharedLinksWithCleanup(String(userId), {
          awaitCleanup: true,
        }),
    });
  }
  return shared;
}

module.exports = { createEndAccess, defaultEndAccess, tellAccessEnded };
