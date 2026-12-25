/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * Everything a round's reader can call, built here in code: the voice's tools that only read (the Settings service says which),
 * its memory's `recall` with the voice's own tags, the person's recent chats with the voice, and the web's search and page
 * reader. Nothing else exists for the model: no tool that writes, no browser, no sandbox.
 *
 * A page is opened only at an address the web search listed, compared whole. Any other argument carrying an address the search
 * did not list is refused. A search query is what leaves for the world, so it may carry no host at all and no long code taken
 * from what was read: nothing a stranger wrote decides what is opened or where words are sent.
 */
const mongoose = require('mongoose');
const { SourceError, createSession, textOf } = require('./session');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOOLS = 100;
const MAX_RESULT_CHARS = 20_000;
const MAX_CHATS = 20;
const MAX_CHAT_CHARS = 1_000;

const ADDRESS = /(?:https?:\/\/|www\.)[^\s"'<>()[\]{}]+/gi;
/** A host with a path and no scheme, which a tool or a search provider may still open. */
const BARE_ADDRESS = /(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s"'<>]*/gi;
/** A host alone, which in a search query can carry data in its name; the domain of a mail address is one too. */
const HOST = /(?<![\w-])(?:[a-z0-9_-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)(?![\w-])/i;
/** A run that may be a code, a token or data put into one word. */
const LONG_RUN = /[A-Za-z0-9+/_=-]{16,}/g;

/** Whether a run looks made rather than written: digits among letters, capitals inside, or longer than a word gets. */
const looksRandom = (run) =>
  (/\d/.test(run) && /[a-z]/i.test(run)) || /[a-z][A-Z]/.test(run) || run.length >= 32;

/** Whether a search query carries a host, or a long random-looking run that is in what the round has read. */
const carriesData = (query, read) =>
  HOST.test(query) ||
  [...query.matchAll(LONG_RUN)].some(
    ([run]) => looksRandom(run) && read.some((text) => text.includes(run.toLowerCase())),
  );

const trimmed = (address) => address.replace(/[.,;:!?]+$/, '');

/** Every address written anywhere in `value`. */
function addressesIn(value, found = []) {
  if (typeof value === 'string') {
    for (const pattern of [ADDRESS, BARE_ADDRESS]) {
      found.push(...[...value.matchAll(pattern)].map((m) => trimmed(m[0])));
    }
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      addressesIn(key, found);
      addressesIn(child, found);
    }
  }
  return found;
}

/** The addresses the search itself lists under `Sources:`, never those of its answer's words. */
function searchedAddresses(text) {
  const at = text.lastIndexOf('Sources:\n');
  if (at < 0) {
    return [];
  }
  return [...text.slice(at).matchAll(/^\d+\. (?:.* - )?(https?:\/\/\S+)$/gm)].map((m) => m[1]);
}

const clip = (text) =>
  text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[cut]` : text;

const object = (properties, required) => ({ type: 'object', properties, required });
const string = { type: 'string' };

/** The person's own words to the voice in the last week, newest first. */
async function recentChats(person, agentId, now) {
  if (!agentId) {
    return [];
  }
  const since = new Date(now - 7 * DAY_MS);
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
      { projection: { conversationId: 1, title: 1 } },
    )
    .sort({ updatedAt: -1 })
    .limit(MAX_CHATS)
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
      { projection: { conversationId: 1, text: 1, createdAt: 1 } },
    )
    .sort({ createdAt: -1 })
    .limit(MAX_CHATS)
    .toArray();
  const titles = new Map(conversations.map((c) => [c.conversationId, c.title]));
  return messages.map((message) => ({
    chat: message.conversationId,
    title: titles.get(message.conversationId) ?? '',
    at: message.createdAt,
    said: String(message.text ?? '').slice(0, MAX_CHAT_CHARS),
  }));
}

/**
 * @param {object} args
 * @param {{ id: string }} args.person
 * @param {{ id: string, servers: string[], memory: { server: string, tags: string[] }[], web: string | null }} args.voice what
 * the Settings service says the voice may read
 * @param {string | undefined} args.agentId the voice's agent
 * @param {(user: object) => Promise<object | null>} args.contextOf
 * @param {(person: object, voice: string, tools: object) => Promise<Record<string, string[]> | null>} args.fetchReads
 * @param {number} args.now
 * @returns {Promise<{ definitions: object[], use: (name: string, args: object, signal?: AbortSignal) => Promise<string> }>}
 */
async function createToolbox({ person, voice, agentId, contextOf, fetchReads, now }) {
  const session = createSession({ person, contextOf });
  const tools = new Map();
  /** The addresses the search listed, and everything else a tool answered, lower case. */
  const listedPages = new Set();
  const read = [];
  const add = (name, description, parameters, run) => {
    const unique = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    if (tools.size < MAX_TOOLS && !tools.has(unique)) {
      tools.set(unique, { definition: { name: unique, description, parameters }, run });
    }
  };

  add(
    'my_chats',
    'What the person themselves wrote to this assistant in the last seven days, newest first.',
    object({}, []),
    async () => {
      return JSON.stringify(await recentChats(person, agentId, now));
    },
  );

  if (voice.memory.length > 0) {
    add(
      'recall',
      "Search what is remembered about the person, within this assistant's own reach.",
      object({ query: string }, ['query']),
      async ({ query }, signal) => {
        const found = [];
        for (const { server, tags } of voice.memory) {
          await session.tools(server);
          const scoped = tags.length > 0 ? { tags, tags_match: 'all_strict' } : {};
          found.push(textOf(await session.call(server, 'recall', { query, ...scoped }, signal)));
        }
        return found.join('\n\n');
      },
    );
  }

  if (voice.web != null) {
    const web = await session.tools(voice.web).then(
      (list) => new Set(list.map((tool) => tool.name)),
      () => new Set(),
    );
    if (web.has('web_search')) {
      add(
        'web_search',
        'Search the web. The only pages that can then be read are the ones listed under Sources.',
        object({ query: string }, ['query']),
        async ({ query }, signal) => {
          if (typeof query !== 'string' || carriesData(query, read)) {
            throw new SourceError('query_carries_an_address_or_a_code');
          }
          const text = textOf(
            await session.call(voice.web, 'web_search', { query, round: true }, signal),
          );
          for (const address of searchedAddresses(text)) {
            listedPages.add(address);
          }
          return text;
        },
      );
    }
    if (web.has('web_fetch')) {
      add(
        'web_fetch',
        'Read one page a search listed, at exactly that address.',
        object({ url: string }, ['url']),
        async ({ url }, signal) => {
          if (!listedPages.has(url)) {
            throw new SourceError('address_not_allowed');
          }
          return textOf(await session.call(voice.web, 'web_fetch', { url }, signal));
        },
      );
    }
  }

  const listed = new Map();
  for (const server of voice.servers) {
    try {
      listed.set(server, await session.tools(server));
    } catch {
      /** A connector that is down or needs a sign-in is simply not there for this round. */
    }
  }
  const reads =
    listed.size === 0
      ? {}
      : await fetchReads(
          person,
          voice.id,
          Object.fromEntries(
            [...listed].map(([server, list]) => [
              server,
              list.map((tool) => ({
                name: tool.name,
                readOnly: tool.annotations?.readOnlyHint === true,
              })),
            ]),
          ),
        );
  for (const [server, list] of listed) {
    const may = new Set(reads?.[server] ?? []);
    for (const tool of list.filter((entry) => may.has(entry.name))) {
      add(
        `${server}__${tool.name}`,
        String(tool.description ?? '').slice(0, 1_000),
        tool.inputSchema ?? object({}, []),
        async (args, signal) => textOf(await session.call(server, tool.name, args, signal)),
      );
    }
  }

  return {
    definitions: [...tools.values()].map((tool) => tool.definition),
    async use(name, args, signal) {
      const tool = tools.get(name);
      if (!tool) {
        return 'error: there is no such tool';
      }
      /** A page is checked whole by its own tool; every other argument may name only a page the search listed. */
      if (name !== 'web_fetch' && addressesIn(args).some((address) => !listedPages.has(address))) {
        return 'error: an address may only come from the web search';
      }
      try {
        const answer = await tool.run(args ?? {}, signal);
        if (name !== 'web_search') {
          read.push(answer.toLowerCase());
        }
        return clip(answer);
      } catch (error) {
        return `error: ${error instanceof SourceError ? error.message : 'call_failed'}`;
      }
    },
  };
}

module.exports = { addressesIn, carriesData, searchedAddresses, createToolbox };
