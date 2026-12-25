/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * What the runs beside a chat run on: a voice another one hands work to, its browser and reading helpers, and the title. A voice is one
 * stored agent with one model, the strong one it answers a person with; a voice that names no model of its own in the tenant file runs a
 * delegated job on `TENANT_DELEGATED_MODELS` (`{ "<voice id>": "<provider id>/<model id>" }`, one entry per delegated voice, rendered by
 * the host from `src/providers/model-jobs.mjs`). A person may choose their own for each of those voices
 * (`personalization.delegatedModels`). The voice -> agent map is the rendered `modelSpecs` (the spec's `name` is the voice id). The
 * stored agent is never touched: this is a per-run copy, made where a subagent's record is read, so its description, its pricing and its
 * run all see one model.
 *
 * Off a plan, the installation's model needs no listing and nothing is asked. Where a plan is involved the Settings service answers for
 * the person (`fetchJobModel`, the job `voice:<id>`, `browser`, `reading` or `titles`): their choice, the installation's while it is
 * theirs, else the best they have, so a person with any single plan never has to choose. With no answer the run keeps the model it has,
 * or the installation's where `planServes`.
 */
const { accountPrefixes } = require('@librechat/api');
const { fetchChoices, fetchJobModel, keepRoute, settingsConfigured } = require('./tenantChoices');
const {
  resolveRef,
  refOfAgent,
  onModel,
  mayPick,
  overrideRefusal,
  modelLabelsOf,
} = require('./tenantModel');
const { canUseVoice } = require('./tenantAccess');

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

/** `TENANT_HELPER_JOBS`: the job of each helper agent, `browser` or `reading`. */
const helperJobs = () => envMap('TENANT_HELPER_JOBS');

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
 * The model of `job` for `user`, its plan accounts answered in the same request and kept for the run's first call: the target, null
 * where nothing of theirs can do the job, or undefined where the service did not answer. Asked once a request for one job.
 */
function targetFor(user, job, turn) {
  return once(user, `job ${job}`, async () => {
    const account = user.subscriptionAccount;
    const answer = await fetchJobModel(user, job, { ...turn, account, route: true });
    if (answer == null || answer.reason === 'proxy_unreachable') {
      return undefined;
    }
    const target = resolveRef(answer.ref);
    if (target != null) {
      keepRoute(user, target, answer.route, account);
    }
    return target;
  });
}

/**
 * The model a title of `user`'s is written on: `model` of `endpoint`, the configured title model, while their turn could be routed to it;
 * else the cheapest they have, the chat's provider first; else the conversation's own (`own`). A run Vera moved to another model
 * (`moved`) asks the service at once: the configured title model sits on the voice's endpoint, not on the one the run is on.
 * @param {object} params
 * @param {object} params.user the verified session's user
 * @param {string} params.endpoint the endpoint the title model runs on
 * @param {string} [params.model] the configured title model
 * @param {boolean} [params.moved]
 * @param {{ endpoint: string, model: string }} params.own what the conversation runs on
 * @returns {Promise<{ endpoint: string, model: string }>}
 */
async function titleModelFor({ user, endpoint, model, own, moved }) {
  if (!moved) {
    if (model === own.model && endpoint === own.endpoint) {
      return own;
    }
    const target = resolveRef(refOfAgent({ provider: endpoint, model }));
    if (target?.providerKind !== 'subscription' || (await planServes(user, target))) {
      return { endpoint, model };
    }
  }
  const chat = refOfAgent({ provider: own.endpoint, model: own.model });
  const theirs = settingsConfigured() ? await targetFor(user, 'titles', { chat }) : null;
  return theirs == null ? own : { endpoint: theirs.endpoint, model: theirs.modelId };
}

/** The voice `agentId` is, when it is one another voice delegates to. */
function delegatedVoiceOf(appConfig, agentId) {
  const spec = appConfig?.modelSpecs?.list?.find((entry) => entry?.preset?.agent_id === agentId);
  return spec && Object.hasOwn(delegatedModels(), spec.name) ? spec.name : null;
}

/** The reference `user` chose for delegated work of `voice`, or null. */
const chosenBy = (user, voice) =>
  user?.personalization?.delegatedModels?.find((entry) => entry.voice === voice)?.model ?? null;

/** Whether `user`'s delegated run may go to `target`: always off a plan, else only where their turn would find an account. */
const reaches = async (user, target) =>
  target.providerKind !== 'subscription' || (await planServes(user, target));

const onPlan = (target) => target?.providerKind === 'subscription';

/**
 * Where a delegated run of `voice` goes: off a plan and with no choice of their own, the installation's; else what the Settings service
 * answers for them, their choice first; null where the voice keeps its own.
 */
async function delegatedTarget(user, voice, agent) {
  const choice = chosenBy(user, voice);
  const installed = resolveRef(delegatedModels()[voice]);
  if (
    user != null &&
    settingsConfigured() &&
    (choice != null || onPlan(installed) || onPlan(resolveRef(refOfAgent(agent))))
  ) {
    const theirs = await targetFor(user, `voice:${voice}`, { choice });
    if (theirs !== undefined) {
      return theirs;
    }
  }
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
    /** A helper's agent is stored on its own faster model: off a plan, or without a service, it runs on it. */
    if (user == null || !settingsConfigured() || !onPlan(resolveRef(refOfAgent(agent)))) {
      return agent;
    }
    return onTarget(agent, await targetFor(user, job));
  }
  const voice = delegatedVoiceOf(appConfig, agent?.id);
  return voice == null ? agent : onTarget(agent, await delegatedTarget(user, voice, agent));
}

/**
 * What Settings lists under the person's own models: each delegated voice their role lets them talk to, and the name of the model the
 * installation runs its delegated work on (`label`, null when there is none).
 */
function delegatedVoicesOf(user) {
  const labels = modelLabelsOf();
  return Object.entries(delegatedModels())
    .filter(([voice]) => canUseVoice(user, voice))
    .map(([voice, ref]) => {
      const target = resolveRef(ref);
      return { voice, label: labels[target?.endpoint]?.[target.modelId] ?? null };
    });
}

/**
 * `PUT /api/user/delegated-models`, `{ voice, model }`: stores the signed-in person's model for delegated work of one voice, `null` going back
 * to the installation's. The voice has to be a delegated one their role allows, and the model one they were granted.
 * @param {(userId: string, update: object) => Promise<object | null>} updateUser
 */
const createDelegatedModelHandler = (updateUser) => async (req, res) => {
  const { voice, model } = req.body ?? {};
  if (typeof voice !== 'string' || (model !== null && typeof model !== 'string')) {
    return res.status(400).json({ message: 'voice and model are required' });
  }
  if (!delegatedVoicesOf(req.user).some((entry) => entry.voice === voice)) {
    return res.status(403).json({ message: 'This voice is not available to you.' });
  }
  const refusal = model === null ? null : await overrideRefusal(req.user, model, req);
  if (refusal != null) {
    return res.status(403).json({ message: refusal });
  }
  const others = (req.user.personalization?.delegatedModels ?? []).filter(
    (entry) => entry.voice !== voice,
  );
  const delegatedModelsNext = model === null ? others : [...others, { voice, model }];
  const updated = await updateUser(req.user.id, {
    'personalization.delegatedModels': delegatedModelsNext,
  });
  if (!updated) {
    return res.status(404).json({ message: 'User not found' });
  }
  return res.status(200).json({ delegatedModels: delegatedModelsNext });
};

module.exports = {
  delegatedAgent,
  delegatedVoicesOf,
  createDelegatedModelHandler,
  titleModelFor,
  planServes,
};
