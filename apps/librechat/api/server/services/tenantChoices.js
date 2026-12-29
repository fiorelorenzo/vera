/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What one person may pick and what a job of theirs runs on, asked of the Settings service at the moment it matters
 * (`docs/develop/servers/settings.md`, loopback): `GET /v1/accounts/choices`, the picker's groups, one per plan account or API key the person
 * may use, each with the models they hold on it; `GET /v1/accounts/model`, the model of one job. The person is the signed identity of
 * the verified session (`tenantIdentity.js`, audience `settings`); nothing the browser sends names them. Never cached: taking a grant
 * away applies on the next call.
 *
 * Fail closed: no address, no key, no signable identity, a slow or failing service, or an answer of another shape is `null`,
 * and `null` means nothing may be picked and no job has a model. The voices' faces (`GET /v1/face`) are asked the same way, with a
 * shorter wait, since the startup config waits for them.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { holdTeamConnectors } = require('~/server/services/teamConnectors');

const AUDIENCE = 'settings';
const TIMEOUT_MS = 5000;
/** The startup config waits for this one, so a service that hangs costs a page this long at most. */
const FACE_TIMEOUT_MS = 1500;

/** Where the Settings service answers and the key it wants, or null on an installation that runs none (`features.settings`). */
function settingsService() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/** Whether there is a Settings service to ask at all: a service that does not answer is still configured. */
const settingsConfigured = () => settingsService() !== null;

/**
 * When a question of a request last timed out, by its `user` object, which lives as long as it. A question asked within the next
 * `TIMEOUT_MS` is not sent; one already in flight, or asked later, waits for a hanging service again.
 * @type {WeakMap<object, number>}
 */
const timedOut = new WeakMap();

/** The service's JSON answer to `path` asked as `user` (a POST of `body` where one is given), or null when it cannot be told. */
async function ask(user, path, body, timeoutMs = TIMEOUT_MS) {
  const service = settingsService();
  if (service === null || Date.now() - (timedOut.get(user) ?? -Infinity) < TIMEOUT_MS) {
    return null;
  }
  /* What their teams give them is signed with them, for a person no request loaded too (a round). */
  await holdTeamConnectors(user);
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return null;
  }
  try {
    const response = await fetch(`${service.base}${path}`, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${service.key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...identity,
      },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch (error) {
    logger.warn(`[tenantChoices] the Settings service could not be asked: ${error.message}`);
    /* The faces' shorter wait says nothing of the service being too slow for a question. */
    if (error.name === 'TimeoutError' && timeoutMs === TIMEOUT_MS && user != null) {
      timedOut.set(user, Date.now());
    }
    return null;
  }
}

/**
 * The model picker of `user`: `groups`, what they may pick, as `TModelChoiceGroup[]` (`packages/data-provider/src/config.ts`),
 * `voices`, the model each voice on a plan, or with a model they chose, answers them with, `{ <voice id>: reference }`, and `chosen`,
 * those of `voices` they chose; null when it cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @returns {Promise<{ groups: object[], voices: Record<string, string>, chosen: string[] } | null>}
 */
async function fetchPicker(user) {
  const answer = await ask(user, '/v1/accounts/choices');
  return Array.isArray(answer?.groups)
    ? { groups: answer.groups, voices: answer.voices ?? {}, chosen: answer.chosen ?? [] }
    : null;
}

/**
 * The groups `user` may pick from, or null when they cannot be told (`fetchPicker`).
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @returns {Promise<object[] | null>}
 */
async function fetchChoices(user) {
  return (await fetchPicker(user))?.groups ?? null;
}

/**
 * The model `job` of `user`'s runs on (`resolveModel`, `src/providers/model-jobs.mjs`): `{ job, ref, source }`, or
 * `{ job, ref: null, reason }` where the job stopped, or null when it cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @param {string} job a job's id in the table of Settings (`writing`, `voice:<id>`, ...)
 * @param {object} [turn]
 * @param {string | null} [turn.chat] the model the conversation runs on
 * @param {string | null} [turn.own] the model of the conversation's voice, which needs no grant on an API key
 * @param {string | null} [turn.kept] the model Vera picked for this chat, which it stays on while the person may use it
 * @param {string | null} [turn.account] the plan account picked with it
 * @param {(string | null)[]} [turn.exclude] models that may not be picked
 * @param {boolean} [turn.talking] the job is a chat with the voice it names
 * @param {boolean} [turn.route] answer the accounts a plan model may spend too (`route`)
 * @param {boolean} [turn.background] nobody is waiting for the job: it answers `window` while the plan is nearly used up
 */
async function fetchJobModel(
  user,
  job,
  { chat, own, kept, account, exclude = [], talking, route, background } = {},
) {
  const query = new URLSearchParams({ job });
  const flags = {
    talking: talking ? '1' : '',
    route: route ? '1' : '',
    background: background ? '1' : '',
  };
  for (const [name, value] of Object.entries({ chat, own, kept, account, ...flags })) {
    if (value) {
      query.set(name, value);
    }
  }
  for (const ref of exclude) {
    if (ref) {
      query.append('not', ref);
    }
  }
  const answer = await ask(user, `/v1/accounts/model?${query}`);
  return answer?.job === job ? answer : null;
}

/**
 * The models of several jobs of `user`'s in one question (`POST /v1/accounts/models`): an answer for each of `jobs`, as `fetchJobModel`
 * gives it, in their order; null when it cannot be told. A job that names no `chat` after one with `talking` takes the model that voice
 * was answered.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @param {{ job: string, chat?: string | null, own?: string | null, kept?: string | null, account?: string | null, talking?: boolean, route?: boolean }[]} jobs
 * @returns {Promise<object[] | null>}
 */
async function fetchTurnModels(user, jobs) {
  const reply = await ask(user, '/v1/accounts/models', { jobs });
  return Array.isArray(reply?.answers) ? reply.answers : null;
}

/**
 * Keeps what `route` answered together with the model (`fetchJobModel` with `route`) for the model client's first call, which would
 * otherwise ask for it again (`subscriptionFetch`, which takes it once and within seconds).
 * @param {{ subscriptionRoutes?: Record<string, object> }} user the object the model clients are built from
 * @param {{ providerKind?: string, modelId: string, account?: string | null }} target the model the run takes
 * @param {{ service?: string, accounts?: { prefix?: string }[] } | undefined} route the answer's `route`
 * @param {string | null | undefined} account the account the route was asked with
 */
function keepRoute(user, target, route, account) {
  const prefixes = (route?.accounts ?? []).map((entry) => entry.prefix).filter(Boolean);
  if (user == null || prefixes.length === 0) {
    return;
  }
  user.subscriptionRoutes = {
    ...user.subscriptionRoutes,
    [`${route.service}/${target.modelId}`]: { at: Date.now(), account: account ?? null, prefixes },
  };
}

/**
 * Whether Vera's own rounds are on for the installation and how often she looks: `{ on, everyMinutes }`, or null when it
 * cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 */
async function fetchInitiative(user) {
  const answer = await ask(user, '/v1/initiative');
  return typeof answer?.on === 'boolean' && Number.isInteger(answer.everyMinutes) ? answer : null;
}

/**
 * The probes of the voices `user` may use (`GET /v1/initiative/sources`), or null when they cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 */
async function fetchInitiativeSources(user) {
  const answer = await ask(user, '/v1/initiative/sources');
  return Array.isArray(answer?.voices) ? answer.voices : null;
}

/**
 * How the faces are drawn and what each voice wears, as the configuration says now (`GET /v1/face`), unchecked: `{ style, looks }`,
 * `{}` where it has no faces to say, or null when it cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 */
const fetchFace = (user) => ask(user, '/v1/face', undefined, FACE_TIMEOUT_MS);

/**
 * Of the tools the servers of a voice list, those a round of it may call (`POST /v1/initiative/reads`), by server; null when it
 * cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 * @param {string} voice
 * @param {Record<string, { name: string, readOnly: boolean }[]>} tools
 */
async function fetchInitiativeReads(user, voice, tools) {
  const answer = await ask(user, '/v1/initiative/reads', { voice, tools });
  return answer?.reads && typeof answer.reads === 'object' ? answer.reads : null;
}

/**
 * What a person's own agent may use of the connector tools listed (`POST /v1/agents/tools`), by server; null when it cannot
 * be told.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 * @param {Record<string, { name: string, readOnly: boolean }[]>} tools
 * @returns {Promise<Record<string, { reads: string[], prepares: string[], judged: string[], denied: string[], writeOnly?: boolean }> | null>}
 */
async function fetchAgentConnectorTools(user, tools) {
  const answer = await ask(user, '/v1/agents/tools', { tools });
  return answer?.servers && typeof answer.servers === 'object' ? answer.servers : null;
}

/**
 * Whether a person's own agent at `level` may make this call (`POST /v1/agents/call`); null when it cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 * @param {{ server: string, tool: string, args: object, readOnly: boolean, level: 'read' | 'prepare' }} call
 * @returns {Promise<boolean | null>}
 */
async function fetchAgentCall(user, call) {
  const answer = await ask(user, '/v1/agents/call', call);
  return typeof answer?.allowed === 'boolean' ? answer.allowed : null;
}

module.exports = {
  fetchAgentCall,
  fetchAgentConnectorTools,
  fetchFace,
  fetchInitiativeReads,
  fetchChoices,
  fetchJobModel,
  fetchTurnModels,
  fetchPicker,
  fetchInitiative,
  fetchInitiativeSources,
  keepRoute,
  settingsConfigured,
};
