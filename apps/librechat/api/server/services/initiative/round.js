/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * One round of one voice for one person: the seam the round's work plugs into. Today it does no work: it only records that
 * it was asked, so no model is called and nothing is spent.
 */
const db = require('~/models');

/**
 * @param {object} round
 * @param {{ id: string, email?: string, role?: string }} round.person
 * @param {string} round.voice the voice (the model spec's name): the round may use that voice's mounts and memory, no other
 * @param {'new' | 'day'} round.reason something new was found, or the person's day started
 * @param {Array<{ kind: 'mail' | 'calendar' | 'tracker' | 'chats', count: number }>} round.news how many new items each kind of
 * source had, empty for `day`; what they are is for the round to read, since the check keeps no word of them
 * @param {string} round.ref the model, `<provider id>/<model id>[#<account id>]`
 * @param {string | null} round.account the plan account's prefix to spend (as background work), null for a model on a key;
 * whoever calls a model books it in the ledger with `context: 'initiative'`
 * @param {Date} round.at
 * @returns {Promise<void>}
 */
async function runRound({ person, voice, reason, news, at }) {
  await db.addInitiativeRound(person.id, { voice, reason, news, at });
}

module.exports = { runRound };
