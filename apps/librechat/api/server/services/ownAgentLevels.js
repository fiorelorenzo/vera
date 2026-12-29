/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md, "Levels of a connector" and "A lost connector".
 *
 * What a person's own agent may do with each connector it was given, and the connectors it has lost.
 *
 * The record names a level for each connector (`read`, `prepare`, `write`). What a level lets through is judged twice with
 * one rule, on the definitions the model receives and again where a call runs, the record read at that moment:
 *
 *   write    every tool of the connector; what asks today still asks
 *   prepare  what runs with no approval card and either only reads or changes something without deleting, archiving,
 *            restoring, sending, publishing, sharing or paying, as the catalog classifies it; a tool nobody classified is
 *            neither. A call that would ask is refused, not asked
 *   read     of those, the ones known to only read
 *
 * What a tool and a call do is the Settings service's to say (`agent-connectors.mjs`). No level brings back a tool every
 * voice of the installation denies. A call whose arguments decide is asked about as it runs, at `read` and at `prepare`; any
 * other is judged with its tool. With no answer from the service nothing of a connector is offered or run, such a call
 * included, and the model and the person are told it could not be checked. The installation's own services (memory, workspace, escalation...) are no
 * connectors: an agent holds them as the first voice does, and no level touches them.
 *
 * A view of an MCP App an own agent made calls its server at the same level: its binding names the agent (`mayAppCall`).
 * On a draft's trial (`ownAgentTrial.js`) every connector is held to `read` whatever its level on the sheet, and the record
 * read is the draft's, never a saved agent's: a save while the trial runs leaves it nothing.
 *
 * A connector is lost when the person no longer reaches it, the installation no longer has it, or their account or sign-in
 * on it waits for them. It is left out of the turn, refused where a call runs, told to the model once and to the person in
 * one line, which says which of the two it is: gone, or to be connected again. Nothing is written: when it comes back it
 * works again.
 *
 * What the person changes on the agent's page between two turns (a level, a connector added or taken off) is told to the
 * model once: each answer keeps what its turn ran with (`metadata.ownConnectors`), and the next one compares it with the
 * record (`noteChanged`).
 */
const { logger } = require('@librechat/data-schemas');
const { Constants, normalizeServerName, splitMCPToolKey } = require('librechat-data-provider');
const {
  isChatRead,
  isReadCall,
  isHITLEnabled,
  readCallRules,
  askCallRules,
  getUserMCPAuthMap,
  canRunWithoutCard,
  declaresReadOnly,
  getMissingCustomUserVars,
} = require('@librechat/api');
const { canReachConnector, isServiceServer } = require('./tenantAccess');
const { holdTeamConnectors } = require('./teamConnectors');
const { ownVoiceOfAgent } = require('./ownVoiceIds');
const { LEVELS } = require('./tenantAgentParts');

const db = () => require('~/models');

/**
 * Of each tool some call of which "reads and prepares" may make, by the head's key, as Settings last said: the name its
 * server lists it by, and whether its arguments decide. A call of one they do not decide is not asked about again. The same
 * for every person: it is the tool, not who reaches it.
 */
const JUDGED = new Map();

/** On a request: what Settings answered of each server's tools, what the agents its turn compiled go on without, and run with. */
const ANSWERS = Symbol('ownAgentAnswers');
const LOST = Symbol('ownAgentLost');
const RAN = Symbol('ownAgentRan');

/** A level as the model is told of it; `none` is a connector the agent does not have. */
const DOES = {
  read: 'only read',
  prepare: 'read and make drafts',
  write: 'read and make changes, sending included, asking first where it asks',
  none: 'use none of it, as it is not one of this agent’s services',
};

const NOTICE = {
  en: (service, agent) => `${service} is no longer available. ${agent} goes on without it.`,
  it: (service, agent) => `${service} non è più disponibile. ${agent} va avanti senza.`,
};
/** The line where the person still reaches the connector and only their account or sign-in on it waits for them. */
const RECONNECT = {
  en: (service, agent) => `${service} needs signing in again. ${agent} goes on without it.`,
  it: (service, agent) => `${service} va ricollegato. ${agent} intanto va avanti senza.`,
};
/** The line where nobody could say what the connector may be used for. */
const UNCHECKED = {
  en: (service, agent) => `${service} could not be checked just now. ${agent} goes on without it.`,
  it: (service, agent) => `Non è stato possibile controllare ${service}. ${agent} va avanti senza.`,
};
/** The line where one call could not be checked, and so was not made. */
const UNASKED = {
  en: (service, agent) =>
    `${service} could not be checked just now, so ${agent} did not make one of its calls.`,
  it: (service, agent) =>
    `Non è stato possibile controllare ${service}, quindi ${agent} non ha eseguito una sua chiamata.`,
};

/** What the model reads where a call would have asked and the level asks for none. */
const REFUSED =
  'This call needs an approval, and this agent was given this connector at a level that never asks for one, so it did not run. Do not try it again in another way; say what you would have done.';
/** What the model reads where a call does more than the level lets through. */
const REFUSED_CHANGE =
  'This agent was given this connector to read, or to read and prepare, and this call does more than that (it changes, deletes, archives, restores, sends, publishes, shares or pays, or nobody can say it does not), so it did not run. Do not try it again in another way; say what you would have done.';
/** What the model reads where nobody could be asked what a call does. */
const REFUSED_UNASKED =
  'This call did not run: what it does could not be checked just now. Nothing was looked at or changed by it: never say that it ran or that there is nothing there. Say that it could not be checked.';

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
  const { statusOf } = require('./tenantMcpCall');
  const status = await statusOf({ req: { user }, server, setup: await setups.value });
  /* A connection being made again, or one that failed, is the loader's to make: only what waits for the person is lost. */
  return (
    status.configurationState === 'needs_configuration' ||
    status.authorizationState === 'needs_authorization'
  );
}

/**
 * The connectors of `connectors` that `user` cannot use now, each with the name the person knows it by; `signIn` on one
 * they still reach, which connecting again brings back.
 * @param {{ id: string, role?: string, email?: string, tenantId?: string }} user
 * @param {{ server: string }[]} connectors
 * @returns {Promise<{ server: string, label: string, signIn?: true }[]>}
 */
async function lostConnectors(user, connectors) {
  if (connectors.length === 0) {
    return [];
  }
  /* A scheduled chat is checked for a person no request loaded (`lostForSchedule`). */
  await holdTeamConnectors(user);
  const configs = await serverConfigs(user);
  const setups = {};
  const servers = [...new Set(connectors.map(({ server }) => server))];
  const gone = await Promise.all(
    servers.map(async (server) => {
      const config = Object.hasOwn(configs, server) ? configs[server] : undefined;
      const label = config?.title || server;
      if (!config || !canReachConnector(user, server)) {
        return { server, label };
      }
      return (await signedOut(user, server, config, setups))
        ? { server, label, signIn: true }
        : null;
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
  lost.map(({ label, signIn }) => {
    const line = signIn ? RECONNECT : NOTICE;
    return (line[language] ?? line.en)(label, agent);
  });

/**
 * What a turn of the agent `agentId` goes on without: the note for its model, and the lines kept for the answer.
 * @returns {string | undefined} the note
 */
function noteLost(req, agentId, agent, lost) {
  if (lost.length === 0) {
    return undefined;
  }
  req[LOST] ??= new Map();
  req[LOST].set(agentId, { ...req[LOST].get(agentId), agent, lost });
  const named = (signIn) =>
    lost.filter((each) => Boolean(each.signIn) === signIn).map(({ label }) => label);
  const gone = named(false);
  const expired = named(true);
  return [
    gone.length > 0 &&
      `These services this agent was given are gone: ${gone.join(', ')}. The person cannot bring one back from here: never tell them to connect, reconnect or sign in to it, and if what you are asked needs it, say only that it is no longer available.`,
    expired.length > 0 &&
      `These services this agent was given are signed out: ${expired.join(', ')}. The person can sign in to them again on the Connections page (/connections): if what you are asked needs one, tell them that.`,
    'Go on without them: do not offer them or claim to have used them, and speak of them only if what you are asked needs one.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The id of the message the turn of `req` answers after: a resumed approval carries none, the paused turn's job says it. */
async function turnParent(req) {
  if (!req.resumeReplayed) {
    return req.body?.parentMessageId;
  }
  const { GenerationJobManager } = require('@librechat/api');
  const job = await GenerationJobManager.getJob(req.body.conversationId);
  return job?.metadata?.userMessage?.parentMessageId;
}

/** What the last answer of the agent `agentId` in this branch of the chat ran with, or undefined where none says. */
async function lastRanWith(req, agentId) {
  const conversationId = req.body?.conversationId;
  if (!conversationId || conversationId === Constants.NEW_CONVO) {
    return undefined;
  }
  const from = await turnParent(req);
  if (!from || from === Constants.NO_PARENT) {
    return undefined;
  }
  const rows = await db().getMessages(
    { conversationId, user: req.user.id },
    'messageId parentMessageId isCreatedByUser metadata.ownConnectors',
  );
  const byId = new Map(rows.map((row) => [row.messageId, row]));
  for (let row = byId.get(from); row; row = byId.get(row.parentMessageId)) {
    byId.delete(row.messageId);
    const ran = !row.isCreatedByUser && row.metadata?.ownConnectors?.[agentId];
    if (ran) {
      return ran;
    }
  }
  return undefined;
}

/**
 * Keeps what the turn of the agent `agentId` runs with for its answer, and gives the note for its model of what the person
 * changed since the last one. A connector in `lost` is `noteLost`'s to tell of: the turn does not run with it, so what the
 * answer before ran with is kept for it, and a change made meanwhile is told once it is back.
 * @param {import('express').Request} req
 * @param {string} agentId
 * @param {{ server: string, level: string }[]} connectors the record's now
 * @param {{ server: string }[]} lost
 * @returns {Promise<string | undefined>}
 */
async function noteChanged(req, agentId, connectors, lost) {
  const before = await lastRanWith(req, agentId);
  const was = levelsOf({ connectors: before });
  const now = levelsOf({ connectors });
  const out = new Set(lost.map(({ server }) => server));
  req[RAN] ??= {};
  req[RAN][agentId] = connectors.flatMap(({ server, level }) => {
    const ran = out.has(server) ? was.get(server) : level;
    return ran ? [{ server, level: ran }] : [];
  });
  if (!before) {
    return undefined;
  }
  /* One taken off that was gone already is nothing the person could bring back: nothing to say of it. */
  const removed = [...was.keys()].filter((server) => !now.has(server));
  for (const { server, signIn } of await lostConnectors(
    req.user,
    removed.map((server) => ({ server })),
  )) {
    if (!signIn) {
      out.add(server);
    }
  }
  const changed = [...new Set([...was.keys(), ...now.keys()])].filter(
    (server) => !out.has(server) && was.get(server) !== now.get(server),
  );
  if (changed.length === 0) {
    return undefined;
  }
  const configs = await serverConfigs(req.user);
  const changes = changed.map(
    (server) =>
      `${configs[server]?.title || server}: before you could ${DOES[was.get(server) ?? 'none']}; now you can ${DOES[now.get(server) ?? 'none']}.`,
  );
  return `Since your last answer in this conversation the person you work for changed, on this agent's page, what it may do. ${changes.join(' ')} It was their choice and it is what counts now: do not retry a tool you used earlier that you no longer have, and do not send them to an administrator or to connect or sign in for these. If what they ask needs more than you have, say so, and that they can change it on this agent's page.`;
}

/** What the answer of this turn carries of what its agents ran with (`metadata.ownConnectors`, by agent). */
const ranMetadata = (req) => req?.[RAN];

/**
 * The connectors of `unchecked` that the turn of the agent `agent` goes on without, Settings not having said what they may
 * be used for: the note for its model, and the lines kept for the answer.
 * @returns {string | undefined} the note
 */
function noteUnchecked(req, agentId, agent, unchecked) {
  if (unchecked.length === 0) {
    return undefined;
  }
  req[LOST] ??= new Map();
  const kept = req[LOST].get(agentId) ?? { agent, lost: [] };
  req[LOST].set(agentId, { ...kept, unchecked });
  const names = unchecked.map(({ label }) => label).join(', ');
  return `These services this agent was given could not be checked just now, so you have none of their tools: ${names}. You have not looked at them: never say that there is nothing there, and if what you are asked needs one, say that it could not be checked.`;
}

/** A call on `connector` that the turn of the agent `agent` did not make, nobody having said what it does: a line for the answer. */
function noteUnasked(req, agentId, agent, { server, label }) {
  req[LOST] ??= new Map();
  const kept = req[LOST].get(agentId) ?? { agent, lost: [] };
  req[LOST].set(agentId, { ...kept, unasked: new Map(kept.unasked).set(server, label) });
}

/**
 * What the answer of this turn carries of the connectors it went without (`metadata.lostConnectors`): their servers, and a
 * line for each one the previous answer of the thread did not already go without.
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
  const language = personLanguage(req.headers);
  for (const { agent, lost, unchecked = [], unasked = new Map() } of req[LOST].values()) {
    servers.push(...[...lost, ...unchecked].map(({ server }) => server));
    const news = (connectors) => connectors.filter(({ server }) => !said.has(server));
    notices.push(...lostLines(news(lost), agent, language));
    notices.push(
      ...news(unchecked).map(({ label }) => (UNCHECKED[language] ?? UNCHECKED.en)(label, agent)),
    );
    /* A call not made is news every time it happens. */
    notices.push(
      ...[...unasked.values()].map((label) => (UNASKED[language] ?? UNASKED.en)(label, agent)),
    );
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
      const entry = known.get(server) ?? {
        asked: new Set(),
        reads: new Set(),
        prepares: new Set(),
        judged: new Set(),
        denied: new Set(),
      };
      tools.forEach(({ name }) => entry.asked.add(name));
      for (const list of ['reads', 'prepares', 'judged', 'denied']) {
        answer[list]?.forEach((name) => entry[list].add(name));
      }
      entry.writeOnly = answer.writeOnly === true;
      entry.about = typeof answer.about === 'string' ? answer.about : undefined;
      known.set(server, entry);
    }
  }
  return known;
}

/** What the product says `server` is, where Settings said it of the tools this request asked about. */
const connectorAbout = (req, server) => req[ANSWERS]?.get(server)?.about;

/** Whether some call of `key` reads by what its arguments say (`readCalls`, and the chat's), whatever the tool else does. */
const readsByArguments = (policy, key) =>
  readCallRules(policy, key).length > 0 ||
  policy?.chat?.readCalls?.some((rule) => rule.tools.includes(key)) === true;

/** Whether what a call of `key` does is told by its arguments: a rule that asks or frees some calls, or the catalog. */
const toldByArguments = (policy, key, entry, upstream) =>
  entry.judged.has(upstream) ||
  readsByArguments(policy, key) ||
  askCallRules(policy, key).length > 0 ||
  policy?.chat?.writeCalls?.some((rule) => rule.tools.includes(key)) === true;

/**
 * Whether the level lets the tool through, asked of the tool: the calls of one whose arguments decide are judged again as
 * each runs (`refuseCalls`), and with no approval policy there is nothing to judge them, so none is let through.
 */
async function lets(req, level, entry, { key, upstream }) {
  if (!LEVELS.includes(level) || !entry?.asked.has(upstream) || entry.denied.has(upstream)) {
    return false;
  }
  if (level === 'write') {
    return true;
  }
  if (entry.writeOnly) {
    return false;
  }
  const policy = req.config?.endpoints?.agents?.toolApproval;
  if (level === 'read') {
    /* A read one argument of which makes it more than a read needs the hooks that judge it. */
    if (!entry.reads.has(upstream) || (entry.judged.has(upstream) && !isHITLEnabled(policy))) {
      return false;
    }
    return canRunWithoutCard(policy, key, req.config?.mcpConfig);
  }
  const whole = entry.prepares.has(upstream);
  if (!whole && !readsByArguments(policy, key)) {
    return false;
  }
  /* A tool only some calls of which may run needs the hooks that judge them. */
  if ((!whole || entry.judged.has(upstream)) && !isHITLEnabled(policy)) {
    return false;
  }
  return canRunWithoutCard(policy, key, req.config?.mcpConfig);
}

/**
 * Of `calls` of one person's request, those their levels let through. A call is one tool of a connector: `key` the name the
 * head gives it, `server` its server, `upstream` the name the server lists it by.
 * @param {import('express').Request} req
 * @param {Map<string, string>} levels level by server
 * @param {{ key: string, server: string, upstream: string }[]} calls
 * @returns {Promise<{ kept: Set<string>, unchecked: string[] }>} the keys, and the servers Settings did not answer for
 */
async function allowed(req, levels, calls) {
  if (calls.length === 0) {
    return { kept: new Set(), unchecked: [] };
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
  for (const { key, server, upstream } of calls) {
    const entry = answers.get(server);
    if (!entry?.asked.has(upstream)) {
      continue;
    }
    if (entry.prepares.has(upstream)) {
      JUDGED.set(key, { upstream, judged: entry.judged.has(upstream) });
    } else {
      JUDGED.delete(key);
    }
  }
  const judged = await Promise.all(
    calls.map(async (call) =>
      (await lets(req, levels.get(call.server), answers.get(call.server), call)) ? call.key : null,
    ),
  );
  return {
    kept: new Set(judged.filter(Boolean)),
    unchecked: Object.keys(listed).filter((server) => !answers.has(server)),
  };
}

/**
 * The smallest level that covers every one of `calls`, tools of one `server`: those every voice denies are left out, and a
 * tool that only reads counts as a read even where it asks today, which `asks` then says, since at `read` it does not run.
 * `level` is null where every one is denied, and the answer is null where Settings did not say what they do.
 * @param {import('express').Request} req
 * @param {string} server
 * @param {{ key: string, upstream: string }[]} calls
 * @returns {Promise<{ level: 'read' | 'prepare' | 'write' | null, asks?: boolean } | null>}
 */
async function coveringLevel(req, server, calls) {
  const url = (await serverConfigs(req.user))[server]?.url;
  const listed = calls.map(({ upstream }) => ({
    name: upstream,
    readOnly: declaresReadOnly(server, url, upstream),
  }));
  const entry = (await classify(req, { [server]: listed })).get(server);
  if (!entry) {
    return null;
  }
  const open = calls.filter(({ upstream }) => !entry.denied.has(upstream));
  if (open.length === 0) {
    return { level: null };
  }
  if (entry.writeOnly) {
    return { level: 'write' };
  }
  const reads = open.filter(({ upstream }) => entry.reads.has(upstream));
  const runs = await Promise.all(reads.map((call) => lets(req, 'read', entry, call)));
  const asks = runs.includes(false);
  if (reads.length === open.length) {
    return { level: 'read', asks };
  }
  const prepared = await Promise.all(
    open.map((call) => entry.reads.has(call.upstream) || lets(req, 'prepare', entry, call)),
  );
  return { level: prepared.every(Boolean) ? 'prepare' : 'write', asks };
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
function levelsOffered({ read, prepare, unasked, write, writeOnly, argued, known }) {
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
    missing.prepare = unasked === 0 ? 'everything_asks' : 'nothing_prepares';
  } else if (prepare === read) {
    /* A connector the product does not know says nothing of which actions only make drafts. */
    missing.prepare = known ? 'same_as_read' : 'drafts_untold';
  } else if (prepare === write && !argued) {
    /* With a rule on some call's arguments the two differ: one refuses there, the other asks or runs. */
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
    const at = (level) =>
      Promise.all(open.map((tool) => lets(req, level, entry, tool))).then(
        (let_) => let_.filter(Boolean).length,
      );
    const [read, prepare] = await Promise.all([at('read'), at('prepare')]);
    const free = await Promise.all(
      open.map(({ key }) => canRunWithoutCard(policy, key, req.config?.mcpConfig)),
    );
    return levelsOffered({
      read,
      prepare,
      unasked: free.filter(Boolean).length,
      write: open.length,
      writeOnly: entry.writeOnly,
      argued: open.some(({ key, upstream }) => toldByArguments(policy, key, entry, upstream)),
      known: entry.about !== undefined,
    });
  };
  return Object.fromEntries(
    await Promise.all(names.map(async (server) => [server, await offered(server)])),
  );
}

/** The draft `recordId` of `userId` as a trial runs it, every connector held to `read`; null when it is not their draft. */
async function triedDraft(userId, recordId) {
  const draft = await db().getPersonAgentDraft(userId);
  if (draft?.id !== recordId) {
    return null;
  }
  return { ...draft, connectors: draft.connectors.map((each) => ({ ...each, level: 'read' })) };
}

/**
 * The levels of the agent `agentId` as its record says them now, or null for an agent that is not a person's own.
 * A record that is gone, or not this person's, holds no connector. On a trial they are all `read`.
 * @param {import('express').Request} req
 * @param {string | undefined} agentId
 */
async function connectorGate(req, agentId) {
  const recordId = recordIdOf(agentId);
  if (!recordId) {
    return null;
  }
  const record =
    req.ownTrial?.id === recordId
      ? await triedDraft(req.user.id, recordId)
      : await db().getPersonAgent(req.user.id, recordId);
  const levels = levelsOf(record);
  const unanswered = new Set();

  return {
    /** Of the catalog of `server`, keyed by tool name, what the model may be given. */
    async catalog(server, tools) {
      if (isServiceServer(server)) {
        return tools;
      }
      const { kept, unchecked } = await allowed(
        req,
        levels,
        Object.entries(tools).map(([key, tool]) => ({
          key,
          server,
          upstream: upstreamName(key, server, tool),
        })),
      );
      unchecked.forEach((each) => unanswered.add(each));
      return Object.fromEntries(Object.entries(tools).filter(([key]) => kept.has(key)));
    },

    /** The note for the model of the connectors Settings said nothing of as they were defined; the person's line is kept. */
    async unchecked() {
      if (unanswered.size === 0) {
        return undefined;
      }
      const configs = await serverConfigs(req.user);
      return noteUnchecked(
        req,
        agentId,
        record?.name,
        [...unanswered].map((server) => ({ server, label: configs[server]?.title || server })),
      );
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
      const { kept } = await allowed(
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

/** The record's connector the head's key `toolName` is of: the longest name that ends it, since a name may hold `_mcp_`. */
function connectorOf(record, toolName) {
  let found;
  for (const connector of record?.connectors ?? []) {
    const suffix = `${Constants.mcp_delimiter}${normalizeServerName(connector.server)}`;
    if (toolName.endsWith(suffix) && suffix.length > (found?.suffix.length ?? 0)) {
      found = { ...connector, suffix };
    }
  }
  return found;
}

/**
 * The refusals of a run of `userId`'s (`registerToolRefusal`), for the calls of an own agent on a connector whose level is
 * not `write`: one that would ask is refused instead, and one whose arguments do more than the level lets through. What a
 * call's arguments decide is only known here.
 * @param {{ userId?: string, userEmail?: string, tenantId?: string, appConfig?: object,
 *   noteUnasked?: (agentId: string, agent: string, connector: { server: string, label: string }) => void }} context
 */
function refuseCalls({ userId, userEmail, tenantId, appConfig, noteUnasked }) {
  /* One person object a run, and no second wait for a service that did not answer. */
  const user = { id: userId, email: userEmail, tenantId };
  let silent = false;

  /** Why the call of a connector below `write` may not run, or undefined where its arguments let it. */
  async function judge(connector, toolName, toolInput) {
    const known = JUDGED.get(toolName);
    if (known && !known.judged) {
      return undefined;
    }
    /* The model's label for the call (`describeIntent`), which the tool never receives. */
    const { intent: _intent, ...args } = toolInput ?? {};
    const policy = appConfig?.endpoints?.agents?.toolApproval;
    if (!known && connector.level === 'prepare') {
      const rules = readCallRules(policy, toolName);
      if (isChatRead(policy, toolName, args) || (rules.length > 0 && isReadCall(rules, args))) {
        return undefined;
      }
    }
    const { server } = connector;
    const tool = known?.upstream ?? toolName.slice(0, -connector.suffix.length);
    const url = appConfig?.mcpConfig?.[server]?.url;
    const { fetchAgentCall } = require('./tenantChoices');
    const allowedCall = silent
      ? null
      : await fetchAgentCall(user, {
          server,
          tool,
          args,
          readOnly: declaresReadOnly(server, url, tool),
          level: connector.level,
        });
    if (allowedCall !== null) {
      return allowedCall ? undefined : REFUSED_CHANGE;
    }
    silent = true;
    return REFUSED_UNASKED;
  }

  return async ({ toolName, toolInput, executingAgentId }, asking) => {
    const recordId = recordIdOf(executingAgentId);
    const at = toolName.lastIndexOf(Constants.mcp_delimiter);
    if (!recordId || at < 0) {
      return undefined;
    }
    try {
      const saved = await db().getPersonAgent(userId, recordId);
      /* A draft on trial, or an agent deleted while it runs: nothing of its raises a card. */
      if (!saved && asking) {
        return REFUSED;
      }
      const record = saved ?? (await triedDraft(userId, recordId));
      const connector = connectorOf(record, toolName);
      if (!connector) {
        const service = isServiceServer(toolName.slice(at + Constants.mcp_delimiter.length));
        /* A connector taken off the agent is refused where the call runs; it must not raise a card first. */
        return asking && !service ? REFUSED : undefined;
      }
      if (connector.level === 'write') {
        return undefined;
      }
      if (asking) {
        return REFUSED;
      }
      const reason = await judge(connector, toolName, toolInput);
      if (reason === REFUSED_UNASKED) {
        const { server } = connector;
        const label = appConfig?.mcpConfig?.[server]?.title || server;
        noteUnasked?.(executingAgentId, record.name, { server, label });
      }
      return reason;
    } catch (error) {
      logger.error(
        `[own agents] the level of a call could not be read: ${error?.message ?? error}`,
      );
      return REFUSED;
    }
  };
}

/**
 * Whether a view of an MCP App that the own agent `agentId` made may make this call of `serverName`: the same level and the
 * same denied tools as the agent's own calls, the record read now. The caller has already refused what would ask.
 * @param {import('express').Request} req
 * @param {string} agentId the one the view's binding was signed for
 * @param {string} serverName
 * @param {string} tool as the server lists it
 * @param {Record<string, unknown>} args
 */
async function mayAppCall(req, agentId, serverName, tool, args) {
  const recordId = recordIdOf(agentId);
  const record = recordId && (await db().getPersonAgent(req.user.id, recordId));
  const level = record?.connectors.find(({ server }) => server === serverName)?.level;
  if (
    !LEVELS.includes(level) ||
    (
      await lostConnectors(
        req.user,
        record.connectors.filter(({ server }) => server === serverName),
      )
    ).length > 0
  ) {
    return false;
  }
  const url = (await serverConfigs(req.user))[serverName]?.url;
  const readOnly = declaresReadOnly(serverName, url, tool);
  const entry = (await classify(req, { [serverName]: [{ name: tool, readOnly }] })).get(serverName);
  if (!entry || entry.denied.has(tool)) {
    return false;
  }
  if (level === 'write') {
    return true;
  }
  const open = level === 'read' ? entry.reads : entry.prepares;
  if (entry.writeOnly || !open.has(tool)) {
    return false;
  }
  if (!entry.judged.has(tool)) {
    return true;
  }
  const { fetchAgentCall } = require('./tenantChoices');
  const call = { server: serverName, tool, args: args ?? {}, readOnly, level };
  return (await fetchAgentCall(req.user, call)) === true;
}

let registered = false;
/** Called once at startup. */
function registerOwnAgentRefusal() {
  if (!registered) {
    require('@librechat/api').registerToolRefusal(refuseCalls);
    registered = true;
  }
}

module.exports = {
  LEVELS,
  connectorAbout,
  offeredLevels,
  coveringLevel,
  lostConnectors,
  lostForSchedule,
  lostLines,
  noteLost,
  noteChanged,
  noteUnasked,
  lostMetadata,
  ranMetadata,
  connectorGate,
  refuseCalls,
  mayAppCall,
  registerOwnAgentRefusal,
};
