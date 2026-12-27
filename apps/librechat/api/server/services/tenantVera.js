/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The first agent (the root voice, the spec marked `softDefault`, or the only one) is one for the installation; each person has
 * their own version of it, kept on their record (`personalization.vera`): how she looks, how she answers and which services she
 * may not use for them. Every part is optional and absent means the installation's, so a person who chose nothing gets exactly
 * what they got before. Nothing of it is written into the agent, which everyone shares:
 *  - the look is merged over the voice's in the face sent to that person (`withPersonalLook`, `GET /api/config`);
 *  - how to answer is a fixed instruction composed here from the three choices, appended to the turn's per-run instructions
 *    (`addAnswerNote`), never a text of the person's;
 *  - a service turned off is taken out of her tools where they are loaded (`withoutOffTools`, `loadAgentTools`) and refused
 *    where they run (`offServers`, `loadToolsForExecution`), and out of what her own rounds read (`withoutOffSources`).
 *
 * It only narrows: a name in `off` takes a service away and can add none. The installation's own services (memory, escalation,
 * the workspace and the rest of `serviceServers`) are never turned off: the product depends on them.
 */
const { Constants, stripAgentIdSuffix } = require('librechat-data-provider');
const { canReachConnector, canUseVoice, isServiceServer, tenantAccess } = require('./tenantAccess');
const { keepReachableMcpTools, mountedServers } = require('./mcpToolHold');
const { buildMcpKeyServers } = require('./mcpKeyServers');

/*
 * The ids a person may choose, as the head draws them (`client/src/components/Face/ids.js`; a spec holds the two equal). The
 * characters are the women's alone: the first agent takes no other.
 */
const LOOK_VALUES = Object.freeze({
  character: Object.freeze([
    'bob',
    'rossella',
    'scarlett',
    'carmen',
    'ginevra',
    'bianca',
    'nora',
    'livia',
    'agata',
    'zoe',
    'amira',
    'viola',
    'mei',
    'ines',
    'greta',
    'dalia',
    'priya',
    'aisha',
    'zuri',
    'naomi',
    'marta',
    'luna',
    'kira',
    'tessa',
    'rosa',
    'sole',
    'neve',
  ]),
  color: Object.freeze(['petrol', 'blue', 'plum', 'coral', 'mustard', 'sage', 'sky', 'graphite']),
  accessory: Object.freeze([
    'clip',
    'flower',
    'bow',
    'band',
    'beret',
    'cap',
    'headphones',
    'crown',
    'santa',
    'none',
  ]),
  glasses: Object.freeze([true, false]),
});

/** Each way of answering, and what the model is told for it. */
const ANSWER_LINES = Object.freeze({
  length: Object.freeze({
    brief: 'Keep your answers short: the answer first, then only what they need in order to act.',
    full: 'Answer in full: the details, the reasons and what follows from them.',
  }),
  tone: Object.freeze({
    warm: 'Use a warm, friendly tone.',
    direct: 'Be direct and matter-of-fact, with no pleasantries.',
  }),
  address: Object.freeze({
    informal:
      'In a language with a formal and an informal "you", use the informal one (in Italian, "tu").',
    formal:
      'In a language with a formal and an informal "you", use the formal one (in Italian, "Lei").',
  }),
});

const ANSWER_VALUES = Object.freeze(
  Object.fromEntries(
    Object.entries(ANSWER_LINES).map(([key, lines]) => [key, Object.freeze(Object.keys(lines))]),
  ),
);

/** The spec of the first agent: the one a new chat opens on (`softDefault`), or the only one, as the faces read it. */
function rootSpec(modelSpecs) {
  const list = modelSpecs?.list ?? [];
  return (
    list.find((spec) => spec.softDefault === true) ?? (list.length === 1 ? list[0] : undefined)
  );
}

/**
 * What `values` holds of the keys of `allowed`, and only values it allows: a record kept from an earlier release, or a hand's,
 * says nothing the head does not know.
 */
function known(values, allowed) {
  const kept = {};
  for (const [key, list] of Object.entries(allowed)) {
    const value = values?.[key];
    if (value != null && list.includes(value)) {
      kept[key] = value;
    }
  }
  return kept;
}

/** What `user` chose for their first agent, as the head can use it. */
function choicesOf(user) {
  const vera = user?.personalization?.vera;
  return {
    look: known(vera?.look, LOOK_VALUES),
    answer: known(vera?.answer, ANSWER_VALUES),
    off: [...(vera?.off ?? [])],
  };
}

/**
 * The services `user` turned off, when `agentId` is the first agent's: what her tools are narrowed by, in every place she is
 * loaded or run (a chat, a resumed or scheduled turn, a handoff back to her, a subagent of herself). Undefined when there is
 * nothing to narrow, so the common turn costs nothing.
 * @param {{ personalization?: { vera?: { off?: string[] } } } | undefined} user the person of the turn
 * @param {{ list?: unknown[] } | undefined} modelSpecs
 * @param {string | undefined} agentId the agent whose tools are being loaded or run
 * @returns {Set<string> | undefined}
 */
function offServers(user, modelSpecs, agentId) {
  const off = user?.personalization?.vera?.off;
  if (!off?.length || typeof agentId !== 'string') {
    return undefined;
  }
  const rootAgent = rootSpec(modelSpecs)?.preset?.agent_id;
  /* An added conversation runs the agent under `<id>____<n>`. */
  if (!rootAgent || stripAgentIdSuffix(agentId) !== rootAgent) {
    return undefined;
  }
  const names = [...off].filter((name) => !isServiceServer(name));
  return names.length > 0 ? new Set(names) : undefined;
}

/** The server names a tool key of this request is split against, as the loader and the hold check build them. */
async function requestServerLists(req, accessibleServerNames) {
  const { resolveMcpServerContext, resolveCollisionAuditNames } = require('./MCP');
  const { serverNames, rawServerNames } = await resolveMcpServerContext(req);
  const audit = await resolveCollisionAuditNames({
    rawServerNames,
    accessibleServerNames,
    userId: req.user?.id,
    role: req.user?.role,
  });
  return buildMcpKeyServers({ serverNames, auditNames: audit.names });
}

/**
 * `agent` without the tools of the services its person turned off, so none is offered, connected or kept for them to run. The
 * same object when there is nothing to take out.
 * @template {{ id?: string, tools?: unknown[] }} A
 * @param {object} params
 * @param {import('express').Request} params.req
 * @param {A} params.agent
 * @param {string[]} [params.accessibleMcpServerNames]
 * @returns {Promise<A>}
 */
async function withoutOffTools({ req, agent, accessibleMcpServerNames }) {
  const off = offServers(req.user, req.config?.modelSpecs, agent?.id);
  if (!off || !agent.tools?.some((tool) => String(tool).includes(Constants.mcp_delimiter))) {
    return agent;
  }
  const tools = keepReachableMcpTools({
    tools: agent.tools,
    servers: await requestServerLists(req, accessibleMcpServerNames),
    canReachServer: (server) => !off.has(server),
  });
  return tools.length === agent.tools.length ? agent : { ...agent, tools };
}

/** The instruction for how `answer` asks to be answered, or undefined when it asks for nothing. */
function answerNote(answer) {
  const lines = Object.entries(known(answer, ANSWER_VALUES)).map(
    ([key, value]) => `- ${ANSWER_LINES[key][value]}`,
  );
  if (lines.length === 0) {
    return undefined;
  }
  return [
    'How this person chose to be answered:',
    ...lines,
    'This is about your own answers to them, not about what you write to others in their name. When they ask for something else in this chat, do what they ask.',
  ].join('\n');
}

/**
 * Appends how the person asked to be answered to `config.additional_instructions` (the turn's own tail, after what is cached),
 * when the turn's agent is the first one. Never to `instructions`, which stay the agent's.
 * @param {object} params
 * @param {import('express').Request} params.req
 * @param {{ id?: string }} params.agent the stored agent the run starts from
 * @param {{ additional_instructions?: string }} params.config the initialized agent of this turn
 */
function addAnswerNote({ req, agent, config }) {
  const answer = req.user?.personalization?.vera?.answer;
  const rootAgent = answer ? rootSpec(req.config?.modelSpecs)?.preset?.agent_id : undefined;
  if (!rootAgent || agent?.id !== rootAgent) {
    return;
  }
  const note = answerNote(answer);
  if (note) {
    config.additional_instructions = [config.additional_instructions ?? '', note]
      .filter(Boolean)
      .join('\n\n');
  }
}

/**
 * The face sent to `user` with the first agent wearing what they chose over the installation's look, part by part. The same
 * object when they chose nothing or faces are off.
 * @param {{ personalization?: object } | undefined} user
 * @param {{ looks?: Record<string, { character?: string }> } | undefined} face the face cut for this person
 * @param {{ list?: unknown[] } | undefined} modelSpecs
 */
function withPersonalLook(user, face, modelSpecs) {
  const root = rootSpec(modelSpecs)?.name;
  const own = known(user?.personalization?.vera?.look, LOOK_VALUES);
  if (!face || !root || Object.keys(own).length === 0 || !canUseVoice(user, root)) {
    return face;
  }
  const installed = face.looks?.[root];
  /* The head draws the first agent only as a woman, `bob` otherwise (`client/src/components/Face/look.ts`): the parts are put over that. */
  const base = LOOK_VALUES.character.includes(installed?.character)
    ? installed
    : { character: 'bob' };
  return { ...face, looks: { ...face.looks, [root]: { ...base, ...own } } };
}

/**
 * The voices of a round (`/v1/initiative/sources`) with the services the person turned off taken out of the first one: what
 * her own rounds read follows the same switch as her chats. The person's record is read now: a round is nobody's request.
 * @param {{ id: string }} person
 * @param {Array<{ id: string, servers: string[], sources: { server: string }[], web: string | null }> | null} voices
 */
async function withoutOffSources(person, voices) {
  if (voices == null) {
    return voices;
  }
  const found = await require('~/models').getUserById(person.id, 'personalization.vera');
  if (!found?.personalization?.vera?.off?.length) {
    return voices;
  }
  const { getAppConfig } = require('~/server/services/Config/app');
  const modelSpecs = (await getAppConfig({ baseOnly: true }))?.modelSpecs;
  const spec = rootSpec(modelSpecs);
  const off = offServers(found, modelSpecs, spec?.preset?.agent_id);
  if (!off) {
    return voices;
  }
  return voices.map((voice) =>
    voice.id !== spec.name
      ? voice
      : {
          ...voice,
          servers: voice.servers.filter((server) => !off.has(server)),
          sources: voice.sources.filter((source) => !off.has(source.server)),
          web: off.has(voice.web) ? null : voice.web,
        },
  );
}

/**
 * The services the person of `req` could let their first agent use: those it mounts that they reach, without the
 * installation's own, each with its title and whether the account behind it is the person's.
 * @param {import('express').Request} req
 * @param {string} agentId the first agent's
 * @returns {Promise<{ name: string, title: string, mine: boolean }[]>}
 */
async function servicesFor(req, agentId) {
  const { getAgent } = require('~/models');
  const { resolveAllMcpConfigs } = require('./MCP');
  const agent = await getAgent({ id: agentId }, { tools: 1 });
  if (!agent?.tools?.length) {
    return [];
  }
  const names = mountedServers({
    tools: agent.tools,
    servers: await requestServerLists(req),
  }).filter((name) => !isServiceServer(name) && canReachConnector(req.user, name));
  const configs =
    (await resolveAllMcpConfigs(req.user.id, { id: req.user.id, role: req.user.role })) ?? {};
  const owners = tenantAccess(req.user.tenantId)?.serverOwners ?? {};
  return names
    .filter((name) => configs[name] != null)
    .map((name) => {
      const config = configs[name];
      return {
        name,
        title: config.title || name,
        /* A service each person signs in to, or one only they own, acts as them. */
        mine:
          Object.hasOwn(owners, name) ||
          config.requiresOAuth === true ||
          Object.keys(config.customUserVars ?? {}).length > 0,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

module.exports = {
  LOOK_VALUES,
  ANSWER_VALUES,
  rootSpec,
  choicesOf,
  offServers,
  requestServerLists,
  withoutOffTools,
  answerNote,
  addAnswerNote,
  withPersonalLook,
  withoutOffSources,
  servicesFor,
};
