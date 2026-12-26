/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a scheduled chat runs on. Its schedule may name a model and an effort; otherwise the model the Settings service answers for the
 * person's scheduled chats applies (their choice, else the installation's, `TENANT_SCHEDULE_JOB`, rendered by the host), and with neither
 * it runs as its voice does. A schedule's model is the person's choice, held to what they may pick, like a conversation's; with no
 * Settings service or no answer the installation's is left aside where their plan does not serve it. The effort is the same on every turn
 * of the run.
 */
const { logger } = require('@librechat/data-schemas');
const { isScheduleFireRequest } = require('@librechat/api');
const {
  EFFORT_KEYS,
  effortModels,
  applyModelOverride,
  refOfAgent,
  resolveRef,
  onModel,
} = require('./tenantModel');
const { planServes, targetFor } = require('./tenantDelegatedModel');
const { settingsConfigured } = require('./tenantChoices');

function scheduleJob() {
  try {
    const job = JSON.parse(process.env.TENANT_SCHEDULE_JOB || '{}');
    return job !== null && typeof job === 'object' ? job : {};
  } catch {
    return {};
  }
}

/** `agent` with `level` as its effort, where the model it runs on has the setting. */
function withEffort(agent, level) {
  const settings = effortModels()[refOfAgent(agent)];
  if (level == null || settings == null) {
    return agent;
  }
  const parameters = { ...agent.model_parameters };
  for (const key of EFFORT_KEYS) {
    delete parameters[key];
  }
  return { ...agent, model_parameters: { ...parameters, ...settings[level] } };
}

/**
 * `agent` as this run of it: unchanged for a turn that is no scheduled fire.
 * @param {object} params
 * @param {import('express').Request} params.req
 * @param {object} params.agent the agent after the turn's model choice
 * @param {object} params.voiceAgent the voice's stored agent, before it
 * @param {boolean} params.chosen whether the conversation or its project already chose the model
 * @param {(id: string, userId: string) => Promise<{ modelOverride?: string | null, effort?: string | null } | null>} params.getScheduleById
 */
async function scheduledAgent({ req, agent, voiceAgent, chosen, getScheduleById }) {
  /** A fired run names its schedule; one resumed after a pause, which reads as fired too, has it from its job. */
  const scheduleId =
    req.resumedScheduleId ?? (isScheduleFireRequest(req) ? req.body?.scheduleId : undefined);
  if (typeof scheduleId !== 'string') {
    return agent;
  }
  let schedule = null;
  try {
    schedule = await getScheduleById(scheduleId, req.user.id);
  } catch (error) {
    logger.warn('[tenantScheduleModel] Could not read the schedule', error);
  }
  const job = scheduleJob();
  let run = agent;
  const named = schedule?.modelOverride;
  const own = await applyModelOverride({
    user: req.user,
    agent: voiceAgent,
    candidates: [{ source: 'schedule', ref: named }],
    req,
  });
  if (own.applied != null) {
    run = own.agent;
    if (own.applied.account != null) {
      req.user.subscriptionAccount = own.applied.account;
    }
  } else if (named?.split('#')[0] === refOfAgent(voiceAgent)) {
    /** The voice's own model, chosen by name. */
    run = voiceAgent;
  } else if (!chosen) {
    const target = await jobTarget(req.user, job, agent);
    if (target != null) {
      run = onModel(agent, target);
    }
  }
  return withEffort(run, schedule?.effort ?? job.effort);
}

/** The model of `user`'s scheduled chats where their schedule names none, or null to run as the voice does. */
async function jobTarget(user, job, agent) {
  if (settingsConfigured()) {
    const theirs = await targetFor(user, 'schedules', { chat: refOfAgent(agent) });
    if (theirs !== undefined) {
      return theirs;
    }
  }
  const installed = resolveRef(job.model);
  return installed != null &&
    (installed.providerKind !== 'subscription' || (await planServes(user, installed)))
    ? installed
    : null;
}

/** What the schedule form needs: the model chosen for scheduled chats, and the models that have an effort setting. */
function scheduleModelsOf() {
  return { model: scheduleJob().model ?? null, effort: Object.keys(effortModels()) };
}

module.exports = { scheduledAgent, scheduleModelsOf };
