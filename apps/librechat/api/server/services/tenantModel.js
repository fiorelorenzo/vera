/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The model a project and a conversation pick for themselves. A model is a reference `<provider id>/<model id>`, as
 * the tenant names it, or `<provider id>/<model id>#<account id>` when the person picked that plan account's copy of it (an old
 * reference with no account means any of the person's accounts that grants the model). The head resolves a turn's model in this order: the conversation's choice, the project's, then the
 * voice's: the one the person chose for that voice in Settings, else its own (its stored agent), which is where the tenant's routing
 * already put it, or, on a plan the person has no account for, the one the Settings service finds among theirs (all `voiceModelFor`).
 * A choice is honoured only when the
 * signed-in person was granted it (the Settings service's `choices` for that person, `tenantChoices.js`): the check runs at execution on
 * every turn, so a value written straight to the database, sent by API, or left over from a grant that was taken away never runs. A Settings service
 * that cannot be asked grants nothing. A
 * choice that is refused is skipped for that turn and the run carries a short note, in the person's language, so the reply
 * says so once.
 *
 * What a reference means comes from the two values the host renders:
 *   - `TENANT_MODEL_PROVIDERS`: `{ "<LibreChat endpoint>": { "<model id>": { providerId, providerKind } } }`, which turns a
 *     reference into the endpoint (an agent's `provider`) and the model id the run uses;
 *   - `TENANT_MODEL_CHOICES`: `[{ id, label, kind, endpoint, models: [{ id, label }] }]`, the names of every model (`modelLabelsOf`).
 * Without the first nothing can be resolved and the feature is inert.
 *
 * The provider's own parameters apply: Anthropic-only parameters (prompt caching, thinking) go only to an agent whose client speaks Anthropic (the `anthropic` endpoint or a Claude plan's custom endpoint) or is Bedrock's running a Claude model, whose Converse request carries them in its own words, since
 * another provider's client would send an unknown parameter to its API. `web_search` is the model's own web search: true
 * on a provider that answers it (`NATIVE_WEB_SEARCH_KINDS`, `hasNativeWebSearch` there), false on an Anthropic agent that cannot (a
 * server tool through the omp gateway fails every message), and absent otherwise.
 */
const { logger, OWN_AGENT_PREFIX } = require('@librechat/data-schemas');
const { personLanguage, getModelMaxTokens } = require('@librechat/api');
const { humanizeModelId, EModelEndpoint } = require('librechat-data-provider');
const { fetchChoices, fetchPicker, keepRoute, settingsConfigured } = require('./tenantChoices');
const { askTurn, turnAnswer } = require('./tenantTurnModels');

/** An account id as the proxy's credential carries it (the same rule `tenantAccounts.js` and `subscriptionPrefix.ts` apply). */
const ACCOUNT_ID = /^[A-Za-z0-9._@+-]{1,200}$/;

/**
 * The provider kinds whose models search the web themselves when the agent asks (`model_parameters.web_search: true`): Anthropic's
 * server tool, the Responses API's `web_search`, and a Claude or ChatGPT plan through the subscription proxy. The same list as
 * `hasNativeWebSearch` in `src/providers/model-providers.mjs`; `TENANT_MODEL_PROVIDERS` carries the kind of every model.
 */
const NATIVE_WEB_SEARCH_KINDS = Object.freeze(['anthropic', 'openai', 'subscription']);

/** Parameters only the Anthropic client understands. */
const ANTHROPIC_ONLY = Object.freeze([
  'web_search',
  'promptCache',
  'promptCacheTtl',
  'thinking',
  'thinkingBudget',
  'effort',
  'topK',
]);

/**
 * Whether the model's client speaks Anthropic Messages: LibreChat's built-in `anthropic` endpoint (a key, Vertex or the omp gateway) or a
 * Claude plan, which is a custom endpoint named by its provider's id with `provider: anthropic`. The same rule as `speaksAnthropic` in
 * `src/providers/model-providers.mjs`.
 * @param {{ endpoint: string, providerKind?: string, service?: string }} target
 */
const speaksAnthropic = (target) =>
  target.endpoint === 'anthropic' ||
  (target.providerKind === 'subscription' && target.service === 'claude');

/**
 * Whether the target is a Claude model on Bedrock. Its client carries `thinking` (and its budget), `effort`
 * (as `output_config.effort`), `promptCache` and `promptCacheTtl` (as `cachePoint` blocks) and `topK` (as `top_k`); the
 * search tool it does not. `bedrockInputParser` drops what a given Claude model does not take. docs/self-host/tenants.md.
 * @param {{ providerKind?: string, modelId?: string }} target
 */
const isBedrockClaude = (target) =>
  target.providerKind === 'bedrock' && /claude/.test(target.modelId ?? '');

/** The words the note and the refusal are written in, by the person's language (`personLanguage`). */
/** What a refused choice was chosen for, by where it was made. */
const SUBJECTS = {
  en: { project: 'project', turn: 'answer', agent: 'agent' },
  it: { project: 'questo progetto', turn: 'questa risposta', agent: 'questo agente' },
};

const TEXTS = {
  en: {
    refusal: 'This model is not available to you.',
    note: (source) =>
      `Model choice: the model chosen for this ${SUBJECTS.en[source] ?? 'conversation'} is not available to this person, so this turn runs on the default model. Say so once, in one short sentence at the start of your reply, and do not repeat it.`,
  },
  it: {
    refusal: 'Questo modello non è disponibile per te.',
    note: (source) =>
      `Scelta del modello: il modello scelto per ${SUBJECTS.it[source] ?? 'questa conversazione'} non è disponibile per questa persona, quindi questo turno usa il modello predefinito. Dillo una volta sola, in una frase breve all'inizio della risposta, e non ripeterlo.`,
  },
};

/** @type {Record<string, { raw: string | undefined, value: unknown }>} */
const parsed = {};

/** The JSON value of the environment variable `name`, parsed once per value; null when absent or not JSON. */
function envJson(name) {
  const raw = process.env[name];
  const cached = parsed[name];
  if (cached != null && cached.raw === raw) {
    return cached.value;
  }
  let value = null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
  }
  parsed[name] = { raw, value };
  return value;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `TENANT_MODEL_PROVIDERS`, or an empty map. */
const providerMap = () => {
  const value = envJson('TENANT_MODEL_PROVIDERS');
  return isObject(value) ? value : {};
};

/**
 * What a reference names: `{ ref, endpoint, modelId, providerId, providerKind, account }`, or null when the registry does not list
 * it. `account` is the `#<account id>` suffix, split at the LAST `#`, or null. The registry is walked rather than the reference
 * split at its first `/`, since a model id may hold a `/` itself.
 * @param {unknown} ref
 */
function resolveRef(ref) {
  if (typeof ref !== 'string' || ref === '') {
    return null;
  }
  const at = ref.lastIndexOf('#');
  const base = at < 0 ? ref : ref.slice(0, at);
  const account = at < 0 ? null : ref.slice(at + 1);
  if (account !== null && !ACCOUNT_ID.test(account)) {
    return null;
  }
  for (const [endpoint, models] of Object.entries(providerMap())) {
    if (!isObject(models)) {
      continue;
    }
    for (const [modelId, owner] of Object.entries(models)) {
      if (isObject(owner) && `${owner.providerId}/${modelId}` === base) {
        return {
          ref,
          endpoint,
          modelId,
          providerId: owner.providerId,
          providerKind: owner.providerKind,
          service: typeof owner.service === 'string' ? owner.service : undefined,
          account,
        };
      }
    }
  }
  return null;
}

/** The reference of the model an agent carries (`provider` is the LibreChat endpoint), or null when the registry does not list it. */
function refOfAgent(agent) {
  const owner = providerMap()?.[agent?.provider]?.[agent?.model];
  return isObject(owner) ? `${owner.providerId}/${agent.model}` : null;
}

/**
 * Whether `groups` hold `ref`: `<provider>/<model>#<account>` only when that exact reference is in a group, `<provider>/<model>`
 * (an old reference, any account) when any group holds that provider's model.
 */
const holds = (groups, ref) =>
  Array.isArray(groups) &&
  groups.some(
    (group) =>
      Array.isArray(group?.models) &&
      group.models.some((model) =>
        ref.includes('#') ? model?.ref === ref : `${group.providerId}/${model?.id}` === ref,
      ),
  );

/**
 * Whether `user` was granted `ref`, from the Settings service's answer for them (`groups`, when the caller has asked already). The
 * voice's own model needs no listing: it is never an override. Nothing is granted when the service cannot be asked.
 * @param {{ email?: string } | null | undefined} user
 * @param {string} ref
 * @param {object[] | null} [groups]
 */
async function mayPick(user, ref, groups) {
  return holds(groups === undefined ? await fetchChoices(user) : groups, ref);
}

/**
 * The refusal text when `user` may not set `ref` as a project's or a conversation's model, else null. Used by the routes that
 * write the choice, so a person is told at once; execution checks again.
 * @param {{ email?: string } | null | undefined} user
 * @param {string} ref
 * @param {import('express').Request} req
 * @returns {Promise<string | null>}
 */
async function overrideRefusal(user, ref, req) {
  return resolveRef(ref) != null && (await mayPick(user, ref))
    ? null
    : TEXTS[personLanguage(req?.headers)].refusal;
}

/** The groups of `groups` cut down to the models the registry lists under their provider, a group with none left omitted. */
function listedGroups(groups) {
  const listed = providerMap();
  return (groups ?? []).flatMap((group) => {
    const models = (Array.isArray(group?.models) ? group.models : [])
      .filter(
        (model) =>
          typeof model?.id === 'string' &&
          listed?.[model.endpoint]?.[model.id]?.providerId === group.providerId,
      )
      .map((model) => ({ ...model, label: displayLabel(model) }));
    return models.length > 0 ? [{ ...group, models }] : [];
  });
}

/**
 * The voice an agent of the head is (the rendered `modelSpecs`, whose name is the voice id), or null for any other agent. A
 * person's own agent that names no model answers as the first voice does, so it is asked for as that voice.
 */
const voiceIdOf = (appConfig, agentId) => {
  if (agentId?.startsWith(OWN_AGENT_PREFIX)) {
    /* Required here: `tenantVera` reads the connector and tool rules, which most callers of this module have no use for. */
    return require('./tenantVera').rootSpec(appConfig?.modelSpecs)?.name ?? null;
  }
  return (
    appConfig?.modelSpecs?.list?.find((entry) => entry?.preset?.agent_id === agentId)?.name ?? null
  );
};

/**
 * What `/api/config` says of models for `user`: `modelChoices`, the Settings service's groups for them (one per plan account or key,
 * with the models they hold on it), cut down to what the registry lists, `voiceModels`, `{ <agent id>: reference }`, the model
 * each voice on a plan, or with a model they chose, answers them with, and `chosenVoiceModels`, those of them they chose. All empty
 * when nothing is granted or the service cannot be asked.
 * @param {{ email?: string } | null | undefined} user
 * @param {object} [appConfig] the app config holding `modelSpecs`
 */
async function pickerOf(user, appConfig) {
  const picker = await fetchPicker(user);
  const voices = picker?.voices ?? {};
  const byAgent = (names) =>
    Object.fromEntries(
      (appConfig?.modelSpecs?.list ?? []).flatMap((entry) =>
        entry?.preset?.agent_id && names.includes(entry.name)
          ? [[entry.preset.agent_id, voices[entry.name]]]
          : [],
      ),
    );
  return {
    modelChoices: listedGroups(picker?.groups),
    voiceModels: byAgent(Object.keys(voices)),
    chosenVoiceModels: byAgent(picker?.chosen ?? []),
  };
}

/**
 * The picker's groups for `user` (`pickerOf`).
 * @param {{ email?: string } | null | undefined} user
 */
async function modelChoicesOf(user) {
  return listedGroups(await fetchChoices(user));
}

/**
 * The name a person reads for a catalog model: its label, unless the catalog only repeats the id there (the live catalog carried
 * `label: "claude-opus-5-5"` on 2026-10-29), in which case the name is derived from the id, as for a model with no label.
 * @param {{ id: string, label?: unknown }} model
 */
function displayLabel(model) {
  return typeof model.label === 'string' && model.label !== '' && model.label !== model.id
    ? model.label
    : humanizeModelId(model.id);
}

/**
 * The display label of every model the head can meet, `{ [endpoint]: { [modelId]: label } }`, whatever `user` may pick: a voice runs
 * on a model its person's role does not list, and the model chip names it by label, not by its id. The catalog's label
 * wins; a model the registry lists (`TENANT_MODEL_PROVIDERS`) with no catalog label reads by a name derived from its id
 * (`claude-opus-5-5` -> "Claude Opus 5.5"), so no model of the registry is left to show a raw id. Names only.
 */
function modelLabelsOf() {
  const choices = envJson('TENANT_MODEL_CHOICES');
  const labels = {};
  for (const [endpoint, models] of Object.entries(providerMap())) {
    if (!isObject(models)) {
      continue;
    }
    for (const id of Object.keys(models)) {
      labels[endpoint] = { ...labels[endpoint], [id]: humanizeModelId(id) };
    }
  }
  for (const provider of Array.isArray(choices) ? choices : []) {
    if (typeof provider?.endpoint !== 'string') {
      continue;
    }
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      if (typeof model?.id === 'string') {
        labels[provider.endpoint] = {
          ...labels[provider.endpoint],
          [model.id]: displayLabel(model),
        };
      }
    }
  }
  return labels;
}

/** The model parameters an effort sets, one per provider's own name for it. */
const EFFORT_KEYS = ['effort', 'reasoning_effort', 'thinkingLevel'];

/** The level the stored parameters ask for, `quick` or `deep`, else undefined. */
function effortLevelOf(parameters) {
  const value = EFFORT_KEYS.map((key) => parameters[key]).find(Boolean);
  if (value === 'low' || value === 'minimal') {
    return 'quick';
  }
  return value === 'high' || value === 'xhigh' || value === 'max' ? 'deep' : undefined;
}

/** `TENANT_EFFORT_MODELS`: for each model that has the setting, what `quick` and `deep` send to it. */
function effortModels() {
  try {
    const models = JSON.parse(process.env.TENANT_EFFORT_MODELS || '{}');
    return models !== null && typeof models === 'object' ? models : {};
  } catch {
    return {};
  }
}

/** Which of the head's tables of context windows knows the models of `target`'s provider. */
const windowsOf = (target) => {
  if (speaksAnthropic(target)) {
    return EModelEndpoint.anthropic;
  }
  return target.providerKind === 'bedrock' ? EModelEndpoint.bedrock : EModelEndpoint.openAI;
};

/**
 * The agent's parameters for the model it now runs on: the voice's own, with the Anthropic-only ones kept on a Claude model (an
 * Anthropic client's, or Bedrock's) and dropped on any other, and `web_search` set by what the model's provider can do, as
 * `agentModelFields` does for a stored voice.
 * @param {{ endpoint: string, providerKind?: string, service?: string, modelId?: string }} target the model it runs on: the LibreChat provider the agent now carries, the kind (and service) of its provider, and the model
 * @param {Record<string, unknown> | undefined} parameters
 */
function parametersFor(target, parameters) {
  const next = { ...parameters };
  const searches = NATIVE_WEB_SEARCH_KINDS.includes(target.providerKind);
  /** How hard a model thinks is set in its own provider's words and values: said again for the target, or not at all. */
  /** `medium` and `high` of Claude's `effort` are no job's level (`quick` and `deep` never send them there) and every thinking Claude takes them. */
  const claude = speaksAnthropic(target) || isBedrockClaude(target);
  const kept = claude && ['medium', 'high'].includes(next.effort);
  const said = kept ? { effort: next.effort } : effortModels()[target.ref]?.[effortLevelOf(next)];
  for (const key of EFFORT_KEYS) {
    delete next[key];
  }
  Object.assign(next, said);
  /** The window is the voice's, and never more than the model it now runs on takes. */
  const window = getModelMaxTokens(target.modelId, windowsOf(target));
  if (typeof next.maxContextTokens === 'number' && window != null) {
    next.maxContextTokens = Math.min(next.maxContextTokens, window);
  }
  if (speaksAnthropic(target)) {
    return { ...next, web_search: searches };
  }
  for (const key of ANTHROPIC_ONLY) {
    if (!EFFORT_KEYS.includes(key) && (key === 'web_search' || !claude)) {
      delete next[key];
    }
  }
  return searches ? { ...next, web_search: true } : next;
}

/** A per-run copy of `agent` on `target`: the stored agent is never touched. */
const onModel = (agent, target) => ({
  ...agent,
  provider: target.endpoint,
  model: target.modelId,
  model_parameters: parametersFor(target, { ...agent.model_parameters, model: target.modelId }),
});

/**
 * The model a voice answers `user` with where this chat and its project chose none, or null where there is nothing to ask: everything
 * without a Settings service, and an agent that is no voice, answers on its own model. The service answers, with a plan's accounts
 * in the same request: the person's own choice for the voice, else the model the chat is already on (`kept`), the voice's while it
 * is theirs, else the best they have (`resolveModel`). `{ agent, ref }`: the run's copy of the agent, and the reference where Vera
 * picked another than the voice's own, which the conversation keeps (never the person's choice, which they may take back). Nothing
 * usable leaves the voice's own, and tells the model client why (`subscriptionFetch`). With no answer (the service or the proxy
 * away) the chat stays on `kept`: on a plan `route` still decides who pays, on a key only while it is granted.
 * @param {object} params
 * @param {object} params.user the verified session's user, the object the model clients are built from
 * @param {object} params.agent the stored agent of the voice
 * @param {object | undefined} params.appConfig the app config holding `modelSpecs`
 * @param {string} [params.kept] the model Vera picked for this chat
 * @param {object[]} [params.beside] the other jobs of the turn, asked in the same question (`askTurn`)
 */
async function voiceModelFor({ user, agent, appConfig, kept, beside = [] }) {
  const own = refOfAgent(agent);
  if (own == null || !settingsConfigured()) {
    return null;
  }
  const voice = voiceIdOf(appConfig, agent.id);
  if (voice == null) {
    return null;
  }
  const job = `voice:${voice}`;
  askTurn(user, [{ job, talking: true, kept, route: true }, ...beside]);
  const { answer } = await turnAnswer(user, job);
  const silent = answer == null || answer.reason === 'proxy_unreachable';
  const ref = silent ? kept : answer.ref;
  const target = resolveRef(ref);
  /* Only a plan's model is refused by its model client, which reads why here; a key's model runs. */
  const onPlan = [own, ref].some((each) => resolveRef(each)?.providerKind === 'subscription');
  if (answer?.reason != null && onPlan) {
    user.subscriptionRefusal = answer.reason;
  }
  if (
    target == null ||
    (silent && target.providerKind !== 'subscription' && !(await mayPick(user, ref)))
  ) {
    return { agent };
  }
  keepRoute(user, target, answer?.route);
  if (ref === own) {
    return { agent };
  }
  return { agent: onModel(agent, target), ref: answer?.source === 'person' ? undefined : ref };
}

/**
 * Resolves the model of this turn. `candidates` are the choices in the order of resolution, `[{ source: 'conversation' |
 * 'project' | 'turn', ref }]` (a missing `ref` is skipped); the first one the registry lists and the person may pick wins, and every
 * one skipped before it makes the note. The voice's own model needs no choice: a candidate equal to it changes nothing.
 * Returns `agent` untouched when nothing wins.
 *
 * `origin` is what the agent ran on before, kept for what must not follow the override (the title model).
 * @param {object} params
 * @param {{ email?: string } | null | undefined} params.user the verified session's user
 * @param {{ provider?: string, model?: string, model_parameters?: Record<string, unknown> }} params.agent the stored agent
 * @param {Array<{ source: 'turn' | 'conversation' | 'project' | 'schedule' | 'agent', ref?: string | null }>} params.candidates
 * @param {import('express').Request} params.req
 * @returns {Promise<{ agent: object, applied: { source: string, ref: string, account: string | null } | null, note: string | null, origin: { provider?: string, model?: string } | null }>}
 */
async function applyModelOverride({ user, agent, candidates, req }) {
  const own = refOfAgent(agent);
  let skipped = null;
  /** The person's groups, asked once and only when a candidate needs them. */
  let groups;
  const noteOf = () => (skipped == null ? null : TEXTS[personLanguage(req?.headers)].note(skipped));
  for (const { source, ref } of candidates) {
    if (typeof ref !== 'string' || ref === '') {
      continue;
    }
    if (ref === own) {
      return { agent, applied: null, note: noteOf(), origin: null };
    }
    const target = resolveRef(ref);
    if (target != null && groups === undefined) {
      groups = await fetchChoices(user);
    }
    if (target == null || !holds(groups, ref)) {
      skipped ??= source;
      continue;
    }
    return {
      agent: onModel(agent, target),
      applied: { source, ref, account: target.account },
      note: noteOf(),
      origin: { provider: agent.provider, model: agent.model },
    };
  }
  return {
    agent,
    applied: null,
    note: noteOf(),
    origin: null,
  };
}

/**
 * The agent as the voice stored it, for what must not follow the override: the title and the activity labels keep the voice's own
 * model and endpoint (their title model is configured on the voice's provider). `agent` itself when no override ran.
 * @template {{ modelOverrideOrigin?: { provider?: string, model?: string } | null }} T
 * @param {T} agent the initialized agent of the run
 * @returns {T}
 */
function withoutModelOverride(agent) {
  const origin = agent?.modelOverrideOrigin;
  if (origin == null) {
    return agent;
  }
  return {
    ...agent,
    endpoint: origin.provider,
    provider: origin.provider,
    model: origin.model,
    model_parameters: { ...agent.model_parameters, model: origin.model },
  };
}

/**
 * Appends `note` to `config.additional_instructions` (never to `instructions`, which stay the voice's own), like `tenantReach.js`.
 * @param {{ additional_instructions?: string }} config the initialized agent of this turn
 * @param {string | null} note
 */
function addModelNote(config, note) {
  if (note != null) {
    config.additional_instructions = [config.additional_instructions ?? '', note]
      .filter(Boolean)
      .join('\n\n');
  }
}

/**
 * TENANT-ONLY: applies the conversation's or the project's model choice to the stored agent of this turn.
 *
 * The conversation's choice is the stored one; a conversation that does not exist yet (its first turn) has none, so the
 * choice the composer sent in the body stands in for it, and `persist` is that value for the save of the new conversation.
 * Nothing in the body counts for a conversation that exists: it changes through its own route, except one regenerated answer:
 * `turnModelOverride`, sent with `isRegenerate`, runs that turn on another model first, is never stored, and goes
 * through the same checks as any choice. The project is the
 * conversation's stored project, or, for a new conversation, the one the body names; the lookup is scoped to the person.
 * `tenantModel.applyModelOverride` does the rest: the registry, the person's allowed list, the provider's own parameters.
 * Where no choice applies, the voice answers on `voiceModelFor`'s model: `automatic` is that reference when it is not the voice's own,
 * which the conversation records (`autoModel`) so it stays on it.
 * @param {object} params
 * @param {(user: string, projectId: string) => Promise<{ modelOverride?: string } | null>} params.getChatProject
 * @returns {Promise<{ agent: object, note: string | null, origin: object | null, applied: { source: string, ref: string, account: string | null } | null, keptOwn: boolean, persist: string | undefined, automatic: string | undefined }>}
 */
async function resolveTurnModel({
  req,
  endpointOption,
  requestConversation,
  storedAgent,
  getChatProject,
}) {
  const isNew = requestConversation == null;
  const bodyChoice = typeof req.body?.modelOverride === 'string' ? req.body.modelOverride : null;
  const conversationRef = isNew ? bodyChoice : requestConversation.modelOverride;
  const turnRef =
    !isNew && req.body?.isRegenerate === true && typeof req.body?.turnModelOverride === 'string'
      ? req.body.turnModelOverride
      : null;
  const projectId = isNew
    ? (endpointOption.chatProjectId ?? req.body?.chatProjectId)
    : requestConversation.chatProjectId;
  let projectRef = null;
  if (typeof projectId === 'string' && projectId !== '') {
    try {
      projectRef = (await getChatProject(req.user.id, projectId))?.modelOverride ?? null;
    } catch (error) {
      logger.warn('[tenantModel] Could not read the project model', error);
    }
  }
  const result = await applyModelOverride({
    user: req.user,
    agent: storedAgent,
    candidates: [
      { source: 'turn', ref: turnRef },
      { source: 'conversation', ref: conversationRef },
      { source: 'project', ref: projectRef },
      /** A person's own agent's model (`ownAgents.js`); no other agent carries one. */
      { source: 'agent', ref: storedAgent?.ownModel },
    ],
    req,
  });
  const applied = result.applied;
  /** The account the person picked reaches `subscriptionFetch` through `req.user` (the object the model clients are built from);
   *  cleared when none was picked, so nothing of an earlier turn stays. It only ever comes from a reference `holds` validated. */
  if (req.user != null) {
    if (applied?.account != null) {
      req.user.subscriptionAccount = applied.account;
    } else {
      delete req.user.subscriptionAccount;
    }
  }
  /** A new conversation keeps its choice only when it is the one that ran: a refused one is not stored. */
  const persist =
    isNew && bodyChoice != null && applied?.source === 'conversation' ? bodyChoice : undefined;
  /** The voice's own model chosen by name applies nothing, and is a choice all the same. */
  const own = refOfAgent(storedAgent);
  const keptOwn =
    applied == null &&
    [turnRef, conversationRef, projectRef, storedAgent?.ownModel].some(
      (ref) => ref?.split('#')[0] === own,
    );
  /** What else this turn asks the service a model for: the summaries and, for a new conversation, the title, which is judged on the
   *  voice's model whatever the chat chose (`titleModelFor`): with no `chat`, on what the voice is answered. */
  const beside = (chat, account) => [
    ...(req.config?.summarization?.enabled === false ? [] : [{ job: 'summaries', account }]),
    ...(isNew ? [{ job: 'titles', chat, own, account, route: true }] : []),
  ];
  /** A choice of the voice's own model is not looked for elsewhere: on a plan where nothing of the person's serves it, the turn is
   *  refused, and the title is not asked for (`titleConvo`). */
  if (
    keptOwn &&
    req.user != null &&
    resolveRef(own)?.providerKind === 'subscription' &&
    !(await mayPick(req.user, own))
  ) {
    req.user.subscriptionRefusal = 'not_held';
  }
  const auto = requestConversation?.autoModel;
  const voice =
    applied != null || keptOwn || req.user == null
      ? null
      : await voiceModelFor({
          user: req.user,
          agent: storedAgent,
          appConfig: req.config,
          kept: auto?.agent_id === storedAgent.id ? auto.ref : undefined,
          beside: beside(),
        });
  if (voice == null && req.user != null && own != null && settingsConfigured()) {
    const others = beside(own, applied?.account ?? undefined);
    if (others.length > 0) {
      askTurn(req.user, others);
    }
  }
  const agent = voice?.agent ?? result.agent;
  if (agent !== storedAgent && endpointOption.model_parameters?.model != null) {
    endpointOption.model_parameters = {
      ...endpointOption.model_parameters,
      model: agent.model,
    };
  }
  return {
    agent,
    automatic: voice?.ref,
    note: result.note,
    origin: result.origin,
    applied,
    keptOwn,
    persist,
  };
}

module.exports = {
  EFFORT_KEYS,
  effortModels,
  resolveTurnModel,
  resolveRef,
  refOfAgent,
  mayPick,
  overrideRefusal,
  modelChoicesOf,
  pickerOf,
  voiceIdOf,
  onModel,
  modelLabelsOf,
  applyModelOverride,
  addModelNote,
  withoutModelOverride,
  parametersFor,
  speaksAnthropic,
};
