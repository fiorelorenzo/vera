/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What the runs beside a chat run on: a voice another one hands work to, its browser, reading and desktop helpers, and the title. A voice is one
 * stored agent with one model, the strong one it answers a person with; a voice that names no model of its own in the tenant file runs a
 * delegated job on `TENANT_DELEGATED_MODELS` (`{ "<voice id>": "<provider id>/<model id>" }`, one entry per delegated voice, rendered by
 * the host from `src/providers/model-jobs.mjs`). The voice -> agent map is the rendered `modelSpecs` (the spec's `name` is the voice id).
 * The stored agent is never touched: this is a per-run copy, made where a subagent's record is read, so its description, its pricing and
 * its run all see one model.
 *
 * The Settings service answers for the person (`fetchJobModel`, the job `voice:<id>`, `browser`, `reading`, `desktop` or `titles`): their choice,
 * the installation's while it is theirs, else the best they have, so a person with any single plan never has to choose. With no Settings
 * service, or no answer, the run keeps the model it has, or the installation's (on a plan only where `planServes`).
 */
const { isPerson } = require('./guestRole');
const { accountPrefixes } = require('@librechat/api');
const { Constants } = require('librechat-data-provider');
const { fetchChoices, fetchJobModel, keepRoute, settingsConfigured } = require('./tenantChoices');
const { resolveRef, refOfAgent, onModel, mayPick } = require('./tenantModel');
const { turnAnswer } = require('./tenantTurnModels');
const { canReachConnector, offeredInTurn } = require('./tenantAccess');

const parsed = new Map();

/** The JSON object of the environment variable `name`, parsed once per value; an empty map when absent or not a JSON object. */
function envMap(name) {
  const raw = process.env[name];
  let entry = parsed.get(name);
  if (entry === undefined || entry.raw !== raw) {
    let value = {};
    try {
      const json = JSON.parse(raw || '{}');
      value = json !== null && typeof json === 'object' ? json : {};
    } catch {
      value = {};
    }
    entry = { raw, value };
    parsed.set(name, entry);
  }
  return entry.value;
}

/** `TENANT_DELEGATED_MODELS`: the model of delegated work per delegated voice. */
const delegatedModels = () => envMap('TENANT_DELEGATED_MODELS');

/** `TENANT_HELPER_JOBS`: the job of each helper agent, `browser`, `reading` or `desktop`. */
const helperJobs = () => envMap('TENANT_HELPER_JOBS');

/**
 * Whether the subagent `agentId` has anything to work with in the turn: the desktop helper only where the desktop is offered, so a
 * person without it, or a turn nobody wrote, is told of none.
 */
function helperInTurn(req, agentId) {
  return (
    helperJobs()[agentId] !== 'desktop' ||
    (canReachConnector(req.user, 'desktop') && offeredInTurn('desktop', { req }))
  );
}

/** What was already asked for a request: its `user` object lives as long as it. */
const asked = new WeakMap();
function once(user, key, ask) {
  let answers = asked.get(user);
  if (answers === undefined) {
    answers = new Map();
    asked.set(user, answers);
  }
  let answer = answers.get(key);
  if (answer === undefined) {
    answer = ask();
    answers.set(key, answer);
  }
  return answer;
}

/**
 * Whether a call of `user`'s turn on the plan model `target` would find an account, decided the way routing decides it: the Settings
 * service's route for that model, with the account the person picked for this turn. A picked account of that plan provider has to hold the
 * model itself, since routing passes over a picked account that does not and spends another.
 * @param {{ id?: string, _id?: unknown, email?: string, subscriptionAccount?: string } | null | undefined} user
 * @param {{ ref: string, providerId: string, modelId: string, service?: string }} target
 */
async function planServes(user, target) {
  if (user == null) {
    return false;
  }
  const account = user.subscriptionAccount;
  if (account != null) {
    const groups = await once(user, 'choices', () => fetchChoices(user));
    const picked = groups?.some(
      (group) => group?.providerId === target.providerId && group.accountId === account,
    );
    if (picked && !(await mayPick(user, `${target.ref}#${account}`, groups))) {
      return false;
    }
  }
  const prefixes = await once(user, `route ${target.ref}`, () =>
    accountPrefixes({
      service: target.service ?? '',
      model: target.modelId,
      uid: String(user.id ?? user._id ?? ''),
      email: String(user.email ?? ''),
      ...(account != null ? { account } : {}),
    }).catch(() => null),
  );
  return prefixes != null && prefixes.length > 0;
}

/**
 * The target of a job's `answer`, its plan accounts kept for the run's first call: null where nothing of theirs can do the job, or
 * undefined where the service did not answer.
 */
function targetOf(user, answer, account) {
  if (answer == null || answer.reason === 'proxy_unreachable') {
    return undefined;
  }
  const target = resolveRef(answer.ref);
  if (target != null) {
    keepRoute(user, target, answer.route, account);
  }
  return target;
}

/** The model of `job` for `user` (`targetOf`), its accounts asked in the same request. Asked once a request for one job. */
function targetFor(user, job, turn) {
  return once(user, `job ${job}`, async () => {
    const account = user.subscriptionAccount;
    const answer = await fetchJobModel(user, job, { ...turn, account, route: true });
    return targetOf(user, answer, account);
  });
}

/**
 * The title's target for a chat on `chat`: what the turn was answered, where it asked about a chat on that provider, else asked now (a
 * run moved to another provider since, a schedule's).
 */
async function titleTarget(user, chat) {
  const asked = await turnAnswer(user, 'titles');
  const answered =
    asked != null &&
    (asked.answer == null || resolveRef(asked.chat)?.providerId === resolveRef(chat)?.providerId);
  return answered
    ? targetOf(user, asked.answer, user.subscriptionAccount)
    : targetFor(user, 'titles', { chat, own: chat });
}

/**
 * The model a title of `user`'s is written on: what the Settings service answers for them (their choice first, the chat's provider
 * first). With no Settings service or no answer, `model` of `endpoint`, the configured title model, while their turn could be routed to
 * it; else the conversation's own (`own`). A run Vera moved to another model (`moved`) then stays on it: the configured title model sits
 * on the voice's endpoint, not on the one the run is on. With no title model configured, the conversation's model on `endpoint`.
 * @param {object} params
 * @param {object} params.user the verified session's user
 * @param {string} params.endpoint the endpoint the title model runs on
 * @param {string} [params.model] the configured title model
 * @param {boolean} [params.moved]
 * @param {{ endpoint: string, model: string }} params.own what the conversation runs on
 * @returns {Promise<{ endpoint: string, model: string }>}
 */
async function titleModelFor({ user, endpoint, model, own, moved }) {
  /* Somebody only in a team is titled on the turn's own model: their key pays no other, and no title model of the installation is theirs. */
  if (isPerson(user)) {
    return own;
  }
  if (user != null && settingsConfigured()) {
    const theirs = await titleTarget(
      user,
      refOfAgent({ provider: own.endpoint, model: own.model }),
    );
    if (theirs !== undefined) {
      return theirs == null ? own : { endpoint: theirs.endpoint, model: theirs.modelId };
    }
  }
  if (moved || (model === own.model && endpoint === own.endpoint)) {
    return own;
  }
  if (model == null || model === Constants.CURRENT_MODEL) {
    return { endpoint, model: own.model };
  }
  const target = resolveRef(refOfAgent({ provider: endpoint, model }));
  return target?.providerKind !== 'subscription' || (await planServes(user, target))
    ? { endpoint, model }
    : own;
}

/** The voice `agentId` is, when it is one another voice delegates to. */
function delegatedVoiceOf(appConfig, agentId) {
  const spec = appConfig?.modelSpecs?.list?.find((entry) => entry?.preset?.agent_id === agentId);
  return spec && Object.hasOwn(delegatedModels(), spec.name) ? spec.name : null;
}

/** Whether `user`'s run may go to `target`: always off a plan, else only where their turn would find an account. */
const reaches = async (user, target) =>
  target.providerKind !== 'subscription' || (await planServes(user, target));

/**
 * Where a delegated run of `voice` goes: what the Settings service answers for them; with no Settings service or no answer, the
 * installation's. Null where the voice keeps its own.
 */
async function delegatedTarget(user, voice) {
  if (user != null && settingsConfigured()) {
    const theirs = await targetFor(user, `voice:${voice}`);
    if (theirs !== undefined) {
      return theirs;
    }
  }
  const installed = resolveRef(delegatedModels()[voice]);
  return installed != null && (await reaches(user, installed)) ? installed : null;
}

/** `agent` on `target` for this run, or `agent` itself where there is none or it is on it already. */
const onTarget = (agent, target) =>
  target == null || (agent.provider === target.endpoint && agent.model === target.modelId)
    ? agent
    : onModel(agent, target);

/**
 * `agent` as a delegated run of it: the same record on the model of delegated work, or `agent` itself when it has none.
 * @param {object} params
 * @param {{ email?: string } | null | undefined} params.user the verified session's user
 * @param {object | undefined} params.appConfig the app config holding `modelSpecs`
 * @param {object | null | undefined} params.agent the stored agent of the subagent
 */
async function delegatedAgent({ user, appConfig, agent }) {
  const job = helperJobs()[agent?.id];
  if (job !== undefined) {
    /** A helper's agent is stored on its own faster model: with no service, or nothing of theirs, it runs on it. */
    if (user == null || !settingsConfigured()) {
      return agent;
    }
    return onTarget(agent, await targetFor(user, job));
  }
  const voice = delegatedVoiceOf(appConfig, agent?.id);
  return voice == null ? agent : onTarget(agent, await delegatedTarget(user, voice));
}

module.exports = {
  delegatedAgent,
  helperInTurn,
  titleModelFor,
  planServes,
  targetFor,
};
