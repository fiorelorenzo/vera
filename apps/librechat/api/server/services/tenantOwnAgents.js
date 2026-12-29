/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The rules of the agents a person makes for themselves. A live record is what they chose; the agent document written from it,
 * and what a turn makes of both, are `ownAgents.js`'s. A draft has no document.
 *
 * A save writes the record first and the document after, a delete removes the document first and the record after. A failure
 * in between leaves a live record whose document is missing or behind, never a document for good without one: the next save
 * of that agent or the next listing (`listAgents`) writes or removes what is off.
 *
 * What a body says is never taken as it is: a look or an answer holds only ids the head knows, a connector only one the person
 * reaches now (the others are dropped and named). One a saved agent already has stays with it when it is no longer reached,
 * until the person takes it off: it gives nothing while lost (`ownAgentLevels.js`) and works again when it is back.
 * A refusal is an `AgentRefusal` with a code.
 *
 * A draft is tried on a document of its own (`prepareTrial`, `ownAgentTrial.js`). Whatever ends the draft, a save, a discard,
 * a delete of the agent it edits or another draft in its place, ends its trial with it.
 */
const {
  LIMITS,
  LOOK_VALUES,
  ANSWER_VALUES,
  truncate,
  isLookOrAnswerPart,
  known,
  describeConnector,
} = require('./tenantAgentParts');
const { canReachConnector, isServiceServer, tenantAccess } = require('./tenantAccess');
const { ResourceType, PermissionBits } = require('librechat-data-provider');
const { LEVELS, lostConnectors, lostLines, offeredLevels } = require('./ownAgentLevels');
const { isOwnVoice } = require('./ownVoiceIds');
const ownAgents = require('./ownAgents');
const { dropDraft, removeConversation } = require('./ownAgentTrial');
const { resolveRef, mayPick } = require('./tenantModel');
const { logger, personAgentNameKey } = require('@librechat/data-schemas');
const db = require('~/models');

/** Every character that ends a line. */
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;

class AgentRefusal extends Error {
  constructor(status, code, message, field, current) {
    super(message);
    this.status = status;
    this.code = code;
    /** The field of the sheet the refusal is about, where one request carries several. */
    this.field = field;
    /** The record as it is now, where the request was made of an older one. */
    this.current = current ?? undefined;
  }
}
const invalid = (code, message, field) => new AgentRefusal(400, code, message, field);
const conflict = (code, message, current) =>
  new AgentRefusal(409, code, message, undefined, current);
const notFound = () => new AgentRefusal(404, 'not_found', 'there is no such agent');
const noDraft = () => new AgentRefusal(404, 'no_draft', 'there is no draft');
const changed = (draft) =>
  conflict('draft_changed', 'the draft changed meanwhile: save it again', draft);
const agentChanged = (agent) =>
  conflict('agent_changed', 'the agent was changed elsewhere meanwhile', agent);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The connectors `user` reaches now that an agent of theirs could use, by server name: the installation's own services are
 * the base of every agent and not a choice.
 */
async function reachableConnectors(user) {
  const { resolveAllMcpConfigs } = require('./MCP');
  const configs = (await resolveAllMcpConfigs(user.id, { id: user.id, role: user.role })) ?? {};
  return Object.fromEntries(
    Object.entries(configs).filter(
      ([name]) => !isServiceServer(name) && canReachConnector(user, name),
    ),
  );
}

/**
 * What the person may choose from, as the sheet shows it: of each connector they reach, the levels it can offer now and why
 * each other one is missing (`offeredLevels`).
 * @param {object} user
 * @param {object} config the request's app configuration, whose approval policy says what would ask
 */
async function optionsFor(user, config) {
  const owners = tenantAccess(user.tenantId)?.serverOwners ?? {};
  const reachable = await reachableConnectors(user);
  const levels = await offeredLevels({ user, config }, reachable);
  const connectors = Object.entries(reachable)
    .map(([name, server]) => {
      const { title, mine } = describeConnector(name, server, owners);
      return {
        server: name,
        label: title,
        logo: server.iconPath || `/api/tenant/settings/logos/connector/${encodeURIComponent(name)}`,
        mine,
        ...levels[name],
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  return { connectors, look: LOOK_VALUES, answer: ANSWER_VALUES, limits: LIMITS };
}

/** A text of the sheet, trimmed and within its length. */
function text(field, value) {
  if (typeof value !== 'string') {
    throw invalid('invalid', `${field} is a text`, field);
  }
  const trimmed = value.trim();
  if (field === 'name' && LINE_BREAK.test(trimmed)) {
    throw invalid('line_break', 'a name is one line', field);
  }
  if (trimmed.length > LIMITS[field]) {
    throw invalid('too_long', `${field} holds at most ${LIMITS[field]} characters`, field);
  }
  return trimmed;
}

/** A whole `look` or `answer`: the parts given, null and absent alike leaving a part unset. */
function parts(field, value, values) {
  if (
    !isObject(value) ||
    !Object.entries(value).every(([key, part]) => isLookOrAnswerPart(values, key, part))
  ) {
    throw invalid('unknown_value', `${field} has no such value`, field);
  }
  return known(value, values);
}

/** The servers of the connectors `agent` has; none without one. */
const serversOf = (agent) => new Set(agent?.connectors.map(({ server }) => server));

/** The servers the saved agent `draft` edits already has. */
const heldBy = async (user, draft) =>
  serversOf(draft?.draftOf ? await db.getPersonAgent(user.id, draft.draftOf) : null);

/**
 * The connectors asked for that the person reaches now or the agent already has, one a server, and the names of those dropped.
 * @param {unknown} asked
 * @param {Record<string, object>} reachable
 * @param {Set<string>} [held] the servers of the saved agent being changed
 */
function reachableOnly(asked, reachable, held = new Set()) {
  if (!Array.isArray(asked)) {
    throw invalid('invalid', 'connectors is a list');
  }
  if (asked.length > LIMITS.askedConnectors) {
    throw invalid('too_many_connectors', `an agent has at most ${LIMITS.connectors} connectors`);
  }
  const kept = new Map();
  const dropped = new Set();
  for (const connector of asked) {
    const { server, level = 'read' } = isObject(connector) ? connector : {};
    if (typeof server !== 'string' || !LEVELS.includes(level)) {
      throw invalid('invalid', `a connector is a server and a level of ${LEVELS.join(', ')}`);
    }
    if (!Object.hasOwn(reachable, server) && !held.has(server)) {
      dropped.add(server);
    } else if (!kept.has(server)) {
      kept.set(server, { server, level });
    }
  }
  if (kept.size > LIMITS.connectors) {
    throw invalid('too_many_connectors', `an agent has at most ${LIMITS.connectors} connectors`);
  }
  return { connectors: [...kept.values()], dropped: [...dropped] };
}

/** A model the person was granted, or null for the first agent's. */
async function modelOf(user, value) {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || resolveRef(value) == null || !(await mayPick(user, value))) {
    throw invalid('unknown_model', 'you cannot use that model');
  }
  return value;
}

/** The fields of the sheet `body` gives, checked; a field it does not name is not changed. */
async function changesOf(user, body) {
  const changes = {};
  let dropped = [];
  for (const [field, value] of Object.entries(isObject(body) ? body : {})) {
    if (field === 'name' || field === 'description' || field === 'instructions') {
      changes[field] = text(field, value);
    } else if (field === 'look') {
      changes.look = parts(field, value, LOOK_VALUES);
    } else if (field === 'answer') {
      changes.answer = parts(field, value, ANSWER_VALUES);
    } else if (field === 'connectors') {
      const held = await heldBy(user, await db.getPersonAgentDraft(user.id));
      const checked = reachableOnly(value, await reachableConnectors(user), held);
      changes.connectors = checked.connectors;
      dropped = checked.dropped;
    } else if (field === 'model') {
      changes.model = await modelOf(user, value);
    } else {
      throw invalid('invalid', `an agent has no ${field}`);
    }
  }
  if (Object.keys(changes).length === 0) {
    throw invalid('invalid', 'nothing to change');
  }
  return { changes, dropped };
}

const fieldsOf = ({ name, description, look, answer, instructions, model, connectors }) => ({
  name,
  description,
  look,
  answer,
  instructions,
  model,
  connectors,
});

const EMPTY = Object.freeze({
  name: '',
  description: '',
  look: {},
  answer: {},
  instructions: '',
  model: null,
  connectors: [],
});

/** The first free `<name> <n>` for a copy of an agent. */
function copyName(name, agents) {
  const taken = new Set(agents.map((agent) => personAgentNameKey(agent.name)));
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = `${truncate(name, LIMITS.name - suffix.length)}${suffix}`;
    if (!taken.has(personAgentNameKey(candidate))) {
      return candidate;
    }
  }
}

/** Puts `fields` in the draft's place; more asks at once than the method retries are a refusal. */
async function replaceDraft(user, fields, draftOf) {
  await dropDraft(user, await db.getPersonAgentDraft(user.id));
  try {
    return await db.replacePersonAgentDraft(user.id, fields, draftOf);
  } catch (error) {
    if (error?.code === 11000) {
      throw conflict('draft_changed', 'another draft was made meanwhile: ask again');
    }
    throw error;
  }
}

/**
 * A new draft in place of the one there was: `{ empty: true }`, `{ from: id }` (a new agent starting as that one) or
 * `{ edit: id }` (that agent's own sheet), with the `version` (`updatedAt`) the sheet started from: an agent saved since is
 * refused. A sheet from a sentence writes no draft (`ownAgentDraft.js`).
 */
async function makeDraft(user, body) {
  const { version, ...what } = isObject(body) ? body : {};
  const asked = Object.keys(what);
  const [kind] = asked;
  if (
    asked.length !== 1 ||
    !['empty', 'from', 'edit'].includes(kind) ||
    (version !== undefined && kind !== 'edit')
  ) {
    throw invalid('invalid', 'one of empty, from, edit');
  }
  if (kind === 'empty') {
    return { draft: await replaceDraft(user, EMPTY), dropped: [] };
  }
  const source = typeof body[kind] === 'string' && (await db.getPersonAgent(user.id, body[kind]));
  if (!source) {
    throw notFound();
  }
  if (version !== undefined && Date.parse(version) !== source.updatedAt.getTime()) {
    throw agentChanged(source);
  }
  const { connectors, dropped } = reachableOnly(
    source.connectors,
    await reachableConnectors(user),
    /* A copy is a new agent: it is given only what is reached now. */
    kind === 'edit' ? serversOf(source) : undefined,
  );
  const fields = { ...fieldsOf(source), connectors };
  if (kind === 'from') {
    fields.name = copyName(source.name, await db.listPersonAgents(user.id));
    /* No sheet shows a description yet, so a copy keeps none nobody can read or change. */
    fields.description = '';
  }
  const draft = await replaceDraft(user, fields, kind === 'edit' ? source.id : undefined);
  return { draft, dropped };
}

/**
 * @param {string} [named] the draft the sheet was made on; another one in its place is refused, so that a sheet never writes
 *   into the draft of another
 */
async function changeDraft(user, body, named) {
  const { changes, dropped } = await changesOf(user, body);
  const draft = await db.updatePersonAgentDraft(user.id, changes, named);
  if (!draft) {
    const other = named === undefined ? null : await db.getPersonAgentDraft(user.id);
    throw other ? changed(other) : noDraft();
  }
  return { draft, dropped };
}

/**
 * The names of the agents `user` can talk to that they did not make: the installation's voices, in every language, and the
 * agents shared with them. One they made with the old builder is not counted, so that bringing it over keeps its name.
 */
async function otherNames(user, config) {
  const { getTenantTexts } = require('@librechat/api');
  const { filterModelSpecs, voiceLabels } = require('./tenantVoices');
  const { findAccessibleResources } = require('./PermissionService');
  const texts = getTenantTexts();
  const specs = filterModelSpecs(user, config?.modelSpecs, texts)?.list ?? [];
  const ids = await findAccessibleResources({
    userId: user.id,
    role: user.role,
    resourceType: ResourceType.AGENT,
    requiredPermissions: PermissionBits.VIEW,
  });
  const documents = ids.length
    ? await db.getAgents({ _id: { $in: ids } }, { id: 1, name: 1, author: 1 })
    : [];
  return [
    ...specs.filter((spec) => !isOwnVoice(spec.name)).flatMap((spec) => voiceLabels(spec, texts)),
    ...documents
      .filter(({ id, author }) => !ownAgents.isOwnAgentId(id) && String(author) !== user.id)
      .map((document) => document.name ?? ''),
  ];
}

/** `name`, or the first `<name> <n>` where `taken` already holds it. */
const freeName = (name, taken) =>
  taken.some((other) => personAgentNameKey(other) === personAgentNameKey(name))
    ? copyName(
        name,
        taken.map((other) => ({ name: other })),
      )
    : name;

/** Every name a new agent of `user`'s should not repeat: their own agents' and the others they can talk to, each once. */
async function takenNames(user, config) {
  const [own, others] = await Promise.all([db.listPersonAgents(user.id), otherNames(user, config)]);
  return [...new Set([...own.map((agent) => agent.name), ...others].filter(Boolean))];
}

/** Refuses where `user` has no room for one more agent. */
async function assertRoom(user) {
  if ((await db.listPersonAgents(user.id)).length >= LIMITS.agents) {
    throw conflict('agent_limit', `a person has at most ${LIMITS.agents} agents`);
  }
}

/** The live record the draft as read becomes; the unique index on the name is the caller's to tell. */
async function publish(user, draft, fields, current) {
  if (draft.draftOf) {
    const agent = await db.updatePersonAgent(user.id, draft.draftOf, fields, current.updatedAt);
    if (!agent) {
      const now = await db.getPersonAgent(user.id, draft.draftOf);
      throw now ? agentChanged(now) : notFound();
    }
    await db.deletePersonAgentDraft(user.id, draft);
    return agent;
  }
  /* Counted after the draft was read and published only as read: a second agent in between needs a second draft. */
  await assertRoom(user);
  const agent = await db.publishPersonAgentDraft(user.id, draft, fields);
  if (!agent) {
    throw changed();
  }
  return agent;
}

/**
 * The draft becomes its agent: a new one, or the one it edits. Everything is judged again as of now.
 * @param {object} user
 * @param {string} [named] the draft the sheet was made on
 * @param {object} [config] the request's app configuration, whose voices' names a new name must not repeat
 */
async function saveDraft(user, named, config) {
  const draft = await db.getPersonAgentDraft(user.id);
  if (!draft) {
    throw noDraft();
  }
  if (named !== undefined && draft.id !== named) {
    throw changed(draft);
  }
  if (!draft.name) {
    throw invalid('name_required', 'an agent has a name');
  }
  const current = draft.draftOf ? await db.getPersonAgent(user.id, draft.draftOf) : null;
  if (draft.draftOf && !current) {
    throw notFound();
  }
  /* Saved by another sheet after this draft was made of it: that save is not written over. */
  if (current && current.updatedAt > draft.createdAt) {
    throw agentChanged(current);
  }
  /* A name the agent already has stays its own, though another agent may read the same since. */
  const key = personAgentNameKey(draft.name);
  if (
    key !== (current && personAgentNameKey(current.name)) &&
    (await otherNames(user, config)).some((name) => personAgentNameKey(name) === key)
  ) {
    throw conflict('name_taken', 'there is already an agent with this name');
  }
  const { connectors, dropped } = reachableOnly(
    draft.connectors,
    await reachableConnectors(user),
    serversOf(current),
  );
  const fields = { ...fieldsOf(draft), connectors, model: await modelOf(user, draft.model) };
  /* Asked before the record changes: without it no document can be written, and nothing of the agent could run. */
  const first = await ownAgents.installationFirstAgent();
  if (!first) {
    throw conflict('not_ready', 'the installation has no agent yet: its agent sync has not run');
  }
  let agent;
  try {
    agent = await publish(user, draft, fields, current);
  } catch (error) {
    if (error?.code === 11000) {
      throw conflict('name_taken', 'there is already an agent with this name');
    }
    throw error;
  }
  /* Saved, the trial is over: its chat goes, and the document of a draft that edited an agent with it. */
  if (draft.trial) {
    /* The agent is saved whatever happens to the trial's chat, which is temporary and expires. */
    await removeConversation(user.id, draft.trial).catch((error) =>
      logger.warn(`[tenant/agents] a saved draft's trial stayed: ${error?.message ?? error}`),
    );
  }
  if (agent.id !== draft.id) {
    await ownAgents.removeDocument(user, draft.id);
  }
  await ownAgents.writeDocument(user, agent, first);
  return { agent, dropped };
}

/**
 * The draft a trial runs on, as the sheet is now: the one named if it is still there, else a new one (of the agent `edit`,
 * or empty), with `fields` put in it and its document written. The saved agent is not touched.
 * @param {object} user
 * @param {{ draft?: string, edit?: string } & Record<string, unknown>} body `draft`, the one the page tried last
 * @returns {Promise<{ draft: string, trial?: string, dropped: string[] }>} `trial`, the conversation the draft's trial is in
 */
async function prepareTrial(user, body) {
  const { draft: named, edit, ...fields } = isObject(body) ? body : {};
  const first = await ownAgents.installationFirstAgent();
  if (!first) {
    throw conflict('not_ready', 'the installation has no agent yet: its agent sync has not run');
  }
  const current = await db.getPersonAgentDraft(user.id);
  const same = current != null && current.id === named;
  const id = same ? named : (await makeDraft(user, edit ? { edit } : { empty: true })).draft.id;
  const { draft, dropped } = await changeDraft(user, fields, id);
  await ownAgents.writeDocument(user, draft, first);
  return { draft: draft.id, ...(draft.trial && { trial: draft.trial }), dropped };
}

/** Ends the trial the page knows as the draft `named`, if it is still the draft. */
async function discardTrial(user, named) {
  const draft = await db.getPersonAgentDraft(user.id);
  if (draft && draft.id === named) {
    await discardDraft(user);
  }
}

/**
 * The person's agents and draft, each with the connectors it has lost (`lost`, left out when none). Listing is also where a
 * document left off by a failed write is mended.
 * @param {object} user
 * @param {'en' | 'it'} [language] the person's, for the line of a lost connector
 */
async function listAgents(user, language = 'en') {
  const documents = await ownAgents.listDocuments(user);
  const [agents, draft] = await Promise.all([
    db.listPersonAgents(user.id),
    db.getPersonAgentDraft(user.id),
  ]);
  try {
    await ownAgents.repairDocuments(user, documents, { agents, draft });
  } catch (error) {
    logger.error(`[tenant/agents] could not mend the documents: ${error?.message ?? error}`);
  }
  const lost = await lostConnectors(
    user,
    [...agents, draft].filter(Boolean).flatMap((record) => record.connectors),
  );
  const gone = new Map(lost.map((each) => [each.server, each]));
  const shown = (record) => {
    const without = record.connectors.filter(({ server }) => gone.has(server));
    if (without.length === 0) {
      return record;
    }
    const each = without.map(({ server }) => gone.get(server));
    const lines = lostLines(each, record.name, language);
    return { ...record, lost: each.map((connector, at) => ({ ...connector, notice: lines[at] })) };
  };
  return { agents: agents.map(shown), draft: draft && shown(draft) };
}

async function discardDraft(user) {
  await dropDraft(user, await db.getPersonAgentDraft(user.id));
  return db.deletePersonAgentDraft(user.id);
}

async function deleteAgent(user, id) {
  if (!(await db.getPersonAgent(user.id, id))) {
    throw notFound();
  }
  const draft = await db.getPersonAgentDraft(user.id);
  if (draft?.draftOf === id) {
    await dropDraft(user, draft);
  }
  await ownAgents.removeDocument(user, id);
  /* Its scheduled chats go off now; before the record, so a failure is asked again. */
  await db.disableSchedulesOfAgent(user.id, ownAgents.ownAgentId(id));
  /* A project bound to its voice is bound to none once it is gone; before the record, so a failure is asked again. */
  await db.unbindChatProjectsVoice(user.id, ownAgents.ownVoiceId(id));
  if (!(await db.deletePersonAgent(user.id, id))) {
    throw notFound();
  }
}

module.exports = {
  LIMITS,
  AgentRefusal,
  reachableConnectors,
  takenNames,
  assertRoom,
  copyName,
  freeName,
  optionsFor,
  listAgents,
  makeDraft,
  changeDraft,
  saveDraft,
  discardDraft,
  deleteAgent,
  prepareTrial,
  discardTrial,
};
