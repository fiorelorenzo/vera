/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The model of a job made for a person (the text writer, the second read, the card composer, the quick prompts): whether the
 * installation runs it at all, which the host renders as `{ model }`, and the model it runs on for this person, which the Settings
 * service resolves. An installation with no Settings service has no grants to read: the writer and the second read run on the voice's
 * own model or not at all, the others on the installation's.
 */
const { refOfAgent, resolveRef } = require('~/server/services/tenantModel');
const { fetchJobModel, settingsConfigured } = require('~/server/services/tenantChoices');
const { turnAnswer } = require('~/server/services/tenantTurnModels');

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

/**
 * The model `job` runs on for `user` where the installation names `ref` for it: what the Settings service says is theirs for that job,
 * their own choice first, else `ref` (no Settings service, or no answer).
 * @param {object} user whose job it is
 * @param {string} job
 * @param {string} ref the installation's model for the job
 * @param {{ chat?: string | null, own?: string | null }} [chat] the chat the job reads, where it reads one: its model and its voice's
 * @returns {Promise<string>}
 */
async function modelForPerson(user, job, ref, chat) {
  if (!settingsConfigured()) {
    return ref;
  }
  return (await fetchJobModel(user, job, chat))?.ref ?? ref;
}

/**
 * The summarization config of a turn of `user`'s: the installation's (`config`, the head's `summarization` block), on the model the
 * Settings service answers for their summaries, their own choice first; with no provider and model, which is the conversation's own,
 * where it answers that. `config` as it is with no Settings service or no answer.
 * @param {object | undefined} user whose turn it is
 * @param {{ enabled?: boolean, provider?: string, model?: string, parameters?: object } | undefined} config
 * @param {object} [agent] the initialized agent the turn runs on
 */
async function summarizationFor(user, config, agent) {
  if (config?.enabled === false || user == null || !settingsConfigured()) {
    return config;
  }
  const chat = refOfRun(agent);
  const asked = await turnAnswer(user, 'summaries');
  /* The turn's answer holds while the run stayed on the provider it was asked about (a schedule's may not). */
  const answered =
    asked != null &&
    (asked.answer == null || resolveRef(asked.chat)?.providerId === resolveRef(chat)?.providerId);
  const answer = answered
    ? asked.answer
    : await fetchJobModel(user, 'summaries', {
        chat,
        own: chat,
        account: user.subscriptionAccount,
      });
  const target = resolveRef(answer?.ref);
  if (target == null && answer?.source !== 'follows') {
    return config;
  }
  const { provider, model, parameters, ...rest } = config ?? {};
  if (target == null) {
    return provider == null && model == null ? config : rest;
  }
  if (target.endpoint === provider && target.modelId === model) {
    return config;
  }
  /* Parameters are a provider's own, so they go only with it. */
  return {
    ...rest,
    ...(target.endpoint === provider && parameters != null ? { parameters } : {}),
    provider: target.endpoint,
    model: target.modelId,
  };
}

/** The chat an initialized agent runs: the model it is on and its voice's own. */
const chatOfRun = (agent) => ({ chat: refOfRun(agent), own: refOfVoice(agent) });

module.exports = { chatOfRun, jobModel, jobNamed, modelForPerson, refOfRun, summarizationFor };
