/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents made with the old builder").
 *
 * With one builder (`VERA_OWN_AGENTS`), an agent a person made with the old one is left as it is and keeps running where it
 * already does. The Agents page lists it for its author, who may copy it into the new sheet or delete it. Nothing here
 * writes one, and nothing moves to the copy.
 *
 * An agent is listed only where it is positively the asker's: they are its author, it is none the installation ever synced
 * (`TENANT_SYNCED_AGENTS`, every id of the sync's `agents.json`, removed ones too), no helper, no base, and no role of the
 * installation was let at it. A head told of no synced agent lists nothing: on a password installation the sync signs in as
 * a person, so the author alone does not tell their agents from the voices.
 */
const mongoose = require('mongoose');
const {
  logger,
  installationWork,
  OWN_BASE_CATEGORY,
  OWN_DRAFT_CATEGORY,
} = require('@librechat/data-schemas');
const {
  Constants,
  ResourceType,
  PrincipalType,
  actionDelimiter,
  EToolResources,
  normalizeServerName,
  splitMCPToolKey,
} = require('librechat-data-provider');
const { LIMITS, truncate } = require('./tenantAgentParts');
const { isServiceServer } = require('./tenantAccess');
const { oneBuilder } = require('./tenantBuilder');
const ownAgents = require('./ownAgents');

const db = () => require('~/models');

const NOT_A_PERSONS = new Set(['helper', OWN_BASE_CATEGORY, OWN_DRAFT_CATEGORY]);

/** Every agent id the installation's sync ever made, as the render told the head. */
function syncedIds() {
  try {
    return new Set(JSON.parse(process.env.TENANT_SYNCED_AGENTS || '[]'));
  } catch {
    return new Set();
  }
}

/** The stored documents of the old builder's agents that are `user`'s; with `id`, that one alone. */
async function oldAgents(user, id) {
  const synced = syncedIds();
  if (!oneBuilder() || synced.size === 0) {
    return [];
  }
  return installationWork('grant-check', async () => {
    const author = new mongoose.Types.ObjectId(user.id);
    const theirs = (await db().getAgents(id === undefined ? { author } : { author, id })).filter(
      (agent) =>
        !synced.has(agent.id) &&
        !ownAgents.isOwnAgentId(agent.id) &&
        !NOT_A_PERSONS.has(agent.category),
    );
    if (theirs.length === 0) {
      return theirs;
    }
    const byRole = await mongoose.models.AclEntry.distinct('resourceId', {
      resourceType: ResourceType.AGENT,
      principalType: PrincipalType.ROLE,
      resourceId: { $in: theirs.map((agent) => agent._id) },
    });
    const shared = new Set(byRole.map(String));
    return theirs.filter((agent) => !shared.has(String(agent._id)));
  });
}

const listOld = async (user) =>
  (await oldAgents(user))
    .map((agent) => ({ id: agent.id, name: agent.name || agent.id }))
    .sort((a, b) => a.name.localeCompare(b.name));

async function oldAgent(user, id) {
  const [agent] = typeof id === 'string' ? await oldAgents(user, id) : [];
  if (!agent) {
    const { AgentRefusal } = require('./tenantOwnAgents');
    throw new AgentRefusal(404, 'not_found', 'there is no such agent');
  }
  return agent;
}

/** The old builder's delete, for its author. */
async function deleteOld(user, id) {
  const agent = await oldAgent(user, id);
  await db().deleteAgent({ id: agent.id, author: user.id });
}

/** The servers whose tools `agent` holds, the installation's own services aside, which every agent has. */
function serversOf(agent) {
  const named = (agent.tools ?? [])
    .filter((tool) => tool.includes(Constants.mcp_delimiter))
    .map((tool) =>
      tool.slice(tool.lastIndexOf(Constants.mcp_delimiter) + Constants.mcp_delimiter.length),
    );
  return [...new Set([...named, ...(agent.mcpServerNames ?? [])])].filter(
    (server) => server && !isServiceServer(server),
  );
}

/**
 * The smallest level that covers the tools `agent` held of `server`; null where the service did not say what they do.
 */
async function levelOf(req, agent, server) {
  const { allowed } = require('./ownAgentLevels');
  const calls = (agent.tools ?? [])
    .filter((key) => key.endsWith(`${Constants.mcp_delimiter}${server}`))
    .map((key) => ({
      key,
      server,
      upstream: splitMCPToolKey(key, [normalizeServerName(server)])[0],
    }));
  const whole = [Constants.mcp_all, Constants.mcp_server];
  if (calls.length === 0 || calls.some(({ upstream }) => whole.includes(upstream))) {
    return 'write';
  }
  for (const level of ['read', 'prepare']) {
    const { kept, unchecked } = await allowed(req, new Map([[server, level]]), calls);
    if (unchecked.length > 0) {
      return null;
    }
    if (kept.size === calls.length) {
      return level;
    }
  }
  return 'write';
}

/** What of the old agent a sheet cannot hold, as codes the sheet words. */
function without(agent) {
  const tools = agent.tools ?? [];
  const files = [EToolResources.file_search, EToolResources.context, EToolResources.ocr];
  const code = [EToolResources.execute_code, EToolResources.code_interpreter];
  const attached = Object.values(agent.tool_resources ?? {}).some(
    (resource) => resource?.file_ids?.length > 0,
  );
  const holds = {
    files: attached || tools.some((tool) => files.includes(tool)),
    actions: agent.actions?.length > 0 || tools.some((tool) => tool.includes(actionDelimiter)),
    code: tools.some((tool) => code.includes(tool)),
    subagents:
      (agent.subagents?.enabled &&
        (agent.subagents.agent_ids?.length || agent.subagents.graphs?.length)) ||
      agent.edges?.length > 0 ||
      agent.agent_ids?.length > 0,
    memory: agent.memory_scope === 'agent',
    picture: Boolean(agent.avatar?.filepath),
    instructions:
      Boolean(agent.instructionsPrompt) ||
      String(agent.instructions ?? '').length > LIMITS.instructions,
  };
  return Object.keys(holds).filter((code_) => holds[code_]);
}

/** The model of the old agent as a choice the person may still make; null where it is the first agent's or not theirs. */
async function modelOf(user, agent) {
  const first = await ownAgents.installationFirstAgent();
  if (agent.provider === first?.provider && agent.model === first?.model) {
    return null;
  }
  const { refOfAgent, mayPick } = require('./tenantModel');
  const { fetchChoices } = require('./tenantChoices');
  const ref = refOfAgent(agent);
  return ref && (await mayPick(user, ref, (await fetchChoices(user)) ?? [])) ? ref : null;
}

/** A sheet for a new agent filled from the old one `id`, kept as the person's draft, unsaved. */
async function draftOld(req, id) {
  const { user } = req;
  const agents = require('./tenantOwnAgents');
  const agent = await oldAgent(user, id);
  const reachable = await agents.reachableConnectors(user);
  const connectors = [];
  const unchecked = [];
  const dropped = [];
  for (const server of serversOf(agent)) {
    if (!Object.hasOwn(reachable, server) || connectors.length >= LIMITS.connectors) {
      dropped.push(server);
      continue;
    }
    const level = await levelOf(req, agent, server).catch((error) => {
      logger.warn(`[own agents] what ${server} does could not be asked: ${error?.message}`);
      return null;
    });
    if (level) {
      connectors.push({ server, level });
    } else {
      unchecked.push(server);
    }
  }
  const taken = (await db().listPersonAgents(user.id)).map((record) => record.name);
  const name = truncate(
    String(agent.name ?? '')
      .replace(/[\s\u0085]+/g, ' ')
      .trim(),
    LIMITS.name,
  );
  await agents.makeDraft(user, { empty: true });
  const made = await agents.changeDraft(user, {
    ...(name && { name: agents.freeName(name, taken) }),
    instructions: truncate(String(agent.instructions ?? '').trim(), LIMITS.instructions),
    model: await modelOf(user, agent),
    connectors,
  });
  return {
    draft: made.draft,
    dropped: [...dropped, ...made.dropped],
    without: without(agent),
    unchecked,
  };
}

module.exports = { listOld, deleteOld, draftOld };
