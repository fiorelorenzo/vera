/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * Whether Vera's own rounds run for a person, on which model, how often, and why not. Everything is read at the moment it is
 * asked, so a change in Settings applies to the next check: the installation's switch and frequency and the model (the
 * `initiative` job, which no person chooses) from the Settings service, the person's own switch from their user record
 * (`personalization.initiative`, on unless they turned it off).
 */
const { accountPrefixes } = require('@librechat/api');
const db = require('~/models');
const { resolveRef } = require('~/server/services/tenantModel');
const { fetchInitiative, fetchJobModel } = require('~/server/services/tenantChoices');

/** The person's own switch: on until they turn it off. */
async function personWants(userId) {
  const found = await db.getUserById(userId, 'personalization.initiative');
  return found?.personalization?.initiative !== false;
}

/**
 * The account a round on `ref` spends: null for a model on a key, and `false` when no plan account of the person may be spent
 * by background work now (the Settings service's route, asked as background).
 * @returns {Promise<string | null | false>}
 */
async function accountOf(user, ref) {
  const target = resolveRef(ref);
  if (target?.providerKind !== 'subscription') {
    return null;
  }
  const prefixes = await accountPrefixes({
    service: target.service ?? '',
    model: target.modelId,
    uid: String(user.id ?? user._id),
    email: String(user.email ?? ''),
    account: target.account ?? undefined,
    background: true,
  }).catch(() => null);
  return prefixes?.[0] ?? false;
}

/**
 * A round is background work, so its model is asked as such: while the plan that would pay is above 80% of a window the answer
 * is `window`, with the reset when it is known.
 *
 * @param {{ id?: string, _id?: unknown, email?: string }} user the person, as the host services know them
 * @returns {Promise<
 *   | { runs: true, ref: string, account: string | null, everyMinutes: number }
 *   | { runs: false, reason: string, resetsAt?: string, everyMinutes?: number }
 * >} `reason`: `unavailable` (the Settings service cannot be asked), `off` (for the installation), `person_off`, or why no
 * model of theirs runs it (`no_model`, `no_capable_model`, `account_unavailable`, `proxy_unreachable`, `window`)
 */
async function initiativeFor(user) {
  const installation = await fetchInitiative(user);
  if (installation == null) {
    return { runs: false, reason: 'unavailable' };
  }
  const { on, everyMinutes } = installation;
  if (!on) {
    return { runs: false, reason: 'off', everyMinutes };
  }
  if (!(await personWants(String(user.id ?? user._id)))) {
    return { runs: false, reason: 'person_off', everyMinutes };
  }
  const model = await fetchJobModel(user, 'initiative', { background: true });
  if (model?.ref == null) {
    const resetsAt = model?.resetsAt ? { resetsAt: model.resetsAt } : {};
    return { runs: false, reason: model?.reason ?? 'unavailable', ...resetsAt, everyMinutes };
  }
  const account = await accountOf(user, model.ref);
  if (account === false) {
    return { runs: false, reason: 'window', everyMinutes };
  }
  return { runs: true, ref: model.ref, account, everyMinutes };
}

module.exports = { initiativeFor, personWants };
