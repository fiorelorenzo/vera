/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents made with the old builder").
 *
 * With one builder (`VERA_OWN_AGENTS`), an agent a person made with the old one is left as it is and keeps running where it
 * already does. The Agents page lists it for its author, who may copy it into the new sheet or delete it. Nothing here
 * writes one, and nothing moves to the copy.
 *
 * An agent is listed only where it is positively the asker's: they are its author, it is none the installation ever synced
 * (`TENANT_SYNCED_AGENTS`, every id of the sync's `agents.json`, removed ones too), no helper and no base. A head told of no
 * synced agent lists nothing: on a password installation the sync signs in as a person, so the author alone does not tell
 * their agents from the voices. Nor is one made since the head started listed: no person makes an agent of the old builder
 * now, so it is one the sync has just made and the head was not told of yet. One shared with a role is listed and is not
 * the author's to delete, since a whole role uses it.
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
  Tools,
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

const STARTED = new Date(Date.now() - process.uptime() * 1000);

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
    return (await db().getAgents(id === undefined ? { author } : { author, id })).filter(
      (agent) =>
        !synced.has(agent.id) &&
        /* The asker's own are in their read: `ownAgentDoor.ts` keeps other people's from it, not theirs. */
        !ownAgents.isOwnAgentId(agent.id) &&
        !NOT_A_PERSONS.has(agent.category) &&
        !(agent.createdAt >= STARTED),
    );
  });
}

/**
 * Who else holds a grant on each of `agents`: whether a role does, and how many other people do, by name, through a group
 * or because everyone does.
 * @returns {Promise<Map<string, { byRole: boolean, others: number }>>} by the document's id
 */
async function sharing(user, agents) {
  if (agents.length === 0) {
    return new Map();
  }
  return installationWork('grant-check', async () => {
    const { AclEntry, Group, User } = mongoose.models;
    const entries = await AclEntry.find(
      { resourceType: ResourceType.AGENT, resourceId: { $in: agents.map(({ _id }) => _id) } },
      { resourceId: 1, principalType: 1, principalId: 1 },
    ).lean();
    const groupIds = entries
      .filter(({ principalType }) => principalType === PrincipalType.GROUP)
      .map(({ principalId }) => principalId);
    const groups = groupIds.length
      ? await Group.find({ _id: { $in: groupIds } }, { memberIds: 1 }).lean()
      : [];
    const members = new Map(groups.map((group) => [String(group._id), group.memberIds ?? []]));
    const own = await User.findById(user.id, { idOnTheSource: 1 }).lean();
    const mine = new Set([user.id, own?.idOnTheSource].filter(Boolean));
    const everyoneElse = entries.some(({ principalType }) => principalType === PrincipalType.PUBLIC)
      ? await User.countDocuments({ _id: { $ne: user.id } })
      : 0;
    return new Map(
      agents.map(({ _id }) => {
        const held = entries.filter(({ resourceId }) => String(resourceId) === String(_id));
        const people = new Set(
          held.flatMap(({ principalType, principalId }) => {
            if (principalType === PrincipalType.USER) {
              return [String(principalId)];
            }
            return principalType === PrincipalType.GROUP
              ? (members.get(String(principalId)) ?? [])
              : [];
          }),
        );
        mine.forEach((each) => people.delete(each));
        const open = held.some(({ principalType }) => principalType === PrincipalType.PUBLIC);
        return [
          String(_id),
          {
            byRole: held.some(({ principalType }) => principalType === PrincipalType.ROLE),
            others: open ? everyoneElse : people.size,
          },
        ];
      }),
    );
  });
}

async function listOld(user) {
  const agents = await oldAgents(user);
  const shared = await sharing(user, agents);
  return agents
    .map((agent) => {
      const { byRole, others } = shared.get(String(agent._id));
      return {
        id: agent.id,
        name: agent.name || agent.id,
        ...(byRole && { byRole }),
        ...(others > 0 && { others }),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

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
  if ((await sharing(user, [agent])).get(String(agent._id)).byRole) {
    const { AgentRefusal } = require('./tenantOwnAgents');
    throw new AgentRefusal(403, 'shared_with_role', 'an administrator removes the share first');
  }
  /* Before the agent, which is all that answers a second ask after a failure. */
  await db().disableSchedulesOfAgent(user.id, agent.id);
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
 * The smallest level that covers the tools `agent` held of `server` (`coveringLevel`).
 */
async function levelOf(req, agent, server) {
  const calls = (agent.tools ?? [])
    .filter((key) => key.endsWith(`${Constants.mcp_delimiter}${server}`))
    .map((key) => ({ key, upstream: splitMCPToolKey(key, [normalizeServerName(server)])[0] }));
  const whole = [Constants.mcp_all, Constants.mcp_server];
  if (calls.length === 0 || calls.some(({ upstream }) => whole.includes(upstream))) {
    return { level: 'write' };
  }
  const { coveringLevel } = require('./ownAgentLevels');
  return coveringLevel(req, server, calls);
}

/** What of the old agent a sheet cannot hold, as codes the sheet words. */
function without(agent) {
  const tools = agent.tools ?? [];
  /* MCP tools are the connectors, carried or named apart; every agent asks questions. */
  const builtIn = tools.filter(
    (tool) =>
      !tool.includes(Constants.mcp_delimiter) &&
      !tool.includes(actionDelimiter) &&
      tool !== 'ask_user_question',
  );
  const files = [EToolResources.file_search, EToolResources.context, EToolResources.ocr];
  const code = [EToolResources.execute_code, EToolResources.code_interpreter];
  const attached = Object.values(agent.tool_resources ?? {}).some(
    (resource) => resource?.file_ids?.length > 0,
  );
  const holds = {
    files: attached || tools.some((tool) => files.includes(tool)),
    web_search: builtIn.includes(Tools.web_search),
    tools: builtIn.some(
      (tool) => tool !== Tools.web_search && !files.includes(tool) && !code.includes(tool),
    ),
    skills: agent.skills?.length > 0,
    starters: agent.conversation_starters?.length > 0,
    artifacts: Boolean(agent.artifacts),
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

/**
 * The model of the old agent as a choice the person may still make: `model` is null where it is the first agent's or not
 * theirs to pick, and `lost` says the second.
 */
async function modelOf(user, agent) {
  const first = await ownAgents.installationFirstAgent();
  if (agent.provider === first?.provider && agent.model === first?.model) {
    return { model: null, lost: false };
  }
  const { refOfAgent, mayPick } = require('./tenantModel');
  const { fetchChoices } = require('./tenantChoices');
  const ref = refOfAgent(agent);
  const model = ref && (await mayPick(user, ref, (await fetchChoices(user)) ?? [])) ? ref : null;
  return { model, lost: model === null };
}

/** A sheet for a new agent filled from the old one `id`, kept as the person's draft, unsaved. */
async function draftOld(req, id) {
  const { user } = req;
  const agents = require('./tenantOwnAgents');
  const agent = await oldAgent(user, id);
  const reachable = await agents.reachableConnectors(user);
  const connectors = [];
  const unchecked = [];
  const asking = [];
  const dropped = [];
  for (const server of serversOf(agent)) {
    if (!Object.hasOwn(reachable, server) || connectors.length >= LIMITS.connectors) {
      dropped.push(server);
      continue;
    }
    const covering = await levelOf(req, agent, server).catch((error) => {
      logger.warn(`[own agents] what ${server} does could not be asked: ${error?.message}`);
      return null;
    });
    if (!covering) {
      unchecked.push(server);
    } else if (covering.level === null) {
      dropped.push(server);
    } else {
      connectors.push({ server, level: covering.level });
      if (covering.asks) {
        asking.push(server);
      }
    }
  }
  const taken = (await db().listPersonAgents(user.id)).map((record) => record.name);
  const { model, lost: modelLost } = await modelOf(user, agent);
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
    model,
    connectors,
  });
  const { resolveAllMcpConfigs } = require('./MCP');
  const configs = (await resolveAllMcpConfigs(user.id, { id: user.id, role: user.role })) ?? {};
  return {
    draft: made.draft,
    /* By the name the person knows each service by, where the installation still has it. */
    dropped: [...dropped, ...made.dropped].map((server) => configs[server]?.title || server),
    without: [...without(agent), ...(modelLost ? ['model'] : [])],
    unchecked,
    asking,
  };
}

module.exports = { listOld, deleteOld, draftOld };
