/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * Whether Vera's own rounds run for a person, on which model, how often, and why not. Everything is read at the moment it is
 * asked, so a change in Settings applies to the next check: the installation's switch and frequency and the model (the
 * `initiative` job, which no person chooses) from the Settings service, the person's own switch from their user record
 * (`personalization.initiative`, on unless they turned it off).
 */
const db = require('~/models');
const { fetchInitiative, fetchJobModel } = require('~/server/services/tenantChoices');

/** The person's own switch: on until they turn it off. */
async function personWants(userId) {
  const found = await db.getUserById(userId, 'personalization.initiative');
  return found?.personalization?.initiative !== false;
}

/**
 * @param {{ id?: string, _id?: unknown, email?: string }} user the person, as the host services know them
 * @returns {Promise<
 *   | { runs: true, ref: string, everyMinutes: number }
 *   | { runs: false, reason: string, everyMinutes?: number }
 * >} `reason`: `unavailable` (the Settings service cannot be asked), `off` (for the installation), `person_off`, or why no
 * model of theirs runs it (`no_model`, `no_capable_model`, `account_unavailable`, `proxy_unreachable`)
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
  const model = await fetchJobModel(user, 'initiative');
  if (model?.ref == null) {
    return { runs: false, reason: model?.reason ?? 'unavailable', everyMinutes };
  }
  return { runs: true, ref: model.ref, everyMinutes };
}

module.exports = { initiativeFor, personWants };
