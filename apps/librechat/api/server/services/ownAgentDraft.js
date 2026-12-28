/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("From one sentence").
 *
 * The sheet of an agent prepared from one sentence of the person's (`POST /api/tenant/agents/draft { sentence }`): one model
 * call on their model for the `agentDraft` job, with no conversation and nothing created. What the model is told and what is
 * kept of its answer is `ownAgentDraftRules.js`; here are the person's connectors, names and model, and the call. What the
 * model answers is never logged.
 */
const { logger, personAgentNameKey } = require('@librechat/data-schemas');
const { SYSTEM, requestOf, sheetFrom, unprepared } = require('./ownAgentDraftRules');
const { offeredLevels, connectorAbout } = require('./ownAgentLevels');
const agents = require('./tenantOwnAgents');
const tenantChoices = require('./tenantChoices');

/** The job of `src/providers/model-jobs.mjs` whose model writes the sheet, and the usage ledger's label of the call. */
const JOB = 'agentDraft';
const USAGE_CONTEXT = 'agent-draft';
const TIMEOUT_MS = 30_000;

/** `name`, or the first `<name> <n>` no other agent has. */
function freeName(name, taken) {
  const key = personAgentNameKey(name);
  return taken.some((other) => personAgentNameKey(other) === key)
    ? agents.copyName(
        name,
        taken.map((other) => ({ name: other })),
      )
    : name;
}

/** The connectors `user` could give an agent now, as the model is told of them. */
async function offeredTo(user, config) {
  const req = { user, config };
  const reachable = await agents.reachableConnectors(user);
  const levels = await offeredLevels(req, reachable);
  return Object.entries(reachable)
    .filter(([server]) => levels[server].levels.length > 0)
    .map(([server, { title }]) => {
      const about = connectorAbout(req, server);
      return {
        id: server,
        name: title || server,
        ...(about && { about }),
        levels: levels[server].levels,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The model this person's drafts are written by: what Settings says is theirs, else the installation's; null with none. */
async function modelFor(user) {
  if (tenantChoices.settingsConfigured()) {
    return (await tenantChoices.fetchJobModel(user, JOB))?.ref ?? null;
  }
  try {
    return JSON.parse(process.env.TENANT_AGENT_DRAFT || 'null')?.model || null;
  } catch {
    return null;
  }
}

/** The model call, required when a sheet is first prepared and not at load: it reaches the Config service. */
const completeForPerson = (...args) => require('./quickPrompts/model').completeForPerson(...args);

/**
 * One sheet for one sentence, with one model call and never a second.
 * @param {object} params
 * @param {object} params.user the verified session's user
 * @param {object} params.config the request's app configuration
 * @param {string} params.sentence trimmed and within its length
 * @param {AbortSignal} params.signal aborted when the person leaves
 * @param {number} [params.timeoutMs]
 * @returns {Promise<{ sheet: object, asked: Record<string, { level: string | null, words: string, needsWrite?: true }>, failed?: true }>}
 */
async function prepareSheet({ user, config, sentence, signal, timeoutMs = TIMEOUT_MS }) {
  const said = sentence.normalize('NFC');
  const [connectors, taken, model] = await Promise.all([
    offeredTo(user, config),
    agents.takenNames(user, config),
    modelFor(user),
  ]);
  if (!model || signal.aborted) {
    return unprepared(said);
  }
  let raw;
  try {
    ({ text: raw } = await completeForPerson(
      {
        system: SYSTEM,
        user: requestOf({ connectors, taken, sentence: said }),
        model,
        context: USAGE_CONTEXT,
        quick: true,
        noRetry: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        /* A call cut off is metered all the same. */
        ledger: {},
      },
      user,
    ));
  } catch (error) {
    logger.warn(`[own agents] no sheet could be prepared: ${error?.code ?? error?.name}`);
    return unprepared(said);
  }
  return sheetFrom({ raw, sentence: said, connectors, freeName: (name) => freeName(name, taken) });
}

module.exports = { prepareSheet };
