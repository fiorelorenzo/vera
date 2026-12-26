/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The one question a turn asks of the Settings service for the models it needs (its voice's, the summaries', the title's): asked
 * early by `tenantModel.resolveTurnModel`, awaited where each is used.
 */
const { fetchTurnModels } = require('./tenantChoices');

/** By the request's `user` object, which lives as long as it. */
const turns = new WeakMap();

/**
 * Asks for `jobs` (`fetchTurnModels`) as the turn of `user`'s, replacing what it asked before.
 * @param {object} user the verified session's user
 * @param {Parameters<typeof fetchTurnModels>[1]} jobs
 */
function askTurn(user, jobs) {
  turns.set(user, { jobs, answers: fetchTurnModels(user, jobs) });
}

/**
 * What the turn of `user`'s was answered for `job`: undefined where it did not ask for it; else `{ answer, chat }`, the answer (null
 * where the service did not give one) and the model of the chat it was judged on.
 * @param {object} user
 * @param {string} job
 * @returns {Promise<{ answer: object | null, chat: string | null | undefined } | undefined>}
 */
async function turnAnswer(user, job) {
  const turn = turns.get(user);
  const at = turn?.jobs.findIndex((entry) => entry.job === job) ?? -1;
  if (at < 0) {
    return undefined;
  }
  const answers = await turn.answers;
  const answer = answers?.[at]?.job === job ? answers[at] : null;
  return { answer, chat: turn.jobs[at].chat ?? answers?.[0]?.ref };
}

module.exports = { askTurn, turnAnswer };
