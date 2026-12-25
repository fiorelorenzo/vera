/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * What a source holds now, as hashes of its items: a connector asked as the person, over their own MCP connections, with a
 * tool that only reads (the Settings service names it), and the person's own chats with a voice. No text of an item leaves this
 * file, and none is logged.
 */
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { isHITLEnabled, toolWatchAsks, normalizeServerName } = require('@librechat/api');
const { Constants } = require('librechat-data-provider');
const {
  connect,
  invokeTool,
  approvalOf,
  askedByArguments,
} = require('~/server/services/tenantMcpCall');

const CALL_TIMEOUT_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ITEMS = 200;

const hashOf = (value) => createHash('sha256').update(value).digest('base64url').slice(0, 22);

/** `args` with the instants and what `prepare` found put in their places. */
function filled(args, values) {
  if (typeof args === 'string') {
    return args.replace(/\{(\w+)\}/g, (all, name) => values[name] ?? all);
  }
  if (Array.isArray(args)) {
    return args.map((value) => filled(value, values));
  }
  if (args !== null && typeof args === 'object') {
    return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, filled(v, values)]));
  }
  return args;
}

/** Every record of a JSON answer that has an identity and a time it changed, as `<id>|<time>`. */
function records(value, found = []) {
  if (value === null || typeof value !== 'object') {
    return found;
  }
  if (!Array.isArray(value)) {
    const id = value.id ?? value.key ?? value.identifier;
    const stamp =
      value.updatedAt ??
      value.updated_at ??
      value.updated ??
      value.fields?.updated ??
      value.createdAt;
    if (id != null && stamp != null) {
      found.push(`${id}|${stamp}`);
      return found;
    }
  }
  for (const child of Object.values(value)) {
    records(child, found);
  }
  return found;
}

const textOf = (raw) =>
  (Array.isArray(raw?.content) ? raw.content : [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('\n');

/** Why a source was skipped, in a word of ours: nothing a connector said is ever thrown on, since it is logged. */
class SourceError extends Error {}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    /** The parser's own message quotes the text. */
    throw new SourceError('unreadable_answer');
  }
}

/** The items of an answer: what `pattern` cuts out of its text (its groups, or the whole match), else the records of its JSON. */
function itemsOf(raw, pattern) {
  if (pattern) {
    return [...textOf(raw).matchAll(new RegExp(pattern, 'gm'))].map((m) =>
      m.length > 1 ? m.slice(1).join('|') : m[0],
    );
  }
  return records(raw.structuredContent ?? parsed(textOf(raw)));
}

/**
 * The reader of one check of one person: each server is connected once, and each call made once, however many voices mount it.
 * @param {object} args
 * @param {{ id: string }} args.person
 * @param {(user: object) => Promise<object | null>} args.contextOf `{ req, setup }` of a person (`machineConnectors.contextOf`)
 * @param {Record<string, string>} args.agents the agent of each voice
 * @param {number} args.now
 */
function createReader({ person, contextOf, agents, now }) {
  let context = null;
  const connections = new Map();
  const answers = new Map();
  const instants = {
    now: new Date(now).toISOString(),
    week: new Date(now + 7 * DAY_MS).toISOString(),
    since: new Date(now - 2 * DAY_MS).toISOString(),
  };

  async function connectionOf(server) {
    context ??= contextOf(person);
    const held = await context;
    if (held?.setup.mcpConfig?.[server] == null) {
      throw new SourceError('not_configured');
    }
    if (!connections.has(server)) {
      connections.set(server, connect({ req: held.req, server, setup: held.setup }));
    }
    const connected = await connections.get(server);
    if (connected.state !== 'connected') {
      throw new SourceError(connected.code);
    }
    return { held, tools: new Set(connected.tools.map((tool) => tool.name)) };
  }

  /** One call, refused where the tool policy would ask or refuse it: nothing here can answer a card. */
  async function call(held, server, tool, args) {
    const policy = held.req.config?.endpoints?.agents?.toolApproval;
    const decision = await approvalOf(policy, server)(tool, args);
    const name = `${tool}${Constants.mcp_delimiter}${normalizeServerName(server)}`;
    if (
      decision === 'deny' ||
      (isHITLEnabled(policy) && (decision !== 'allow' || toolWatchAsks(policy, name))) ||
      askedByArguments(policy, server)(tool, args) != null
    ) {
      throw new SourceError('tool_not_free');
    }
    const key = JSON.stringify([server, tool, args]);
    if (!answers.has(key)) {
      answers.set(
        key,
        invokeTool({
          req: held.req,
          server,
          config: held.setup.mcpConfig[server],
          tool,
          args,
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        }).then((raw) => {
          if (raw == null || raw.isError === true) {
            throw new SourceError('call_failed');
          }
          return raw;
        }),
      );
    }
    return answers.get(key);
  }

  async function connectorItems({ server, prepare, tools, pattern }) {
    const { held, tools: listed } = await connectionOf(server);
    const chosen = tools.find((candidate) => listed.has(candidate.tool));
    if (!chosen) {
      throw new SourceError('unknown_tool');
    }
    const values = { ...instants };
    if (prepare) {
      const raw = await call(held, server, prepare.tool, prepare.args);
      const found = new RegExp(prepare.pattern).exec(textOf(raw))?.[1];
      if (!found) {
        throw new SourceError('call_failed');
      }
      values[prepare.as] = found;
    }
    return itemsOf(await call(held, server, chosen.tool, filled(chosen.args, values)), pattern);
  }

  /** The messages the person wrote to this voice in the last two days. */
  async function chatItems(voice) {
    const agentId = agents[voice];
    if (!agentId) {
      return [];
    }
    const since = new Date(now - 2 * DAY_MS);
    const conversations = await mongoose.connection
      .collection('conversations')
      .find(
        {
          user: person.id,
          agent_id: agentId,
          updatedAt: { $gte: since },
          isTemporary: { $ne: true },
          subagentThread: { $exists: false },
        },
        { projection: { conversationId: 1 } },
      )
      .limit(MAX_ITEMS)
      .toArray();
    const messages = await mongoose.connection
      .collection('messages')
      .find(
        {
          user: person.id,
          conversationId: { $in: conversations.map((c) => c.conversationId) },
          isCreatedByUser: true,
          createdAt: { $gte: since },
        },
        { projection: { messageId: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(MAX_ITEMS)
      .toArray();
    return messages.map((message) => message.messageId);
  }

  /** The hashes of what `source` of `voice` holds now; throws when it cannot be read. */
  return async function read(voice, source) {
    const items = await (source.kind === 'chats' ? chatItems(voice) : connectorItems(source)).catch(
      (error) => {
        throw error instanceof SourceError ? error : new SourceError('call_failed');
      },
    );
    return items.slice(0, MAX_ITEMS).map(hashOf);
  };
}

module.exports = { createReader };
