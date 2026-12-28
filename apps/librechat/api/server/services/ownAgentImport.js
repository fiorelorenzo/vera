/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents made with the old builder").
 *
 * With one builder (`VERA_OWN_AGENTS`), every agent a person made with the old one becomes one of their agents, once: a record
 * and its `agent_own_` document, and their chats, schedules, favourites, presets and projects on it move to the new id. The old
 * document is not deleted: it is marked `imported`, which keeps it out of every list, and with the switch off again the head's
 * next start moves everything back to it.
 *
 * One agent is moved in the order below, and every step leaves what the next start finishes:
 *
 *   1. `claim`     the old document is marked with the id its agent will have, so that two runs can only make one;
 *   2. `record`    the record is written under that id, or left as it is where it is already there;
 *   3. `document`  its `agent_own_` document and the person's grant;
 *   4. `notice`    what it lost, noted for the person;
 *   5. `move`      chats, schedules, presets, favourites and projects to the new id;
 *   6. `done`      the old document is marked done.
 *
 * A chat with a run under way, or a question waiting for an answer, is left where it is, on the old agent, which still runs for
 * its author; a later pass moves it. One pass runs at a time across heads (a lease).
 */
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const {
  logger,
  OWN_AGENT_PREFIX,
  OWN_BASE_CATEGORY,
  installationWork,
  OWN_DRAFT_CATEGORY,
  personAgentNameKey,
} = require('@librechat/data-schemas');
const {
  Constants,
  SystemRoles,
  ResourceType,
  PrincipalType,
  PermissionBits,
  actionDelimiter,
  EToolResources,
} = require('librechat-data-provider');
const { oneBuilder, installationAgentIds } = require('./tenantBuilder');
const { LIMITS, truncate, describeConnector } = require('./tenantAgentParts');
const { tenantAccess, isServiceServer } = require('./tenantAccess');
const { isAccessEnded } = require('./accessEnded');
const { isOutsider } = require('./guestRole');
const { isOwnVoice } = require('./ownVoiceIds');
const ownAgents = require('./ownAgents');

const db = () => require('~/models');

const LEASE = { key: 'own-agent-import', ttlMs: 10 * 60_000 };
const HELPER_CATEGORY = 'helper';
/** The local part of the sync account's address where people sign in with their company (`src/install/oidc-accounts.mjs`). */
const SYNC_LOCAL_PART = 'vera-sync';
/** A run not finished, a question waiting included: its chat is not moved. */
const UNDER_WAY = new Set(['running', 'requires_action']);
/** What a pass that left something for later waits before the next one, doubled each time up to the last. */
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 30 * 60_000;

/** A pass that cannot tell something it needs now: nothing of that person's is decided, and it is asked again. */
class Later extends Error {}

/** The collaborators a spec replaces. */
const defaults = {
  config: () => require('~/server/services/Config').getAppConfig(),
  /** Whether the chat `conversationId` has a run under way or waiting for an answer. */
  busy: async (conversationId) => {
    const { GenerationJobManager } = require('@librechat/api');
    const job = await GenerationJobManager.getJobStore().getJob(conversationId);
    return UNDER_WAY.has(job?.status);
  },
  /** Called after each step of one agent's move. */
  step: async () => {},
};

/* The old builder's agents */

/** The agent documents that are neither the installation's by what they are nor a person's own of the new kind. */
const oldBuilder = (config) => ({
  id: {
    $not: new RegExp(`^${OWN_AGENT_PREFIX}`),
    $nin: installationAgentIds(config),
  },
  category: { $nin: [HELPER_CATEGORY, OWN_BASE_CATEGORY, OWN_DRAFT_CATEGORY] },
});

/**
 * Those of `agents` that are a voice the installation once had: where its sync signs in as the owner, a voice taken out of the
 * tenant file stays an agent of the owner's. Known by what the sync does to every voice and a person rarely does: shared with
 * the administrators' role, by the administrator who holds the installation's voices.
 */
async function formerVoices(agents, config) {
  const ids = installationAgentIds(config);
  if (ids.length === 0 || agents.length === 0) {
    return new Set();
  }
  const voices = await installationWork('maintenance', () =>
    db().getAgents({ id: { $in: ids } }, { author: 1 }),
  );
  const authors = new Set(voices.map((voice) => String(voice.author)));
  const theirs = agents.filter((agent) => authors.has(String(agent.author)));
  if (theirs.length === 0) {
    return new Set();
  }
  const grants = await installationWork('maintenance', () =>
    mongoose.models.AclEntry.find(
      {
        resourceType: ResourceType.AGENT,
        resourceId: { $in: theirs.map((agent) => agent._id) },
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.ADMIN,
      },
      { resourceId: 1 },
    ).lean(),
  );
  return new Set(grants.map((grant) => String(grant.resourceId)));
}

/** The agents of the old builder that match `filter`, former voices aside. */
async function oldAgents(config, filter = {}) {
  const found = await installationWork('maintenance', () =>
    mongoose.models.Agent.find({ $and: [oldBuilder(config), filter] }, { versions: 0 }).lean(),
  );
  const voices = await formerVoices(found, config);
  return found.filter((agent) => !voices.has(String(agent._id)));
}

/* The people */

/** The person of the account `userId` as the head's rules read one, or null where nothing of theirs is brought over. */
async function personOf(userId) {
  const user = await installationWork('maintenance', () =>
    mongoose.models.User.findById(userId, '-password -totpSecret -backupCodes').lean(),
  );
  if (
    !user ||
    isAccessEnded(user) ||
    isOutsider(user) ||
    String(user.email).split('@')[0].toLowerCase() === SYNC_LOCAL_PART
  ) {
    return null;
  }
  return { ...user, id: String(user._id) };
}

const stateOf = async (userId) =>
  (
    await installationWork('maintenance', () =>
      mongoose.models.User.findById(userId, '+agentImport').lean(),
    )
  )?.agentImport;

/** `entry` in the person's `list` of the notice, once per agent. */
const noteFor = (userId, list, entry) =>
  installationWork('maintenance', () =>
    mongoose.models.User.updateOne(
      { _id: userId, [`agentImport.${list}.agent`]: { $ne: entry.agent } },
      { $push: { [`agentImport.${list}`]: entry } },
      { timestamps: false },
    ),
  );

const markAgent = (agent, fields) =>
  installationWork('maintenance', () =>
    mongoose.models.Agent.updateOne({ _id: agent._id }, { $set: fields }, { timestamps: false }),
  );

/* What moves */

/**
 * Moves the person's chats, schedules, presets and favourites from the agent `from` to `to`, and with `voice` the projects
 * bound to `from` to it. No record's time of change is touched: a chat keeps its place in the list.
 *
 * `spec` is the voice of the person's own agent that `from` is, on the way back: what was made on it since names it by that
 * voice too, which nothing is with the switch off, so those names go with it.
 * @returns {Promise<number>} the chats left where they are, for they have a run under way
 */
async function moveReferences(userId, from, to, { busy, voice, spec }) {
  const { Conversation, Schedule, Preset, User, ChatProject } = mongoose.models;
  const still = { timestamps: false };
  return installationWork('maintenance', async () => {
    const chats = await Conversation.find(
      { user: userId, agent_id: from },
      { conversationId: 1 },
    ).lean();
    const free = [];
    for (const { conversationId } of chats) {
      if (!(await busy(conversationId))) {
        free.push(conversationId);
      }
    }
    if (free.length > 0) {
      await Conversation.updateMany(
        { user: userId, conversationId: { $in: free }, agent_id: from },
        { $set: { agent_id: to } },
        still,
      );
    }
    await Schedule.updateMany({ user: userId, agent_id: from }, { $set: { agent_id: to } }, still);
    await Preset.updateMany({ user: userId, agent_id: from }, { $set: { agent_id: to } }, still);
    await User.updateOne(
      { _id: userId, 'favorites.agentId': from },
      { $set: { 'favorites.$[favorite].agentId': to } },
      { ...still, arrayFilters: [{ 'favorite.agentId': from }] },
    );
    await User.updateOne(
      { _id: userId, pinnedOrder: `agent:${from}` },
      { $set: { 'pinnedOrder.$': `agent:${to}` } },
      still,
    );
    if (voice) {
      await ChatProject.updateMany({ user: userId, voice: from }, { $set: { voice } }, still);
    }
    if (spec) {
      const named = { user: userId, agent_id: to, spec };
      await Conversation.updateMany(named, { $unset: { spec: 1 } }, still);
      await Preset.updateMany(named, { $unset: { spec: 1 } }, still);
      await User.updateOne(
        { _id: userId, 'favorites.spec': spec },
        { $set: { 'favorites.$[favorite]': { agentId: to } } },
        { ...still, arrayFilters: [{ 'favorite.spec': spec }] },
      );
      await User.updateOne(
        { _id: userId, pinnedOrder: `spec:${spec}` },
        { $set: { 'pinnedOrder.$': `agent:${to}` } },
        still,
      );
    }
    return chats.length - free.length;
  });
}

/** When each of `agents` was last talked to by its author, and else when it was last changed. */
async function lastUsed(userId, agents) {
  const used = await installationWork('maintenance', () =>
    mongoose.models.Conversation.aggregate([
      { $match: { user: userId, agent_id: { $in: agents.map((agent) => agent.id) } } },
      { $group: { _id: '$agent_id', at: { $max: '$updatedAt' } } },
    ]),
  );
  const at = new Map(used.map((row) => [row._id, row.at.getTime()]));
  const changed = (agent) => agent.updatedAt?.getTime() ?? 0;
  return [...agents].sort(
    (a, b) => (at.get(b.id) ?? 0) - (at.get(a.id) ?? 0) || changed(b) - changed(a),
  );
}

/* One agent */

/** The servers whose tools `agent` holds, the installation's own services aside, which every agent has. */
function serversOf(agent) {
  const named = (agent.tools ?? [])
    .filter((tool) => tool.includes(Constants.mcp_delimiter))
    .map((tool) => tool.slice(tool.lastIndexOf(Constants.mcp_delimiter) + 5));
  return [...new Set([...named, ...(agent.mcpServerNames ?? [])])].filter(
    (server) => server && !isServiceServer(server),
  );
}

/** What the person may use of what an old agent used, asked once for all their agents. */
async function reachOf(person, config) {
  const { reachableConnectors } = require('./tenantOwnAgents');
  const { resolveAllMcpConfigs } = require('./MCP');
  const { fetchChoices, settingsConfigured } = require('./tenantChoices');
  const groups = await fetchChoices(person);
  if (groups === null && settingsConfigured()) {
    throw new Later('the models the person may use cannot be told now');
  }
  const { filterModelSpecs, voiceLabels } = require('./tenantVoices');
  const { getTenantTexts } = require('@librechat/api');
  const texts = getTenantTexts();
  return {
    connectors: await reachableConnectors(person),
    servers: (await resolveAllMcpConfigs(person.id, { id: person.id, role: person.role })) ?? {},
    groups,
    voiceNames: (filterModelSpecs(person, config?.modelSpecs, texts)?.list ?? [])
      .filter((spec) => !isOwnVoice(spec.name))
      .flatMap((spec) => voiceLabels(spec, texts)),
  };
}

/** `name`, or the first `<name> <n>` that none of `taken` reads as. */
function freeName(name, taken) {
  const keys = new Set(taken.map(personAgentNameKey));
  let candidate = name;
  for (let n = 2; keys.has(personAgentNameKey(candidate)); n += 1) {
    const suffix = ` ${n}`;
    candidate = `${truncate(name, LIMITS.name - suffix.length)}${suffix}`;
  }
  return candidate;
}

/** The model of the old agent as a choice the person may still make; null where it is the first agent's or not theirs. */
async function modelFor(person, agent, groups, first) {
  const { refOfAgent, mayPick } = require('./tenantModel');
  if (agent.provider === first.provider && agent.model === first.model) {
    return { model: null, kept: true };
  }
  const ref = refOfAgent(agent);
  return ref && (await mayPick(person, ref, groups ?? []))
    ? { model: ref, kept: true }
    : { model: null, kept: false };
}

/** The sheet of the record the old agent becomes. */
async function fieldsFor(person, agent, reach, first) {
  const taken = [
    ...(await db().listPersonAgents(person.id)).map((record) => record.name),
    ...reach.voiceNames,
  ];
  const oneLine = String(agent.name ?? '')
    .replace(/[\s\u0085]+/g, ' ')
    .trim();
  const unnamed = process.env.TENANT_DEFAULT_LOCALE?.startsWith('it') ? 'Agente' : 'Agent';
  const { model } = await modelFor(person, agent, reach.groups, first);
  return {
    name: freeName(truncate(oneLine, LIMITS.name) || unnamed, taken),
    description: truncate(String(agent.description ?? '').trim(), LIMITS.description),
    look: {},
    answer: {},
    instructions: truncate(String(agent.instructions ?? '').trim(), LIMITS.instructions),
    model,
    connectors: serversOf(agent)
      .filter((server) => Object.hasOwn(reach.connectors, server))
      .slice(0, LIMITS.connectors)
      .map((server) => ({ server, level: 'write' })),
  };
}

/** Writes the record under `recordId`, under another name where the one asked for was taken since. */
async function writeRecord(person, recordId, agent, reach, first) {
  const made = await db().getPersonAgent(person.id, recordId);
  if (made) {
    return made;
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fields = await fieldsFor(person, agent, reach, first);
      return await db().importPersonAgent(person.id, recordId, fields, agent.createdAt);
    } catch (error) {
      if (error?.code !== 11000 || attempt > 2) {
        throw error;
      }
    }
  }
}

/** Whether anybody but its author is let at `agent`. */
const isShared = async (agent) =>
  (await installationWork('maintenance', () =>
    mongoose.models.AclEntry.exists({
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      $nor: [{ principalType: PrincipalType.USER, principalId: agent.author }],
    }),
  )) != null;

/** What of the old agent the record does not keep, as codes the page words; a connector is `connector:<name>`. */
async function lossesOf(person, agent, record, reach, first) {
  const tools = agent.tools ?? [];
  const lost = [];
  const files = [EToolResources.file_search, EToolResources.context, EToolResources.ocr];
  const code = [EToolResources.execute_code, EToolResources.code_interpreter];
  const attached = Object.values(agent.tool_resources ?? {}).some(
    (resource) => resource?.file_ids?.length > 0,
  );
  if (attached || tools.some((tool) => files.includes(tool))) {
    lost.push('files');
  }
  if (agent.actions?.length > 0 || tools.some((tool) => tool.includes(actionDelimiter))) {
    lost.push('actions');
  }
  if (tools.some((tool) => code.includes(tool))) {
    lost.push('code');
  }
  if (
    (agent.subagents?.enabled &&
      (agent.subagents.agent_ids?.length || agent.subagents.graphs?.length)) ||
    agent.edges?.length ||
    agent.agent_ids?.length
  ) {
    lost.push('subagents');
  }
  if (await isShared(agent)) {
    lost.push('sharing');
  }
  const kept = new Set([...(first.tools ?? []), ...files, ...code]);
  const other = tools.some(
    (tool) =>
      !kept.has(tool) && !tool.includes(Constants.mcp_delimiter) && !tool.includes(actionDelimiter),
  );
  if (other || (agent.artifacts && !first.artifacts)) {
    lost.push('tools');
  }
  if (agent.skills_enabled && agent.skills?.length > 0) {
    lost.push('skills');
  }
  if (agent.conversation_starters?.length > 0) {
    lost.push('starters');
  }
  if (agent.instructionsPrompt || String(agent.instructions ?? '').length > LIMITS.instructions) {
    lost.push('instructions');
  }
  if (!(await modelFor(person, agent, reach.groups, first)).kept) {
    lost.push('model');
  }
  const owners = tenantAccess(person.tenantId)?.serverOwners ?? {};
  const held = new Set(record.connectors.map(({ server }) => server));
  for (const server of serversOf(agent)) {
    if (!held.has(server)) {
      const { title } = describeConnector(server, reach.servers[server] ?? {}, owners);
      lost.push(`connector:${title}`);
    }
  }
  return lost;
}

/** The id the old agent becomes: the one it is already marked with, else a new one, marked now. */
async function claim(agent) {
  if (agent.imported?.record) {
    return agent.imported.record;
  }
  const recordId = String(new mongoose.Types.ObjectId());
  const claimed = await installationWork('maintenance', () =>
    mongoose.models.Agent.findOneAndUpdate(
      { _id: agent._id, 'imported.record': null },
      { $set: { 'imported.record': recordId } },
      { new: true, timestamps: false },
    ).lean(),
  );
  if (claimed) {
    return recordId;
  }
  const marked = await installationWork('maintenance', () =>
    mongoose.models.Agent.findById(agent._id, { imported: 1 }).lean(),
  );
  return marked.imported.record;
}

/**
 * Makes the person's agent of the old one and moves everything of theirs to it, finishing what an earlier pass began.
 * @returns {Promise<{ record: object, busy: number }>}
 */
async function importOne(person, agent, { reach, first, deps }) {
  const recordId = await claim(agent);
  await deps.step('claim');
  const record = await writeRecord(person, recordId, agent, reach, first);
  await deps.step('record');
  await ownAgents.writeDocument(person, record, first);
  await deps.step('document');
  const lost = await lossesOf(person, agent, record, reach, first);
  if (lost.length > 0) {
    await noteFor(person.id, 'came', { agent: agent.id, name: record.name, lost });
  }
  await deps.step('notice');
  const busy = await moveReferences(person.id, agent.id, ownAgents.ownAgentId(recordId), {
    busy: deps.busy,
    voice: `own-${recordId}`,
  });
  await deps.step('move');
  await markAgent(agent, { 'imported.done': true });
  await deps.step('done');
  return { record, busy };
}

/* One pass */

/**
 * Tells each person who has an old agent of somebody else's that it is theirs no longer: told once, whoever made it, and
 * whether or not the author's copy could be brought over.
 */
async function tellThoseWhoHadThem(agents) {
  const untold = agents.filter((agent) => !agent.imported?.told);
  const shared = [];
  for (const agent of untold) {
    if (await isShared(agent)) {
      shared.push(agent);
    }
  }
  if (shared.length > 0) {
    const { findAccessibleResources } = require('./PermissionService');
    const users = await installationWork('maintenance', () =>
      mongoose.models.User.find({}, { _id: 1 }).lean(),
    );
    const authors = new Map();
    for (const { _id } of users) {
      const person = await personOf(_id);
      if (!person) {
        continue;
      }
      const open = new Set(
        (
          await installationWork('maintenance', () =>
            findAccessibleResources({
              userId: person.id,
              role: person.role,
              resourceType: ResourceType.AGENT,
              requiredPermissions: PermissionBits.VIEW,
            }),
          )
        ).map(String),
      );
      for (const agent of shared) {
        const author = String(agent.author);
        if (author === person.id || !open.has(String(agent._id))) {
          continue;
        }
        if (!authors.has(author)) {
          authors.set(
            author,
            await installationWork('maintenance', () =>
              mongoose.models.User.findById(author, { name: 1 }).lean(),
            ),
          );
        }
        const by = authors.get(author)?.name;
        await noteFor(person.id, 'shared', {
          agent: agent.id,
          name: agent.name || agent.id,
          ...(by && { by }),
        });
      }
    }
  }
  for (const agent of untold) {
    await markAgent(agent, { 'imported.told': true });
  }
}

/**
 * Brings `person`'s old agents over: the ones an earlier pass began, and on the first pass the others, the most recently used
 * first, as far as there is room. What does not fit stays for them to bring by hand.
 * @returns {Promise<number>} the chats left for a later pass
 */
async function importFor(person, agents, context) {
  const begun = agents.filter((agent) => agent.imported?.record && !agent.imported.done);
  const state = await stateOf(person.id);
  const fresh = state?.done ? [] : agents.filter((agent) => !agent.imported?.record);
  if (begun.length === 0 && fresh.length === 0) {
    return 0;
  }
  const reach = await reachOf(person, context.config);
  const each = { ...context, reach };
  let busy = 0;
  for (const agent of begun) {
    busy += (await importOne(person, agent, each)).busy;
  }
  if (!state?.done) {
    const room = LIMITS.agents - (await db().listPersonAgents(person.id)).length;
    for (const agent of (await lastUsed(person.id, fresh)).slice(0, Math.max(room, 0))) {
      busy += (await importOne(person, agent, each)).busy;
      await context.renew();
    }
    await installationWork('maintenance', () =>
      mongoose.models.User.updateOne(
        { _id: person.id },
        { $set: { 'agentImport.done': true } },
        { timestamps: false },
      ),
    );
  }
  return busy;
}

/** The pass with the switch on. */
async function importPass({ config, deps, renew }) {
  const first = await ownAgents.installationFirstAgent();
  if (!first) {
    return { deferred: 'no_base' };
  }
  const agents = await oldAgents(config);
  await tellThoseWhoHadThem(agents);
  const byAuthor = new Map();
  for (const agent of agents) {
    const author = String(agent.author);
    byAuthor.set(author, [...(byAuthor.get(author) ?? []), agent]);
  }
  let deferred;
  for (const [author, theirs] of byAuthor) {
    try {
      const person = await personOf(author);
      if (!person) {
        continue;
      }
      /* Those moved before: a chat that was busy then, or was made on the old agent while the switch was off. */
      for (const agent of theirs.filter((one) => one.imported?.done)) {
        const { record } = agent.imported;
        if (await db().getPersonAgent(person.id, record)) {
          const left = await moveReferences(person.id, agent.id, ownAgents.ownAgentId(record), {
            busy: deps.busy,
            voice: `own-${record}`,
          });
          deferred = left > 0 ? 'busy' : deferred;
        }
      }
      if ((await importFor(person, theirs, { config, deps, first, renew })) > 0) {
        deferred = 'busy';
      }
    } catch (error) {
      logger.warn(
        `[own agents] the agents of an account were not all brought over: ${error?.message ?? error}`,
      );
      deferred = 'failed';
    }
    await renew();
  }
  return deferred ? { deferred } : {};
}

/** The pass with the switch off: everything on an agent an old one became goes back to the old one. */
async function restorePass({ deps, renew }) {
  const marked = await installationWork('maintenance', () =>
    mongoose.models.Agent.find(
      { 'imported.record': { $exists: true } },
      { id: 1, author: 1, imported: 1 },
    ).lean(),
  );
  let deferred;
  for (const agent of marked) {
    const { record } = agent.imported;
    const left = await moveReferences(
      String(agent.author),
      ownAgents.ownAgentId(record),
      agent.id,
      { busy: deps.busy, spec: `own-${record}` },
    );
    deferred = left > 0 ? 'busy' : deferred;
    await renew();
  }
  return deferred ? { deferred } : {};
}

/**
 * One pass, under the lease: the import with the switch on, the way back with it off. Safe to run again at any moment.
 * @param {Partial<typeof defaults>} [overrides]
 * @returns {Promise<{ deferred?: 'locked' | 'no_base' | 'busy' | 'failed' }>} `deferred` where something waits for a later pass
 */
async function importOldAgents(overrides = {}) {
  const deps = { ...defaults, ...overrides };
  const lease = { ...LEASE, ownerId: randomUUID() };
  if (!(await db().acquireResourceLock(lease))) {
    return { deferred: 'locked' };
  }
  const renew = () => db().renewResourceLock(lease);
  try {
    const config = await deps.config();
    return oneBuilder()
      ? await importPass({ config, deps, renew })
      : await restorePass({ deps, renew });
  } finally {
    await db().releaseResourceLock(lease);
  }
}

/** Runs a pass as the head starts, and again while one leaves something for later. Never fails the start. */
function startAgentImport({ pass = importOldAgents } = {}) {
  let wait = FIRST_RETRY_MS;
  const run = async () => {
    try {
      if (!(await pass()).deferred) {
        return;
      }
    } catch (error) {
      logger.error(
        `[own agents] moving the old builder's agents failed: ${error?.message ?? error}`,
      );
    }
    setTimeout(run, wait).unref();
    wait = Math.min(wait * 2, LAST_RETRY_MS);
  };
  return run();
}

/* What the Agents page shows and does */

/** The old agents of `user` still to be brought over: what the first pass had no room for, those they left aside apart. */
async function waitingOf(user, config, state) {
  if (!state?.done) {
    return [];
  }
  const left = new Set(state.left ?? []);
  const agents = await oldAgents(config, {
    author: new mongoose.Types.ObjectId(user.id),
    'imported.record': null,
  });
  return agents.filter((agent) => !left.has(agent.id));
}

/**
 * What the move has to tell `user`, or undefined when nothing: the agents that came without something, those of somebody
 * else's they no longer have, and their own old ones waiting to be brought over.
 */
async function noticeFor(user, config) {
  const state = await stateOf(user.id);
  if (!state) {
    return undefined;
  }
  const waiting = (await waitingOf(user, config, state)).map((agent) => ({
    id: agent.id,
    name: agent.name || agent.id,
  }));
  const came = (state.came ?? []).map(({ name, lost }) => ({ name, lost: [...lost] }));
  const shared = (state.shared ?? []).map(({ name, by }) => ({ name, ...(by && { by }) }));
  return came.length + shared.length + waiting.length > 0
    ? { came, shared, waiting, limit: LIMITS.agents }
    : undefined;
}

/** The person read the report of what changed: it is not shown again. */
const dismissReport = (user) =>
  mongoose.models.User.updateOne(
    { _id: user.id },
    { $set: { 'agentImport.came': [], 'agentImport.shared': [] } },
    { timestamps: false },
  );

/** The person leaves their waiting agents as they are: they are not offered for bringing over again. */
async function leaveWaiting(user, config) {
  const waiting = await waitingOf(user, config, await stateOf(user.id));
  await mongoose.models.User.updateOne(
    { _id: user.id },
    { $addToSet: { 'agentImport.left': { $each: waiting.map((agent) => agent.id) } } },
    { timestamps: false },
  );
}

/**
 * Brings the waiting old agent `agentId` of `user` over, or null where no such agent waits.
 * @returns {Promise<object | null>} the record made
 */
async function importByHand(user, agentId, config, overrides = {}) {
  const agent = (await waitingOf(user, config, await stateOf(user.id))).find(
    (one) => one.id === agentId,
  );
  const person = agent && (await personOf(user.id));
  if (!person) {
    return null;
  }
  const first = await ownAgents.installationFirstAgent();
  const reach = await reachOf(person, config);
  const deps = { ...defaults, ...overrides };
  return (await importOne(person, agent, { reach, first, deps })).record;
}

module.exports = {
  importOldAgents,
  startAgentImport,
  noticeFor,
  importByHand,
  dismissReport,
  leaveWaiting,
};
