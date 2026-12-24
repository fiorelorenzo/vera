/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The model of a job made inside a person's turn (the text writer, the second read): whether the installation runs it at all, which
 * the host renders as `{ model }`, and the model it runs on for this person, which the Settings service resolves. An installation
 * with no Settings service has no grants to read, and the job runs on the voice's own model or not at all.
 */
const { refOfAgent, resolveRef } = require('~/server/services/tenantModel');
const { fetchJobModel, settingsConfigured } = require('~/server/services/tenantChoices');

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

/** The reference of the voice's own model, a conversation's or a project's choice aside. */
const refOfVoice = (voice) =>
  voice?.modelOverrideOrigin == null ? refOfRun(voice) : refOfAgent(voice.modelOverrideOrigin);

/**
 * The model that stands in where there is no Settings service: the voice's own, on an API key (a plan needs the service to name an
 * account), unless it is the model that made the call, whichever provider serves it.
 */
function voiceModel(voice, caller) {
  const own = resolveRef(refOfVoice(voice));
  const made = resolveRef(refOfRun(caller ?? voice));
  return own == null || own.providerKind === 'subscription' || own.modelId === made?.modelId
    ? null
    : own.ref;
}

/**
 * The model `job` runs on for `user` in a turn of `voice`, or null where it does not run: nothing of theirs can do it, or the
 * Settings service does not answer. The chat's provider comes first, the account picked for the turn is the one spent, and only this
 * voice's own model needs no grant. With no Settings service configured it is `voiceModel`.
 * @param {object} user the verified session's user
 * @param {string} job
 * @param {object} turn
 * @param {object} [turn.voice] the initialized agent of the turn
 * @param {object} [turn.caller] the subagent or helper that made the call, where one did
 * @param {(string | null)[]} [turn.exclude] models that may not be picked
 */
async function jobModel(user, job, { voice, caller, exclude }) {
  if (!settingsConfigured()) {
    return voiceModel(voice, caller);
  }
  const answer = await fetchJobModel(user, job, {
    chat: refOfRun(voice),
    own: refOfVoice(voice),
    account: user?.subscriptionAccount,
    exclude,
  });
  return answer?.ref ?? null;
}

module.exports = { jobModel, jobNamed, refOfRun };
