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
 *    where they run (`offForRun`, `loadToolsForExecution`), for her and for her own helpers (`category: helper`, which hold
 *    her servers), and out of what her own rounds read (`withoutOffSources`), what a scheduled chat is checked for
 *    (`offForSchedule`), what a plan of hers reads and writes (`offForVoice`) and what another voice is advertised for
 *    (`tenantOtherVoices.js`). Another agent she hands work to is a separate agent and keeps its own tools.
 *
 * It only narrows: a name in `off` takes a service away and can add none. The installation's own services (memory, escalation,
 * the workspace and the rest of `serviceServers`) are never turned off: the product depends on them.
 */
const { Constants, stripAgentIdSuffix } = require('librechat-data-provider');
const {
  canReachConnector,
  canUseVoice,
  installationVoices,
  isServiceServer,
  tenantAccess,
} = require('./tenantAccess');
const { keepReachableMcpTools, mountedServers } = require('./mcpToolHold');
const { buildMcpKeyServers } = require('./mcpKeyServers');
const { isPerson } = require('./guestRole');
const {
  WOMEN,
  ANSWER_LINES,
  ANSWER_VALUES,
  LOOK_VALUES: ALL_LOOK_VALUES,
  known,
  describeConnector,
} = require('./tenantAgentParts');

/** The first agent takes no character but the women's. */
const LOOK_VALUES = Object.freeze({ ...ALL_LOOK_VALUES, character: WOMEN });

/** The spec of the first agent: the one a new chat opens on (`softDefault`), or the only one, as the faces read it. */
function rootSpec(modelSpecs) {
  const list = installationVoices(modelSpecs);
  return (
    list.find((spec) => spec.softDefault === true) ?? (list.length === 1 ? list[0] : undefined)
  );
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

/** The services `user` turned off, never one of the installation's own; undefined when there are none. */
function turnedOff(user) {
  const off = user?.personalization?.vera?.off;
  if (!off?.length) {
    return undefined;
  }
  const names = [...off].filter((name) => !isServiceServer(name));
  return names.length > 0 ? new Set(names) : undefined;
}

/**
 * The services `user` turned off, when `agentId` is the first agent's own. Undefined when there is nothing to narrow, so the
 * common turn costs nothing. Her helpers are told by `offForRun`, which reads them.
 * @param {{ personalization?: { vera?: { off?: string[] } } } | undefined} user the person of the turn
 * @param {{ list?: unknown[] } | undefined} modelSpecs
 * @param {string | undefined} agentId
 * @returns {Set<string> | undefined}
 */
function offServers(user, modelSpecs, agentId) {
  const off = turnedOff(user);
  if (!off || typeof agentId !== 'string') {
    return undefined;
  }
  const rootAgent = rootSpec(modelSpecs)?.preset?.agent_id;
  /* An added conversation runs the agent under `<id>____<n>`. */
  return rootAgent && stripAgentIdSuffix(agentId) === rootAgent ? off : undefined;
}

/** @type {WeakMap<object, Promise<Set<string>>>} the first agent's helpers, read once a request */
const helpersByRequest = new WeakMap();

/** The ids of the helpers of the agent `rootAgent`: its subagents of category `helper`, which hold its own servers. */
function helpersOf(req, rootAgent) {
  let helpers = helpersByRequest.get(req);
  if (!helpers) {
    helpers = (async () => {
      const { getAgent, getAgents } = require('~/models');
      const root = await getAgent({ id: rootAgent }, { subagents: 1 });
      const ids = root?.subagents?.agent_ids ?? [];
      if (ids.length === 0) {
        return new Set();
      }
      const found = await getAgents({ id: { $in: ids }, category: 'helper' }, { id: 1 });
      return new Set(found.map((agent) => agent.id));
    })();
    helpersByRequest.set(req, helpers);
  }
  return helpers;
}

/**
 * The services turned off for a run of `agentId`'s tools: those of the person, when the agent is their first one or a helper
 * of it, wherever it runs (a chat, a resumed or scheduled turn, a handoff back, a subagent of herself).
 * @param {import('express').Request} req
 * @param {string | undefined} agentId
 * @returns {Promise<Set<string> | undefined>}
 */
async function offForRun(req, agentId) {
  const off = turnedOff(req.user);
  const rootAgent = off ? rootSpec(req.config?.modelSpecs)?.preset?.agent_id : undefined;
  if (!rootAgent || typeof agentId !== 'string') {
    return undefined;
  }
  const id = stripAgentIdSuffix(agentId);
  return id === rootAgent || (await helpersOf(req, rootAgent)).has(id) ? off : undefined;
}

/** The installation's voices, for what runs with no request of the person's. */
async function installationSpecs() {
  const { getAppConfig } = require('~/server/services/Config/app');
  return (await getAppConfig({ baseOnly: true }))?.modelSpecs;
}

/**
 * The services a scheduled chat of `agentId` is not checked for: those `user` turned off, when it runs the first agent.
 * @param {{ personalization?: object }} user as their record holds them
 * @param {string} agentId
 */
async function offForSchedule(user, agentId) {
  return turnedOff(user) ? offServers(user, await installationSpecs(), agentId) : undefined;
}

/**
 * The services a plan made in `voice` may neither read nor write for `user`: those they turned off, when the voice is the
 * first one.
 * @param {{ personalization?: object }} user as their record holds them
 * @param {string | undefined} voice the voice's id, as the planning service was told it
 */
async function offForVoice(user, voice) {
  const off = voice ? turnedOff(user) : undefined;
  return off && rootSpec(await installationSpecs())?.name === voice ? off : undefined;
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
  const off = await offForRun(req, agent?.id);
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

/** How the person asked the first agent to answer, when `agentId` is that agent. */
function firstAnswer(req, agentId) {
  const answer = req.user?.personalization?.vera?.answer;
  const rootAgent = answer ? rootSpec(req.config?.modelSpecs)?.preset?.agent_id : undefined;
  return rootAgent && agentId && stripAgentIdSuffix(agentId) === rootAgent ? answer : undefined;
}

/**
 * Appends how the person asked to be answered to `config.additional_instructions` (the turn's own tail, after what is cached):
 * an agent of their own as its record asks, the first agent as they chose for it. The one answering, one the chat hands off
 * to, or one added beside another. Never to `instructions`, which stay the agent's.
 * @param {object} params
 * @param {import('express').Request} params.req
 * @param {{ id?: string, ownAnswer?: object, additional_instructions?: string }} params.config an initialized agent of this turn
 */
function addAnswerNote({ req, config }) {
  const note = answerNote(config.ownAnswer ?? firstAnswer(req, config.id));
  if (note) {
    config.additional_instructions = [config.additional_instructions ?? '', note]
      .filter(Boolean)
      .join('\n\n');
  }
}

/**
 * The face sent to `user` with the first agent wearing what they chose over the installation's look, part by part, and those
 * parts as `own`, so the page keeps them over a face it saves. The same object when they chose nothing or faces are off.
 * @param {{ personalization?: object } | undefined} user
 * @param {{ looks?: Record<string, { character?: string }> } | undefined} face the face cut for this person
 * @param {{ list?: unknown[] } | undefined} modelSpecs
 */
function withPersonalLook(user, face, modelSpecs) {
  const root = rootSpec(modelSpecs)?.name;
  const own = known(user?.personalization?.vera?.look, LOOK_VALUES);
  /* A person account holds no voice of the installation: the one it dresses is the product's (`personApp.js`). */
  const theirs = isPerson(user) || canUseVoice(user, root);
  if (!face || !root || Object.keys(own).length === 0 || !theirs) {
    return face;
  }
  const installed = face.looks?.[root];
  /* The head draws the first agent only as a woman, `bob` otherwise (`client/src/components/Face/look.ts`): the parts are put over that. */
  const base = LOOK_VALUES.character.includes(installed?.character)
    ? installed
    : { character: 'bob' };
  return { ...face, own, looks: { ...face.looks, [root]: { ...base, ...own } } };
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
  const modelSpecs = await installationSpecs();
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
          /* A page read in a browser profile she may no longer use is not visited. */
          ...(voice.visits && { visits: voice.visits.filter((visit) => !off.has(visit.server)) }),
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
    .map((name) => describeConnector(name, configs[name], owners))
    .sort((a, b) => a.title.localeCompare(b.title));
}

module.exports = {
  LOOK_VALUES,
  ANSWER_VALUES,
  rootSpec,
  choicesOf,
  offServers,
  offForRun,
  offForSchedule,
  offForVoice,
  requestServerLists,
  withoutOffTools,
  answerNote,
  addAnswerNote,
  withPersonalLook,
  withoutOffSources,
  servicesFor,
};
