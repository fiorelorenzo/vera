/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("One builder").
 *
 * With `VERA_OWN_AGENTS` on there is one builder, the Agents page, and the head's agent builder is closed: the routes that
 * make, change, copy or share an agent answer only to the installation's agent sync, and no person is offered an agent that
 * is neither the installation's nor their own. With it off nothing here refuses or narrows anything.
 *
 * The sync is told from a person by two things together: its request says so (`x-vera-sync`, which every script of the
 * installation that reads or writes agents sends, `src/shared/head-agents.mjs`), and its account is an administrator that
 * holds the installation's agents (before the first sync made one, any administrator). The header alone tells the sync's run
 * from the owner's browser, where a password installation's sync signs in as the owner.
 */
const { Types } = require('mongoose');
const { personLanguage } = require('@librechat/api');
const { OWN_AGENT_PREFIX, installationWork } = require('@librechat/data-schemas');
const { SystemRoles, stripAgentIdSuffix, isMessageFileUpload } = require('librechat-data-provider');

const db = () => require('~/models');

const SYNC_HEADER = 'x-vera-sync';
/** The category of a voice's helper, which the sync writes and nobody picks. */
const HELPER_CATEGORY = 'helper';

const CLOSED = {
  en: 'Agents are made and changed on the Agents page.',
  it: 'Gli agenti si creano e si modificano dalla pagina Agenti.',
};

const oneBuilder = () => process.env.VERA_OWN_AGENTS === 'true';

/** The agents of the installation's voices: what the render told the head, and what its list of voices names. */
function installationAgentIds(config) {
  const { voiceAgentIds } = require('./tenantVoices');
  const ids = voiceAgentIds(config?.modelSpecs);
  try {
    for (const id of Object.keys(JSON.parse(process.env.TENANT_VOICE_AGENTS || '{}'))) {
      ids.add(id);
    }
  } catch {
    /* A map that does not read names no voice. */
  }
  return [...ids];
}

/** Whether the request is the installation's agent sync. */
async function isSync(req) {
  if (req.headers[SYNC_HEADER] !== '1' || req.user?.role !== SystemRoles.ADMIN) {
    return false;
  }
  const ids = installationAgentIds(req.config);
  if (ids.length === 0) {
    return true;
  }
  const voices = await installationWork('installation-record', () =>
    db().getAgents({ id: { $in: ids } }, { author: 1 }),
  );
  return (
    voices.length === 0 || voices.some((voice) => String(voice.author) === String(req.user.id))
  );
}

const refuse = (req, res) =>
  res
    .status(403)
    .json({ error: 'tenant_builder_closed', message: CLOSED[personLanguage(req.headers)] });

/** For a route of the old builder the sync needs: it alone passes. */
async function syncOnly(req, res, next) {
  try {
    if (!oneBuilder() || (await isSync(req))) {
      return next();
    }
    return refuse(req, res);
  } catch (error) {
    return next(error);
  }
}

/** For a route of the old builder nothing needs any more. */
const noBuilder = (req, res, next) => (oneBuilder() ? refuse(req, res) : next());

/**
 * Whether a request would write the knowledge of an agent of the old builder, which only that builder did: an upload that
 * is no message's attachment, or a removal. An agent's own files are the sync's to keep.
 * @param {import('express').Request} req
 * @param {{ agent_id?: string, message_file?: boolean | string }} metadata what the request says of the file
 */
async function writesClosedAgent(req, { agent_id: agentId, message_file: messageFile }) {
  return (
    oneBuilder() &&
    typeof agentId === 'string' &&
    agentId.startsWith('agent_') &&
    !isMessageFileUpload(messageFile) &&
    !(await isSync(req))
  );
}

/**
 * The agents `req.user` is offered, as a condition on the agent documents: the installation's, and their own that the import
 * has not turned into one of their agents.
 */
const offeredFilter = (req) => ({
  $or: [
    { id: { $in: installationAgentIds(req.config) } },
    { category: HELPER_CATEGORY },
    { author: new Types.ObjectId(req.user.id), 'imported.record': null },
  ],
});

/**
 * Whether a turn of `req.user`'s may run `agent`: the installation's, or one of theirs, brought over or not (a question
 * left open on it is still answered). An agent somebody shared with them no longer runs for them.
 * @param {import('express').Request} req
 * @param {{ id: string, category?: string, author?: unknown }} agent the stored document
 */
function runsFor(req, agent) {
  return (
    !oneBuilder() ||
    String(agent.id).startsWith(OWN_AGENT_PREFIX) ||
    agent.category === HELPER_CATEGORY ||
    String(agent.author) === String(req.user?.id) ||
    installationAgentIds(req.config).includes(agent.id)
  );
}

/** Whether every agent named that exists may run for `req.user`. */
async function runsAll(req, agentIds) {
  const agents = await installationWork('grant-check', () =>
    db().getAgents(
      { id: { $in: agentIds.map((id) => stripAgentIdSuffix(id)) } },
      { id: 1, author: 1, category: 1 },
    ),
  );
  return agents.every((agent) => runsFor(req, agent));
}

/**
 * `load` for an agent another one delegates or hands off to: one that no longer runs for the person is not there.
 * @template {unknown[]} A
 * @param {import('express').Request} req
 * @param {(...args: A) => Promise<{ id: string, category?: string, author?: unknown } | null>} load
 */
const runnableOnly =
  (req, load) =>
  async (...args) => {
    const agent = await load(...args);
    return agent && !runsFor(req, agent) ? null : agent;
  };

/**
 * `entries` (favourites, presets) without those of an agent the person is not offered. One that names no agent, or an agent
 * that is not there, is left as it is.
 * @template E
 * @param {import('express').Request} req
 * @param {E[]} entries
 * @param {(entry: E) => string | null | undefined} agentIdOf
 * @returns {Promise<E[]>}
 */
async function onlyOffered(req, entries, agentIdOf) {
  if (!oneBuilder()) {
    return entries;
  }
  const named = [
    ...new Set(
      entries.map(agentIdOf).filter((id) => typeof id === 'string' && id.startsWith('agent_')),
    ),
  ];
  if (named.length === 0) {
    return entries;
  }
  const [stored, offered] = await installationWork('grant-check', () =>
    Promise.all([
      db().getAgents({ id: { $in: named } }, { id: 1 }),
      db().getAgents({ $and: [{ id: { $in: named } }, offeredFilter(req)] }, { id: 1 }),
    ]),
  );
  const open = new Set(offered.map((agent) => agent.id));
  const hidden = new Set(stored.map((agent) => agent.id).filter((id) => !open.has(id)));
  return entries.filter((entry) => !hidden.has(agentIdOf(entry)));
}

module.exports = {
  SYNC_HEADER,
  oneBuilder,
  installationAgentIds,
  isSync,
  syncOnly,
  noBuilder,
  refuse,
  writesClosedAgent,
  offeredFilter,
  runsFor,
  runsAll,
  runnableOnly,
  onlyOffered,
};
