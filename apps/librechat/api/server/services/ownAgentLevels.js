/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md, "Levels of a connector" and "A lost connector".
 *
 * What a person's own agent may do with each connector it was given, and the connectors it has lost.
 *
 * The record names a level for each connector (`read`, `prepare`, `write`). What a level lets through is judged twice with
 * one rule, on the definitions the model receives and again where a call runs, the record read at that moment:
 *
 *   write    every tool of the connector; what asks today still asks
 *   prepare  every tool that some call of runs with no approval card; a call that would ask is refused, not asked
 *   read     of those, the ones known to only read (the Settings service answers, `agent-connectors.mjs`)
 *
 * No level brings back a tool every voice of the installation denies. With no answer from the Settings service nothing of
 * a connector is offered or run: neither what only reads nor what is denied can be told. The installation's own services
 * (memory, workspace, escalation...) are no connectors: an agent holds them as the first voice does, and no level touches them.
 *
 * A connector is lost when the person no longer reaches it, the installation no longer has it, or they have no account or
 * sign-in on it that answers. It is left out of the turn, refused where a call runs, told to the model once and to the
 * person in one line. Nothing is written: when it comes back it works again.
 */
const { logger } = require('@librechat/data-schemas');
const { Constants, normalizeServerName, splitMCPToolKey } = require('librechat-data-provider');
const {
  getUserMCPAuthMap,
  canRunWithoutCard,
  declaresReadOnly,
  getMissingCustomUserVars,
} = require('@librechat/api');
const { canReachConnector, isServiceServer } = require('./tenantAccess');
const { ownVoiceOfAgent } = require('./ownVoiceIds');

const db = () => require('~/models');

const LEVELS = Object.freeze(['read', 'prepare', 'write']);

/** On a request: what Settings answered of each server's tools, and the lost connectors of the agents its turn compiled. */
const ANSWERS = Symbol('ownAgentAnswers');
const LOST = Symbol('ownAgentLost');

const NOTICE = {
  en: (service, agent) => `${service} is no longer available. ${agent} goes on without it.`,
  it: (service, agent) => `${service} non è più disponibile. ${agent} va avanti senza.`,
};

/** What the model reads where a call would have asked and the level asks for none. */
const REFUSED =
  'This call needs an approval, and this agent was given this connector at a level that never asks for one, so it did not run. Do not try it again in another way; say what you would have done.';

/** The record id of the agent `agentId` of a person's own, or undefined for any other agent. */
const recordIdOf = (agentId) => ownVoiceOfAgent(agentId)?.slice('own-'.length);

/** The configured servers of `user`, by name. */
async function serverConfigs(user) {
  const { resolveAllMcpConfigs } = require('./MCP');
  return (await resolveAllMcpConfigs(user.id, { id: user.id, role: user.role })) ?? {};
}

/** Whether `user` has no account or sign-in on `server` that would answer them now. Connects to nothing. */
async function signedOut(user, server, config, setups) {
  const wanted = Object.keys(config.customUserVars ?? {});
  if (wanted.length > 0) {
    const authMap = await getUserMCPAuthMap({
      userId: user.id,
      servers: [server],
      findPluginAuthsByKeys: db().findPluginAuthsByKeys,
    });
    if (
      getMissingCustomUserVars(config, authMap?.[`${Constants.mcp_prefix}${server}`]).length > 0
    ) {
      return true;
    }
  }
  if (config.requiresOAuth !== true) {
    return false;
  }
  setups.value ??= require('./MCP').getMCPSetupData(user.id, {
    role: user.role,
    tenantId: user.tenantId,
  });
  const { needsSignIn } = require('./tenantMcpCall');
  return needsSignIn({ req: { user }, server, setup: await setups.value });
}

/**
 * The connectors of `connectors` that `user` cannot use now, each with the name the person knows it by.
 * @param {{ id: string, role?: string, email?: string, tenantId?: string }} user
 * @param {{ server: string }[]} connectors
 * @returns {Promise<{ server: string, label: string }[]>}
 */
async function lostConnectors(user, connectors) {
  if (connectors.length === 0) {
    return [];
  }
  const configs = await serverConfigs(user);
  const setups = {};
  const servers = [...new Set(connectors.map(({ server }) => server))];
  const gone = await Promise.all(
    servers.map(async (server) => {
      const config = Object.hasOwn(configs, server) ? configs[server] : undefined;
      const lost =
        !config ||
        !canReachConnector(user, server) ||
        (await signedOut(user, server, config, setups));
      return lost ? { server, label: config?.title || server } : null;
    }),
  );
  return gone.filter(Boolean);
}

/**
 * The servers a scheduled chat of the own agent `agentId` is not checked for, those it has lost: it goes on without them.
 * Undefined for any other agent, or with no record.
 * @param {{ id?: string, _id?: unknown, role?: string, email?: string, tenantId?: string }} user as their record holds them
 * @param {string} agentId
 */
async function lostForSchedule(user, agentId) {
  const recordId = recordIdOf(agentId);
  if (!recordId) {
    return undefined;
  }
  const person = { ...user, id: user.id ?? String(user._id) };
  const record = await db().getPersonAgent(person.id, recordId);
  if (!record) {
    return undefined;
  }
  return new Set((await lostConnectors(person, record.connectors)).map(({ server }) => server));
}

/** The one line of each connector in `lost`, for the person, about their agent `agent`. */
const lostLines = (lost, agent, language) =>
  lost.map(({ label }) => (NOTICE[language] ?? NOTICE.en)(label, agent));

/**
 * What a turn of the agent `agentId` goes on without: the note for its model, and the lines kept for the answer.
 * @returns {string | undefined} the note
 */
function noteLost(req, agentId, agent, lost) {
  if (lost.length === 0) {
    return undefined;
  }
  req[LOST] ??= new Map();
  req[LOST].set(agentId, { agent, lost });
  const names = lost.map(({ label }) => label).join(', ');
  return `These services this agent was given are not available now: ${names}. Go on without them: do not offer them or claim to have used them, and say that one is missing only if what you are asked needs it.`;
}

/**
 * What the answer of this turn carries of the lost connectors (`metadata.lostConnectors`): their servers, and a line for
 * each one the previous answer of the thread did not already go without.
 * @param {import('express').Request} req
 * @param {{ isCreatedByUser?: boolean, metadata?: { lostConnectors?: { servers?: string[] } } }[]} [history] the thread so far
 */
function lostMetadata(req, history) {
  if (!req?.[LOST]) {
    return undefined;
  }
  const { personLanguage } = require('@librechat/api');
  const previous = history?.findLast((message) => message.isCreatedByUser === false);
  const said = new Set(previous?.metadata?.lostConnectors?.servers);
  const servers = [];
  const notices = [];
  for (const { agent, lost } of req[LOST].values()) {
    servers.push(...lost.map(({ server }) => server));
    const news = lost.filter(({ server }) => !said.has(server));
    notices.push(...lostLines(news, agent, personLanguage(req.headers)));
  }
  return { servers, ...(notices.length > 0 && { notices }) };
}

/**
 * What the Settings service says of the tools `listed`, by server: `{ reads, denied, writeOnly }` as sets, and no entry
 * where it could not be asked. Asked once a request for each tool.
 * @param {import('express').Request} req
 * @param {Record<string, { name: string, readOnly: boolean }[]>} listed
 */
async function classify(req, listed) {
  req[ANSWERS] ??= new Map();
  const known = req[ANSWERS];
  const missing = {};
  for (const [server, tools] of Object.entries(listed)) {
    const asked = known.get(server)?.asked;
    const news = tools.filter(({ name }) => !asked?.has(name));
    if (news.length > 0) {
      missing[server] = news;
    }
  }
  if (Object.keys(missing).length > 0) {
    const { fetchAgentConnectorTools } = require('./tenantChoices');
    const answered = await fetchAgentConnectorTools(req.user, missing);
    for (const [server, tools] of Object.entries(missing)) {
      const answer = answered?.[server];
      if (!answer) {
        logger.warn(
          `[own agents] Settings did not say what ${server} may be used for: nothing of it is`,
        );
        continue;
      }
      const entry = known.get(server) ?? { asked: new Set(), reads: new Set(), denied: new Set() };
      tools.forEach(({ name }) => entry.asked.add(name));
      answer.reads?.forEach((name) => entry.reads.add(name));
      answer.denied?.forEach((name) => entry.denied.add(name));
      entry.writeOnly = answer.writeOnly === true;
      known.set(server, entry);
    }
  }
  return known;
}

/**
 * Of `calls` of one person's request, those their levels let through. A call is one tool of a connector: `key` the name the
 * head gives it, `server` its server, `upstream` the name the server lists it by.
 * @param {import('express').Request} req
 * @param {Map<string, string>} levels level by server
 * @param {{ key: string, server: string, upstream: string }[]} calls
 * @returns {Promise<Set<string>>} the keys
 */
async function allowed(req, levels, calls) {
  if (calls.length === 0) {
    return new Set();
  }
  const configs = await serverConfigs(req.user);
  const listed = {};
  for (const { server, upstream } of calls) {
    if (LEVELS.includes(levels.get(server))) {
      (listed[server] ??= []).push({
        name: upstream,
        readOnly: declaresReadOnly(server, configs[server]?.url, upstream),
      });
    }
  }
  const answers = await classify(req, listed);
  const policy = req.config?.endpoints?.agents?.toolApproval;
  const judged = await Promise.all(
    calls.map(async ({ key, server, upstream }) => {
      const level = levels.get(server);
      const entry = answers.get(server);
      if (!LEVELS.includes(level) || !entry?.asked.has(upstream) || entry.denied.has(upstream)) {
        return null;
      }
      if (level === 'write') {
        return key;
      }
      if (entry.writeOnly || (level === 'read' && !entry.reads.has(upstream))) {
        return null;
      }
      return (await canRunWithoutCard(policy, key, req.config?.mcpConfig)) ? key : null;
    }),
  );
  return new Set(judged.filter(Boolean));
}

const levelsOf = (record) =>
  new Map((record?.connectors ?? []).map(({ server, level }) => [server, level]));

/** The name a server lists the tool of `key` by, as far as the definition says. */
const upstreamName = (key, server, definition) =>
  definition?.serverToolName ?? splitMCPToolKey(key, [normalizeServerName(server)])[0];

/** How long the options page waits for a connector nothing has listed yet. */
const LIST_TIMEOUT_MS = 10_000;

/** The tools of `server` as the person's last list of them has them, listed now where there is none; null when it cannot be. */
async function catalogOf(user, server, config) {
  const { getMCPServerTools, getLastMCPServerTools } = require('~/server/services/Config');
  try {
    const known =
      (await getMCPServerTools(user.id, server, config)) ??
      (await getLastMCPServerTools(user.id, server, config));
    if (known) {
      return known;
    }
    const { reinitMCPServer } = require('~/server/services/Tools/mcp');
    const userMCPAuthMap = await getUserMCPAuthMap({
      userId: user.id,
      servers: [server],
      findPluginAuthsByKeys: db().findPluginAuthsByKeys,
    });
    const listed = await reinitMCPServer({
      user,
      serverName: server,
      serverConfig: config,
      userMCPAuthMap,
      returnOnOAuth: true,
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    return listed?.availableTools ?? null;
  } catch (error) {
    logger.warn(`[own agents] ${server} could not be listed: ${error?.message ?? error}`);
    return null;
  }
}

/** The levels a connector can offer with these tools, and why each other one is missing. */
function levelsOffered({ read, prepare, write, writeOnly }) {
  const missing = {};
  if (write === 0) {
    return { levels: [], missing: Object.fromEntries(LEVELS.map((l) => [l, 'all_denied'])) };
  }
  if (writeOnly) {
    return { levels: ['write'], missing: { read: 'browser', prepare: 'browser' } };
  }
  if (read === 0) {
    missing.read = 'nothing_read_only';
  }
  /* Reads are among what runs unasked, and that among everything: as many is the same set. */
  if (prepare === 0) {
    missing.prepare = 'everything_asks';
  } else if (prepare === read) {
    missing.prepare = 'same_as_read';
  } else if (prepare === write) {
    missing.prepare = 'same_as_write';
  }
  return { levels: LEVELS.filter((level) => !missing[level]), missing };
}

const nothingOffered = (why) => ({
  levels: [],
  missing: Object.fromEntries(LEVELS.map((level) => [level, why])),
});

/**
 * For each connector of `reachable` (configurations by server), the levels an agent can be given on it now and why each
 * other one is missing.
 * @param {{ user: object, config?: object }} req what stands for the request: the person and their app configuration
 * @param {Record<string, object>} reachable
 * @returns {Promise<Record<string, { levels: string[], missing: Record<string, string> }>>}
 */
async function offeredLevels(req, reachable) {
  const names = Object.keys(reachable);
  const lost = new Set(
    (
      await lostConnectors(
        req.user,
        names.map((server) => ({ server })),
      )
    ).map((l) => l.server),
  );
  const catalogs = new Map();
  await Promise.all(
    names
      .filter((server) => !lost.has(server))
      .map(async (server) => {
        const catalog = await catalogOf(req.user, server, reachable[server]);
        if (catalog && Object.keys(catalog).length > 0) {
          catalogs.set(
            server,
            Object.entries(catalog).map(([key, tool]) => ({
              key,
              upstream: upstreamName(key, server, tool),
            })),
          );
        }
      }),
  );
  const answers = await classify(
    req,
    Object.fromEntries(
      [...catalogs].map(([server, tools]) => [
        server,
        tools.map(({ upstream }) => ({
          name: upstream,
          readOnly: declaresReadOnly(server, reachable[server].url, upstream),
        })),
      ]),
    ),
  );
  const policy = req.config?.endpoints?.agents?.toolApproval;
  const offered = async (server) => {
    if (lost.has(server)) {
      return nothingOffered('unavailable');
    }
    const tools = catalogs.get(server);
    if (!tools) {
      return nothingOffered('not_listed');
    }
    const entry = answers.get(server);
    if (!entry) {
      return nothingOffered('not_classified');
    }
    const open = tools.filter(({ upstream }) => !entry.denied.has(upstream));
    const free = entry.writeOnly
      ? []
      : await Promise.all(
          open.map(({ key }) => canRunWithoutCard(policy, key, req.config?.mcpConfig)),
        );
    const unasked = open.filter((_tool, at) => free[at]);
    return levelsOffered({
      read: unasked.filter(({ upstream }) => entry.reads.has(upstream)).length,
      prepare: unasked.length,
      write: open.length,
      writeOnly: entry.writeOnly,
    });
  };
  return Object.fromEntries(
    await Promise.all(names.map(async (server) => [server, await offered(server)])),
  );
}

/**
 * The levels of the agent `agentId` as its record says them now, or null for an agent that is not a person's own.
 * A record that is gone, or not this person's, holds no connector.
 * @param {import('express').Request} req
 * @param {string | undefined} agentId
 */
async function connectorGate(req, agentId) {
  const recordId = recordIdOf(agentId);
  if (!recordId) {
    return null;
  }
  const record = await db().getPersonAgent(req.user.id, recordId);
  const levels = levelsOf(record);

  return {
    /** Of the catalog of `server`, keyed by tool name, what the model may be given. */
    async catalog(server, tools) {
      if (isServiceServer(server)) {
        return tools;
      }
      const kept = await allowed(
        req,
        levels,
        Object.entries(tools).map(([key, tool]) => ({
          key,
          server,
          upstream: upstreamName(key, server, tool),
        })),
      );
      return Object.fromEntries(Object.entries(tools).filter(([key]) => kept.has(key)));
    },

    /**
     * Of `calls` (`{ key, server, definition }`) those that may run now: the installation's own services, and of the
     * record's connectors that are not lost, what their level lets through.
     * @returns {Promise<Set<string>>} the keys
     */
    async running(calls) {
      const connectorCalls = calls.filter(({ server }) => !isServiceServer(server));
      const used = new Set(connectorCalls.map(({ server }) => server));
      const lost = await lostConnectors(
        req.user,
        (record?.connectors ?? []).filter(({ server }) => used.has(server)),
      );
      const open = new Map(levels);
      lost.forEach(({ server }) => open.delete(server));
      const kept = await allowed(
        req,
        open,
        connectorCalls.map(({ key, server, definition }) => ({
          key,
          server,
          upstream: upstreamName(key, server, definition),
        })),
      );
      calls.filter(({ server }) => isServiceServer(server)).forEach(({ key }) => kept.add(key));
      return kept;
    },
  };
}

/**
 * The refusal of a run of `userId`'s (`registerAskRefusal`): a call of an own agent that would ask, on a connector whose
 * level is not `write`, is refused instead. What a call's arguments decide is only known here.
 * @param {{ userId?: string }} context
 */
function refuseAsking({ userId }) {
  return async ({ toolName, executingAgentId }) => {
    const recordId = recordIdOf(executingAgentId);
    const at = toolName.lastIndexOf(Constants.mcp_delimiter);
    if (!recordId || at < 0) {
      return undefined;
    }
    try {
      const record = await db().getPersonAgent(userId, recordId);
      const connector = record?.connectors.find(({ server }) =>
        toolName.endsWith(`${Constants.mcp_delimiter}${normalizeServerName(server)}`),
      );
      if (connector) {
        return connector.level === 'write' ? undefined : REFUSED;
      }
      return isServiceServer(toolName.slice(at + Constants.mcp_delimiter.length))
        ? undefined
        : REFUSED;
    } catch (error) {
      logger.error(
        `[own agents] the level of a call could not be read: ${error?.message ?? error}`,
      );
      return REFUSED;
    }
  };
}

let registered = false;
/** Called once at startup. */
function registerOwnAgentRefusal() {
  if (!registered) {
    require('@librechat/api').registerAskRefusal(refuseAsking);
    registered = true;
  }
}

module.exports = {
  LEVELS,
  offeredLevels,
  lostConnectors,
  lostForSchedule,
  lostLines,
  noteLost,
  lostMetadata,
  connectorGate,
  refuseAsking,
  registerOwnAgentRefusal,
};
