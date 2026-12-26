/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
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
  const model = await fetchJobModel(user, 'initiative', { background: true, route: true });
  if (model?.ref == null) {
    const resetsAt = model?.resetsAt ? { resetsAt: model.resetsAt } : {};
    return { runs: false, reason: model?.reason ?? 'unavailable', ...resetsAt, everyMinutes };
  }
  /** A model on a plan comes with the accounts background work may spend; one on a key names none. */
  const account = model.route?.accounts?.[0]?.prefix ?? null;
  if (model.route && account == null) {
    return {
      runs: false,
      reason: model.route.waiting ? 'window' : 'account_unavailable',
      ...(model.route.waiting?.resetsAt ? { resetsAt: model.route.waiting.resetsAt } : {}),
      everyMinutes,
    };
  }
  return { runs: true, ref: model.ref, account, everyMinutes };
}

const AVAILABLE_MS = 60_000;
let available = null;

/**
 * Whether the installation has the rounds on. The same for everyone and asked at every page load and quick prompts read, so an
 * answer is kept for a minute; none while it cannot be told.
 */
async function initiativeAvailable(user, now = Date.now()) {
  if (available == null || now - available.at >= AVAILABLE_MS) {
    const installation = await fetchInitiative(user);
    if (installation == null) {
      return false;
    }
    available = { at: now, on: installation.on };
  }
  return available.on;
}

/** Whether Vera's rounds are on for this person: the installation has them on and the person did not switch theirs off. */
async function initiativeOn(user) {
  return (await initiativeAvailable(user)) && (await personWants(String(user.id ?? user._id)));
}

module.exports = { initiativeAvailable, initiativeFor, initiativeOn, personWants };
