/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * What a source holds now, as hashes of its items: a connector asked as the person, over their own MCP connections, with a
 * tool that only reads (the Settings service names it), and the person's own chats with a voice. No text of an item leaves this
 * file, and none is logged.
 */
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { withoutAsked } = require('~/server/services/outside/askedChats');
const { logger, tenantCollection } = require('@librechat/data-schemas');
const { SourceError, createSession, textOf } = require('./session');
const { isMessaging, waitingChats } = require('./messaging');
const { pageOutcome } = require('./visits');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ITEMS = 200;
const HEADS_AT_ONCE = 25;

const hashOf = (value) => createHash('sha256').update(value).digest('base64url').slice(0, 22);

/** `args` with the instants and what `prepare` found put in their places. */
function filled(args, values) {
  if (typeof args === 'string') {
    const whole = /^\{(\w+)\}$/.exec(args)?.[1];
    if (whole && Array.isArray(values[whole])) {
      return values[whole];
    }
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
      value.createdAt ??
      /** A Jira search may answer no `updated`: an issue then counts once, as it enters the window. */
      value.fields?.created;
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

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    /** The parser's own message quotes the text. */
    throw new SourceError('unreadable_answer');
  }
}

/** By the id of each record of a JSON answer: the name a tool takes (a Jira issue's key before its number) and its title. */
function describedOf(value, found = new Map()) {
  if (value === null || typeof value !== 'object') {
    return found;
  }
  const id = value.id ?? value.key ?? value.identifier;
  if (id != null) {
    const title = value.fields?.summary ?? value.title;
    found.set(String(id), {
      name: String(value.key ?? id),
      ...(typeof title === 'string' && { subject: title }),
    });
  }
  for (const child of Object.values(value)) {
    describedOf(child, found);
  }
  return found;
}

/**
 * The items of an answer: what `pattern` cuts out of its text (its groups, or the whole match), else the records of its JSON.
 * Each is `{ hash, id, subject?, key? }`: `id` is what a tool would be asked by, `key` the card it is about where that is another, `subject` what the answer says of it, never kept.
 */
function itemsOf(raw, pattern) {
  if (pattern) {
    const text = textOf(raw);
    const matches = [...text.matchAll(new RegExp(pattern, 'gm'))];
    return matches.map((m, at) => {
      const item = m.length > 1 ? m.slice(1).join('|') : m[0];
      /** A calendar's item is its whole line, which names its title and then its id: the last one, whatever the title says. */
      const line = [...item.matchAll(/\bID: ([^|\n]+?) \| Link:/g)].at(-1);
      /** A notification has an id of its own, and its entry the address of the card it is about, which is what is read. */
      const card = /\/issue\/([A-Z][A-Z0-9]*-\d+)\b/.exec(
        text.slice(m.index, matches[at + 1]?.index),
      )?.[1];
      return {
        hash: hashOf(item),
        id: line?.[1] ?? item.split('|')[0],
        ...(line && { subject: item }),
        ...(card && { key: card }),
      };
    });
  }
  const value = raw.structuredContent ?? parsed(textOf(raw));
  const described = describedOf(value);
  return records(value).map((item) => {
    const id = item.split('|')[0];
    const { name = id, subject } = described.get(id) ?? {};
    return { hash: hashOf(item), id: name, ...(subject && { subject }) };
  });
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
  const session = createSession({ person, contextOf });
  const answers = new Map();
  /** The look at each messaging account. */
  const looks = new Map();
  const instants = {
    now: new Date(now).toISOString(),
    week: new Date(now + 7 * DAY_MS).toISOString(),
    since: new Date(now - 2 * DAY_MS).toISOString(),
  };

  function call(server, tool, args, signal) {
    const key = JSON.stringify([server, tool, args]);
    if (!answers.has(key)) {
      answers.set(key, session.call(server, tool, args, signal));
    }
    return answers.get(key);
  }

  async function connectorItems({ server, prepare, tools, pattern }) {
    const listed = new Set((await session.tools(server)).map((tool) => tool.name));
    const chosen = tools.find((candidate) => listed.has(candidate.tool));
    if (!chosen) {
      throw new SourceError('unknown_tool');
    }
    const values = { ...instants };
    if (prepare) {
      const raw = await call(server, prepare.tool, prepare.args);
      const found = new RegExp(prepare.pattern).exec(textOf(raw))?.[1];
      if (!found) {
        throw new SourceError('call_failed', `${prepare.tool} named no ${prepare.as}`);
      }
      values[prepare.as] = found;
    }
    return itemsOf(await call(server, chosen.tool, filled(chosen.args, values)), pattern);
  }

  /** The messages the person wrote to this voice in the last two days. */
  async function chatItems(voice) {
    const agentId = agents[voice];
    if (!agentId) {
      return [];
    }
    const since = new Date(now - 2 * DAY_MS);
    const conversations = await tenantCollection(mongoose.connection.collection('conversations'))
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
    const chats = await withoutAsked(
      person.id,
      conversations.map((c) => c.conversationId),
    );
    const messages = await tenantCollection(mongoose.connection.collection('messages'))
      .find(
        {
          user: person.id,
          conversationId: { $in: chats },
          isCreatedByUser: true,
          createdAt: { $gte: since },
        },
        { projection: { messageId: 1, conversationId: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(MAX_ITEMS)
      .toArray();
    /** News by the message, named by its chat: that is what a round is shown of it, and what a matter rests on. */
    return messages.map(({ messageId, conversationId }) => ({
      hash: hashOf(messageId),
      id: conversationId,
    }));
  }

  /** What `source` of `voice` holds now; throws when it cannot be read. A messaging source adds `answered`. */
  async function read(voice, source) {
    let answered;
    const look = async () => {
      if (source.kind === 'chats') {
        return chatItems(voice);
      }
      if (!isMessaging(source.kind)) {
        return connectorItems(source);
      }
      /** One look at an account for every voice that reads it, so they see the same chats and take no turn from each other. */
      const account = `${person.id}|${source.kind}|${source.account ?? source.server}`;
      if (!looks.has(account)) {
        looks.set(account, waitingChats({ source, call, tools: session.tools, now, account }));
      }
      const found = await looks.get(account);
      answered = found.answered;
      return found.items;
    };
    const items = await look().catch((error) => {
      throw error instanceof SourceError
        ? error
        : new SourceError('call_failed', [error?.name, error?.code].filter(Boolean).join(' '));
    });
    /** A messaging source says which chats it found with nothing waiting. */
    return Object.assign(items.slice(0, MAX_ITEMS), answered && { answered });
  }

  /**
   * One visit of a page (`visits.js`): the guard's read mode opens its start and reads it, in a process of its own that ends
   * with the visit. Only hashes of the page's lines leave this file.
   * @returns {Promise<{ outcome: 'read' | 'signed_out' | 'held' | 'failed', lines?: string[] }>}
   */
  read.page = async function page({ server, start, hosts }, signal) {
    let browser;
    try {
      browser = await session.browse(server, start, hosts);
      const opened = await browser.use('open_page', {}, signal);
      return pageOutcome(opened.isError ? opened : await browser.use('take_snapshot', {}, signal));
    } catch (error) {
      logger.info(
        `[initiative] ${person.id}: a page of ${server} was not visited (${error instanceof SourceError ? error.message : (error?.name ?? 'Error')})`,
      );
      return { outcome: 'failed' };
    } finally {
      await browser?.close();
    }
  };

  /**
   * Sender and subject of these items of `source`, by id; none where the source says nothing of them or cannot be asked.
   * @returns {Promise<Map<string, { from?: string, subject?: string }>>}
   */
  read.heads = async function heads({ server, head }, ids) {
    const found = new Map();
    if (!head) {
      return found;
    }
    try {
      await session.tools(server);
      for (let at = 0; at < ids.length; at += HEADS_AT_ONCE) {
        const values = { ...instants, ids: ids.slice(at, at + HEADS_AT_ONCE) };
        const raw = await call(server, head.tool, filled(head.args, values));
        for (const [, id, subject, from] of textOf(raw).matchAll(new RegExp(head.pattern, 'gm'))) {
          found.set(id, { from, subject });
        }
      }
    } catch (error) {
      /** An item nothing is known of goes to the general voice. */
      logger.info(
        `[initiative] ${person.id}: the new items could not be described (${error?.message})`,
      );
    }
    return found;
  };

  return read;
}

module.exports = { createReader, records };
