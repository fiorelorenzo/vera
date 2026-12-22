/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The faster model a voice runs on when another voice hands it work. A voice is one stored agent with one model, the strong one it
 * answers a person with; a voice that names no model of its own in the tenant file runs a delegated job on `TENANT_DELEGATED_MODELS`
 * (`{ "<voice id>": "<provider id>/<model id>" }`, one entry per delegated voice, rendered by the host from `src/providers/model-jobs.mjs`).
 * A person may choose their own for each of those voices (`personalization.delegatedModels`): it runs only while their role grants it, else the
 * installation's does. The voice -> agent map is
 * the rendered `modelSpecs` (the spec's `name` is the voice id). The stored agent is never touched: this is a per-run copy, made where a
 * subagent's record is read, so its description, its pricing and its run all see one model.
 *
 * The installation's model is its own choice, like a voice's own model, so it needs no listing in the person's role. On a plan it has to be a model
 * the person's turn could be routed to (`planServes`): where it is not, the voice keeps its own, and so does a title whose model is the
 * installation's choice (`titleModelFor`), so neither stops working for them.
 */
const { accountPrefixes } = require('@librechat/api');
const { fetchChoices } = require('./tenantChoices');
const {
  resolveRef,
  refOfAgent,
  parametersFor,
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

/** `TENANT_HELPER_MODELS`: each helper agent's voice model; an empty map when absent or not a JSON object. */
function helperModels() {
  try {
    const json = JSON.parse(process.env.TENANT_HELPER_MODELS || '{}');
    return json !== null && typeof json === 'object' ? json : {};
  } catch {
    return {};
  }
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
 * The model `user`'s title is written with on `endpoint`: `model`, the configured title model, unless it is on a plan their turn could
 * not be routed to, then `own`, the conversation's.
 * @returns {Promise<string>}
 */
async function titleModelFor({ user, endpoint, model, own }) {
  if (model === own) {
    return model;
  }
  const target = resolveRef(refOfAgent({ provider: endpoint, model }));
  if (target?.providerKind !== 'subscription' || (await planServes(user, target))) {
    return model;
  }
  return own;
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

/**
 * Where a delegated run of `voice` goes: the person's choice while their role grants it and it can be reached, else the installation's, else
 * null (the voice keeps its own).
 */
async function delegatedTarget(user, voice) {
  const own = resolveRef(chosenBy(user, voice));
  if (own != null) {
    const groups = await once(user, 'choices', () => fetchChoices(user));
    if ((await mayPick(user, own.ref, groups)) && (await reaches(user, own))) {
      return own;
    }
  }
  const installed = resolveRef(delegatedModels()[voice]);
  return installed != null && (await reaches(user, installed)) ? installed : null;
}

/**
 * `agent` as a delegated run of it: the same record on the model of delegated work, or `agent` itself when it has none.
 * @param {object} params
 * @param {{ email?: string } | null | undefined} params.user the verified session's user
 * @param {object | undefined} params.appConfig the app config holding `modelSpecs`
 * @param {object | null | undefined} params.agent the stored agent of the subagent
 */
async function delegatedAgent({ user, appConfig, agent }) {
  const voiceRef = helperModels()[agent?.id];
  if (voiceRef !== undefined) {
    /** A helper's agent is stored on its own faster model; where the plan does not serve it, it runs on its voice's. */
    const own = resolveRef(refOfAgent(agent));
    if (own == null || (await reaches(user, own))) {
      return agent;
    }
    const fallback = resolveRef(voiceRef);
    return fallback == null ? agent : onModel(agent, fallback);
  }
  const voice = delegatedVoiceOf(appConfig, agent?.id);
  const target = voice == null ? null : await delegatedTarget(user, voice);
  if (target == null || (agent.provider === target.endpoint && agent.model === target.modelId)) {
    return agent;
  }
  return onModel(agent, target);
}

/** A per-run copy of `agent` on `target`. */
function onModel(agent, target) {
  return {
    ...agent,
    provider: target.endpoint,
    model: target.modelId,
    model_parameters: parametersFor(target, { ...agent.model_parameters, model: target.modelId }),
  };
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
  onModel,
  planServes,
};
