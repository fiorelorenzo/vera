/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The rules of the agents a person makes for themselves. This only stores what they chose: nothing runs on a record yet, no
 * agent document is written from it and no turn reads it.
 *
 * What a body says is never taken as it is: a look or an answer holds only ids the head knows, a connector only one the person
 * reaches now (the others are dropped and named). A refusal is an `AgentRefusal` with a code.
 */
const {
  LOOK_VALUES,
  ANSWER_VALUES,
  isLookOrAnswerPart,
  known,
  describeConnector,
} = require('./tenantAgentParts');
const { canReachConnector, isServiceServer, tenantAccess } = require('./tenantAccess');
const { resolveRef, mayPick } = require('./tenantModel');
const { personAgentNameKey } = require('@librechat/data-schemas');
const db = require('~/models');

const LIMITS = Object.freeze({
  agents: 20,
  connectors: 30,
  /* What one body may ask for, so that the names dropped and sent back are bounded. */
  askedConnectors: 100,
  name: 40,
  description: 160,
  instructions: 8000,
});
const LEVELS = Object.freeze(['read', 'prepare', 'write']);
/** Every character that ends a line. */
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;

class AgentRefusal extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const invalid = (code, message) => new AgentRefusal(400, code, message);
const conflict = (code, message) => new AgentRefusal(409, code, message);
const notFound = () => new AgentRefusal(404, 'not_found', 'there is no such agent');
const noDraft = () => new AgentRefusal(404, 'no_draft', 'there is no draft');
const changed = () => conflict('draft_changed', 'the draft changed meanwhile: save it again');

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

/** What the person may choose from, as the sheet shows it. */
async function optionsFor(user) {
  const owners = tenantAccess(user.tenantId)?.serverOwners ?? {};
  const connectors = Object.entries(await reachableConnectors(user))
    .map(([name, config]) => {
      const { title, mine } = describeConnector(name, config, owners);
      return {
        server: name,
        label: title,
        logo: config.iconPath || `/api/tenant/settings/logos/connector/${encodeURIComponent(name)}`,
        mine,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  return { connectors, look: LOOK_VALUES, answer: ANSWER_VALUES, limits: LIMITS };
}

/** A text of the sheet, trimmed and within its length. */
function text(field, value) {
  if (typeof value !== 'string') {
    throw invalid('invalid', `${field} is a text`);
  }
  const trimmed = value.trim();
  if (field === 'name' && LINE_BREAK.test(trimmed)) {
    throw invalid('line_break', 'a name is one line');
  }
  if (trimmed.length > LIMITS[field]) {
    throw invalid('too_long', `${field} holds at most ${LIMITS[field]} characters`);
  }
  return trimmed;
}

/** A whole `look` or `answer`: the parts given, null and absent alike leaving a part unset. */
function parts(field, value, values) {
  if (
    !isObject(value) ||
    !Object.entries(value).every(([key, part]) => isLookOrAnswerPart(values, key, part))
  ) {
    throw invalid('unknown_value', `${field} has no such value`);
  }
  return known(value, values);
}

/**
 * The connectors asked for that the person reaches now, one a server, and the names of those dropped.
 * @param {unknown} asked
 * @param {Record<string, object>} reachable
 */
function reachableOnly(asked, reachable) {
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
    if (!Object.hasOwn(reachable, server)) {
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
      const checked = reachableOnly(value, await reachableConnectors(user));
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

/** The longest start of `name` within `length`, never half a character. */
function truncate(name, length) {
  let kept = '';
  for (const char of name) {
    if (kept.length + char.length > length) {
      break;
    }
    kept += char;
  }
  return kept.trimEnd();
}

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
 * `{ edit: id }` (that agent's own sheet). `{ sentence }` is not built yet.
 */
async function makeDraft(user, body) {
  const asked = isObject(body) ? Object.keys(body) : [];
  const [kind] = asked;
  if (asked.length !== 1 || !['empty', 'from', 'edit', 'sentence'].includes(kind)) {
    throw invalid('invalid', 'one of empty, from, edit, sentence');
  }
  if (kind === 'sentence') {
    throw new AgentRefusal(501, 'not_built', 'a draft from a sentence is not built yet');
  }
  if (kind === 'empty') {
    return { draft: await replaceDraft(user, EMPTY), dropped: [] };
  }
  const source = typeof body[kind] === 'string' && (await db.getPersonAgent(user.id, body[kind]));
  if (!source) {
    throw notFound();
  }
  const { connectors, dropped } = reachableOnly(source.connectors, await reachableConnectors(user));
  const fields = { ...fieldsOf(source), connectors };
  if (kind === 'from') {
    fields.name = copyName(source.name, await db.listPersonAgents(user.id));
  }
  const draft = await replaceDraft(user, fields, kind === 'edit' ? source.id : undefined);
  return { draft, dropped };
}

async function changeDraft(user, body) {
  const { changes, dropped } = await changesOf(user, body);
  const draft = await db.updatePersonAgentDraft(user.id, changes);
  if (!draft) {
    throw noDraft();
  }
  return { draft, dropped };
}

/**
 * The draft becomes its agent: a new one, or the one it edits. Everything is judged again as of now. Nothing runs on the
 * saved record yet.
 */
async function saveDraft(user) {
  const draft = await db.getPersonAgentDraft(user.id);
  if (!draft) {
    throw noDraft();
  }
  if (!draft.name) {
    throw invalid('name_required', 'an agent has a name');
  }
  const { connectors, dropped } = reachableOnly(draft.connectors, await reachableConnectors(user));
  const fields = { ...fieldsOf(draft), connectors, model: await modelOf(user, draft.model) };
  try {
    if (draft.draftOf) {
      const agent = await db.updatePersonAgent(user.id, draft.draftOf, fields);
      if (!agent) {
        throw notFound();
      }
      await db.deletePersonAgentDraft(user.id, draft);
      return { agent, dropped };
    }
    /* Counted after the draft was read and published only as read: a second agent in between needs a second draft. */
    if ((await db.listPersonAgents(user.id)).length >= LIMITS.agents) {
      throw conflict('agent_limit', `a person has at most ${LIMITS.agents} agents`);
    }
    const agent = await db.publishPersonAgentDraft(user.id, draft, fields);
    if (!agent) {
      throw changed();
    }
    return { agent, dropped };
  } catch (error) {
    if (error?.code === 11000) {
      throw conflict('name_taken', 'you already have an agent with this name');
    }
    throw error;
  }
}

async function listAgents(user) {
  const [agents, draft] = await Promise.all([
    db.listPersonAgents(user.id),
    db.getPersonAgentDraft(user.id),
  ]);
  return { agents, draft };
}

const discardDraft = (user) => db.deletePersonAgentDraft(user.id);

async function deleteAgent(user, id) {
  if (!(await db.deletePersonAgent(user.id, id))) {
    throw notFound();
  }
}

module.exports = {
  LIMITS,
  AgentRefusal,
  optionsFor,
  listAgents,
  makeDraft,
  changeDraft,
  saveDraft,
  discardDraft,
  deleteAgent,
};
