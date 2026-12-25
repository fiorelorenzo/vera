/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * What one person may pick and what a job of theirs runs on, asked of the Settings service at the moment it matters
 * (`docs/servers/settings.md`, loopback): `GET /v1/accounts/choices`, the picker's groups, one per plan account or API key the person
 * may use, each with the models they hold on it; `GET /v1/accounts/model`, the model of one job. The person is the signed identity of
 * the verified session (`tenantIdentity.js`, audience `settings`); nothing the browser sends names them. Never cached: taking a grant
 * away applies on the next call.
 *
 * Fail closed: no address, no key, no signable identity, a slow or failing service, or an answer of another shape is `null`,
 * and `null` means nothing may be picked and no job has a model.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const AUDIENCE = 'settings';
const TIMEOUT_MS = 5000;

/** Where the Settings service answers and the key it wants, or null on an installation that runs none (`features.settings`). */
function settingsService() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/** Whether there is a Settings service to ask at all: a service that does not answer is still configured. */
const settingsConfigured = () => settingsService() !== null;

/** The service's JSON answer to `path` asked as `user`, or null when it cannot be told. */
async function ask(user, path) {
  const service = settingsService();
  if (service === null) {
    return null;
  }
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return null;
  }
  try {
    const response = await fetch(`${service.base}${path}`, {
      headers: { accept: 'application/json', authorization: `Bearer ${service.key}`, ...identity },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch (error) {
    logger.warn(`[tenantChoices] the Settings service could not be asked: ${error.message}`);
    return null;
  }
}

/**
 * The groups `user` may pick from, as `TModelChoiceGroup[]` (`packages/data-provider/src/config.ts`), or null when they cannot be
 * told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @returns {Promise<object[] | null>}
 */
async function fetchChoices(user) {
  const answer = await ask(user, '/v1/accounts/choices');
  return Array.isArray(answer?.groups) ? answer.groups : null;
}

/**
 * The model `job` of `user`'s runs on (`resolveModel`, `src/providers/model-jobs.mjs`): `{ job, ref, source }`, or
 * `{ job, ref: null, reason }` where the job stopped, or null when it cannot be told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @param {string} job a job's id in the table of Settings (`writing`, `voice:<id>`, ...)
 * @param {object} [turn]
 * @param {string} [turn.choice] the model `user` chose for this job
 * @param {string | null} [turn.chat] the model the conversation runs on
 * @param {string | null} [turn.own] the model of the conversation's voice, which needs no grant on an API key
 * @param {string | null} [turn.account] the plan account picked with it
 * @param {(string | null)[]} [turn.exclude] models that may not be picked
 * @param {boolean} [turn.background] nobody is waiting for the job: it answers `window` while the plan is nearly used up
 */
async function fetchJobModel(
  user,
  job,
  { choice, chat, own, account, exclude = [], background } = {},
) {
  const query = new URLSearchParams({ job });
  if (background) {
    query.set('background', '1');
  }
  for (const [name, value] of Object.entries({ choice, chat, own, account })) {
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

module.exports = {
  fetchChoices,
  fetchJobModel,
  fetchInitiative,
  fetchInitiativeSources,
  settingsConfigured,
};
