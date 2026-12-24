/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The model of a job made inside a person's turn (the text writer, the second read): whether the installation runs it at all, which
 * the host renders as `{ model }`, and the model it runs on for this person, which the Settings service resolves.
 */
const { refOfAgent } = require('~/server/services/tenantModel');
const { fetchJobModel } = require('~/server/services/tenantChoices');

/** Whether the environment variable `name` names a model, so the installation runs the job. */
function jobNamed(name) {
  try {
    const parsed = JSON.parse(process.env[name] || 'null');
    return typeof parsed?.model === 'string' && parsed.model !== '';
  } catch {
    return false;
  }
}

/** The reference of the model an agent runs on; `endpoint` outlives `provider`, which a run overwrites with the wire protocol. */
const refOfRun = (agent) =>
  refOfAgent({
    provider: agent?.endpoint ?? agent?.provider,
    model: agent?.model_parameters?.model ?? agent?.model,
  });

/**
 * The model `job` runs on for `user` in a turn of `voice`, or null where it does not run: nothing of theirs can do it, or that
 * cannot be told. The chat's provider comes first, and the account picked for the turn is the one spent.
 * @param {object} user the verified session's user
 * @param {string} job
 * @param {object} turn
 * @param {object} [turn.voice] the initialized agent of the turn
 * @param {(string | null)[]} [turn.exclude] models that may not be picked
 */
async function jobModel(user, job, { voice, exclude }) {
  const answer = await fetchJobModel(user, job, {
    chat: refOfRun(voice),
    account: user?.subscriptionAccount,
    exclude,
  });
  return answer?.ref ?? null;
}

module.exports = { jobModel, jobNamed, refOfRun };
