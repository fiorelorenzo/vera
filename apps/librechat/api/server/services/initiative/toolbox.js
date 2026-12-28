/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * Everything a round's reader can call, built here in code: the voice's tools that only read (the Settings service says which),
 * its memory's `recall` with the voice's own tags, the person's recent chats with the voice, and the web's search and page
 * reader, and, only where code hands the round a start address, the pages of that site in a signed-in browser profile, through
 * the guard's read mode. Nothing else exists for the model: no tool that writes, no other use of a browser, no sandbox.
 *
 * A page is opened only at an address the search provider cited, compared whole, taken from the answer's data and never from its
 * words. No other argument of any call may carry a host, an address or a long code taken from what was read: nothing a stranger
 * wrote decides what is opened or where words are sent. An argument that names one item (an id, a path) is how a thing that
 * was found is opened, so it may hold a code, but never an address with a host. Words rewritten by the model are not caught.
 */
const mongoose = require('mongoose');
const { withoutAsked } = require('~/server/services/outside/askedChats');
const { createHash } = require('node:crypto');
const { logger, tenantCollection } = require('@librechat/data-schemas');
const { matcherOf } = require('./asked');
const { isMessaging } = require('./messaging');
const { SourceError, createSession, textOf } = require('./session');
const { records } = require('./sources');

const DAY_MS = 24 * 60 * 60 * 1000;
/** The most connector tools a round may open: each is a line until it does. */
const MAX_TOOLS = 300;
const MAX_OPENED = 15;
/**
 * A long answer is read once and sent again with every later call: only its start and its end are (a thread read oldest first
 * ends with its last reply), and `read_more` reads what is between.
 */
const HEAD_CHARS = 3_000;
const TAIL_CHARS = 2_000;
const MAX_RESULT_CHARS = HEAD_CHARS + TAIL_CHARS;
const MAX_CHATS = 20;
const MAX_CHAT_CHARS = 1_000;
/** The most web searches of one round. */
const MAX_SEARCHES = 10;
const OPENS_MAIL = /__(?:get|read)\w*(?:mail|message|thread)\w*content/i;
/**
 * What a round has in hand of a source its news came from, one tool each, by name: for a mailbox a search, one mail, several and
 * a thread; for a calendar or a tracker a list and a read. The list is the source's own where the server has it.
 */
const ITEM_READS = {
  mail: [
    /^(?:search|find)_?\w*(?:mail|message)/i,
    /^(?:get|read)_?\w*(?:mail|message)(?:_content)?$/i,
    /^(?:get|read)_?\w*(?:mail|message)s\w*batch$/i,
    /^(?:get|read)_?\w*thread(?:_content)?$/i,
  ],
  calendar: [/^(?:get|list|search)_?\w*events$/i, /^(?:get|read)_?\w*event$/i],
  tracker: [
    /^(?:list|search)_?\w*(?:issues|notifications)/i,
    /^(?:(?:get|read)_?\w*issue|searchentities)$/i,
  ],
  /** A chat that waits is named to the round by its id: what it needs is to read it. */
  whatsapp: [/^SessionFindAll$/, /^MessageHistory$/],
  telegram: [/^get_history$/],
  slack: [/^slack_read_channel$/, /^slack_read_thread$/],
};

/** An address that says how to get there: any scheme, or `//host`. */
const URL_ADDRESS =
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|\b(?:https?|ftp|file|wss?):\/?(?=[\w-]+\.[\w-])|(?<![\w:/])\/\/(?=[\w-]+\.[\w-]))[^\s"'<>]*/gi;
/**
 * A host or an IP address alone or with a path, a query or a fragment. The domain of a mail address is the person's own kind of
 * search term and a file name is not a host.
 */
const HOST_ADDRESS =
  /(?<![\p{L}\p{N}_@-])(?<![\p{L}\p{N}_-][./])(?:(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\p{M}\p{N}_-]+\.)+(?!(?:pdf|docx?|xlsx?|pptx?|txt|csv|json|ya?ml|xml|html?|png|jpe?g|md)\b)(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+))(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}_]|@)[/?#]?[^\s"'<>]*/giu;
/** A host anywhere, mail addresses included, and an IP address: what a search query may not hold. */
const ANY_HOST =
  /(?<![\p{L}\p{N}_-])(?:[\p{L}\p{M}\p{N}_-]+\.)+(?!(?:pdf|docx?|xlsx?|pptx?|txt|csv|json|html?|png|jpe?g)\b)(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)(?![\p{L}\p{N}_-])|(?<![\p{L}\p{N}_.])(?:\d{1,3}\.){3}\d{1,3}(?![\p{L}\p{N}_.])|(?:[0-9a-f]{1,4}:){3,}[0-9a-f:]*/iu;
/** A run that may be a code, a token or data put into one word. */
const LONG_RUN = /[A-Za-z0-9+/_=-]{16,}/g;
/** An argument that names one item. */
const NAMES_AN_ITEM =
  /(?:^|_)(?:id|ids|key|keys|identifier|token|cursor|path|file|filename)$|[a-z](?:Id|Ids|Key|Token|Cursor|Path)$/;

/** Whether a run looks made rather than written: digits among letters, capitals inside, or longer than a word gets. */
const looksRandom = (run) =>
  (/\d/.test(run) && /[a-z]/i.test(run)) || /[a-z][A-Z]/.test(run) || run.length >= 32;

/** Whether `value` holds a long random-looking run that is in what the round has read. */
const carriesCode = (value, read) =>
  [...value.matchAll(LONG_RUN)].some(
    ([run]) => looksRandom(run) && read.some((text) => text.includes(run.toLowerCase())),
  );

/** Whether a text holds an address of any form. */
const carriesAddress = (text) => ANY_HOST.test(text) || text.search(URL_ADDRESS) >= 0;

/** Whether a search query carries a host or a code taken from what was read. */
const carriesData = (query, read) =>
  ANY_HOST.test(query) || query.search(URL_ADDRESS) >= 0 || carriesCode(query, read);

/** Whether any argument of a connector's call carries an address the search did not cite, or a code taken from what was read. */
function leaks(value, read, listed, name = '') {
  if (typeof value === 'string') {
    const item = NAMES_AN_ITEM.test(name);
    const patterns = item ? [URL_ADDRESS] : [URL_ADDRESS, HOST_ADDRESS];
    const addresses = patterns.flatMap((pattern) => [...value.matchAll(pattern)].map((m) => m[0]));
    return (
      addresses.some((address) => !listed.has(address)) ||
      (!item && !listed.has(value) && carriesCode(value, read))
    );
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, child]) =>
        leaks(key, read, listed) || leaks(child, read, listed, Array.isArray(value) ? name : key),
    );
  }
  return false;
}

/** An answer this long, once what was asked is taken out, is content and not an echo of the question. */
const MIN_CONTENT_CHARS = 200;

/** Every string in a call's arguments, lower case. */
function stringsOf(value, found = []) {
  /** Telegram names a chat by a number. */
  if (typeof value === 'string' || typeof value === 'number') {
    found.push(String(value).toLowerCase());
  } else if (value !== null && typeof value === 'object') {
    Object.values(value).forEach((child) => stringsOf(child, found));
  }
  return found;
}

/**
 * Whether an answer showed the round the source `ref`: it names it, whole, in a call that did not ask for it by name, or it
 * answered a call for it with more than the question back.
 */
function sawSource(answers, ref) {
  if (ref.length < 4) {
    return false;
  }
  const wanted = ref.toLowerCase();
  const whole = new RegExp(`(?<![\\w-])${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
  return answers.some(({ text, asked }) => {
    if (!asked.includes(wanted)) {
      return whole.test(text);
    }
    return (
      asked.reduce((rest, value) => rest.replaceAll(value, ''), text).trim().length >=
      MIN_CONTENT_CHARS
    );
  });
}

const asPath = (path) => String(path).replace(/^(?:\.\/)+|\/+$/g, '');

/** Notes the files a call of the workspace answered for: the one read or looked at, or those a folder lists. */
function sawFiles(files, tool, args, text) {
  const verb = tool.replace(/^workspace_/, '');
  if (verb === 'read' && args.path) {
    files.add(asPath(args.path));
    return;
  }
  if (verb !== 'stat' && verb !== 'list') {
    return;
  }
  try {
    const answer = JSON.parse(text);
    if (verb === 'stat' && answer.type === 'file' && args.path) {
      files.add(asPath(args.path));
    }
    const folder = args.path ? `${asPath(args.path)}/` : '';
    for (const entry of answer.entries ?? []) {
      if (entry.type === 'file') {
        files.add(`${folder}${entry.name}`);
      }
    }
  } catch {
    /* an answer that cannot be read shows no file */
  }
}

const clipped = (value) => (typeof value === 'string' ? value.slice(0, 80) : value);

/** A schema without what a call does not need: titles, examples, and all but the start of each description. */
function compact(schema) {
  if (Array.isArray(schema)) {
    return schema.map(compact);
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !['$schema', 'title', 'examples'].includes(key))
      .map(([key, value]) => {
        if (key === 'description') {
          return [key, clipped(value)];
        }
        /** A map of names to schemas: a name may be `title` or `description`. */
        if (key === 'properties' || key === '$defs' || key === 'definitions') {
          return [
            key,
            Object.fromEntries(Object.entries(value).map(([name, one]) => [name, compact(one)])),
          ];
        }
        return [key, compact(value)];
      }),
  );
}

/** A tool in one line: its name and the first sentence of what it says of itself. */
const lineOf = ({ name, description }) => {
  const first = description
    .trim()
    .split(/(?<=[.!?])\s|\n/)[0]
    .slice(0, 60);
  return first === '' ? name : `${name}: ${first}`;
};

/** A memory answer with what a client's voice wrote taken out; nothing of an answer that cannot be read that way. */
function withoutClients(text) {
  try {
    const { results } = JSON.parse(text);
    return JSON.stringify({
      results: results.filter(
        (entry) => !(entry.tags ?? []).some((tag) => tag.startsWith('client:')),
      ),
    });
  } catch {
    return '{"results":[]}';
  }
}

const object = (properties, required) => ({ type: 'object', properties, required });
const string = { type: 'string' };

/** The person's own words to the voice in the last week, newest first. */
async function recentChats(person, agentId, now) {
  if (!agentId) {
    return [];
  }
  const since = new Date(now - 7 * DAY_MS);
  const conversations = await tenantCollection(mongoose.connection.collection('conversations'))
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
 * @param {Array<{ kind: string, count: number }>} [args.news] what the round was started by: the reading tools of the
 * connectors those came from are the model's own from its first call, not behind `open_tools`
 * @param {Array<{ ref: string, artifact?: true }>} [args.asked] what already asks the person (`asked.js`): an answer that
 * names one says so
 * @param {AbortSignal} [args.signal] the round's time, which connecting counts in
 * @param {Array<{ server: string, start: string, hosts?: string[], ref?: string, prefix?: string }>} [args.pages] browser mounts whose site the round may
 * read, each from the address code chose, with the further hosts it named; none unless code hands one
 * @returns {Promise<{ definitions: object[], use: (name: string, args: object, signal?: AbortSignal) => Promise<string>,
 *   cited: (url: string) => boolean, hasRead: (ref: string) => boolean, versionOf: (ref: string) => string | null,
 *   close: () => Promise<void> }>} `close` ends what reads the pages
 */
async function createToolbox({
  person,
  voice,
  agentId,
  contextOf,
  fetchReads,
  now,
  news = [],
  asked = [],
  signal,
  pages = [],
}) {
  const asking = matcherOf(asked);
  /** Only what an answer itself names is said of it: a ref of another voice's work reaches no round that did not read it. */
  const noted = (text) => {
    const named = asking.named(text);
    return named.length > 0
      ? `\n[already asked on the person's screen, so no matter rests only on these: ${named.join(', ')}]`
      : '';
  };
  /** Every call is the voice's: the workspace refuses one that names none, and the web search picks its model by it. */
  const session = createSession({ person, contextOf, agentId });
  /** A connector that does not answer in the round's time is left out, like one that is down. */
  const toolsOf = (server) =>
    new Promise((resolve) => {
      signal?.addEventListener('abort', () => resolve(null), { once: true });
      session.tools(server).then(resolve, () => resolve(null));
    });
  const tools = new Map();
  /** The addresses the search provider cited, and everything else a tool answered, lower case. */
  const listedPages = new Set();
  const read = [];
  /** What the round was told of the matters already recorded: its codes may not leave either, and it is nothing read. */
  const recorded = [];
  /** Each answer with what its call asked, for telling a source that was read from one only echoed back. */
  const answers = [];
  /** The files of the voice's folder the workspace itself answered for: by a read, a stat or a list. */
  const files = new Set();
  /** When each item a JSON answer held last changed, and each event's own line: what a matter's source said. */
  const versions = new Map();
  let searches = 0;
  let cut = 0;
  /** The answers that were cut, whole, for `read_more`, with whether what is read of one counts as having read a source. */
  const long = [];
  /** What of an answer the model is shown, which is all a source can have been read from. */
  const shown = (text, counts, asked) => {
    if (text.length <= MAX_RESULT_CHARS) {
      return { parts: [text], text };
    }
    long.push({ text, counts, asked });
    const head = text.slice(0, HEAD_CHARS);
    const tail = text.slice(-TAIL_CHARS);
    const missing = text.length - MAX_RESULT_CHARS;
    return {
      parts: [head, tail],
      text: `${head}\n[cut: ${missing} characters left out here; read them with read_more {"answer": ${long.length}, "offset": ${HEAD_CHARS}}]\n${tail}`,
    };
  };
  /** The connectors' tools: their schemas are read on demand, so a voice with many costs a line each. */
  const deferred = [];
  const add = (name, description, parameters, run) => {
    const unique = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    if (tools.has(unique)) {
      return;
    }
    if (tools.size >= MAX_TOOLS) {
      cut += 1;
      return;
    }
    tools.set(unique, { definition: { name: unique, description, parameters }, run });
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
          const text = textOf(await session.call(server, 'recall', { query, ...scoped }, signal));
          found.push(tags.length > 0 ? text : withoutClients(text));
        }
        return found.join('\n\n');
      },
    );
  }

  if (voice.web != null) {
    const web = new Set(((await toolsOf(voice.web)) ?? []).map((tool) => tool.name));
    if (web.has('web_search')) {
      add(
        'web_search',
        'Search the web. The only pages that can then be read are the ones listed under Sources.',
        object({ query: string }, ['query']),
        async ({ query }, signal) => {
          if (typeof query !== 'string' || carriesData(query, [...read, ...recorded])) {
            throw new SourceError('query_carries_an_address_or_a_code');
          }
          searches += 1;
          if (searches > MAX_SEARCHES) {
            throw new SourceError('no_more_searches');
          }
          const raw = await session.call(voice.web, 'web_search', { query, round: true }, signal);
          /** The provider's citations as data: a list the answer's words carry is not one. */
          for (const address of raw.structuredContent?.sources ?? []) {
            listedPages.add(address);
          }
          return textOf(raw);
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
          const text = textOf(await session.call(voice.web, 'web_fetch', { url }, signal));
          read.push(url.toLowerCase());
          answers.push({ text: url.toLowerCase(), asked: [] });
          return text;
        },
      );
    }
  }

  add(
    'read_more',
    'Read what was cut out of a long answer, from an offset.',
    object({ answer: { type: 'integer' }, offset: { type: 'integer' } }, ['answer', 'offset']),
    async () => '',
  );
  const listed = new Map();
  const lists = await Promise.all(voice.servers.map(toolsOf));
  for (const [index, server] of voice.servers.entries()) {
    if (lists[index] != null) {
      listed.set(server, lists[index]);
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
  const allowed = [...listed].flatMap(([server, list]) => {
    const may = new Set(reads?.[server] ?? []);
    return list
      .filter((entry) => may.has(entry.name))
      .map((tool) => ({
        server,
        tool,
        full: `${server}__${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
      }));
  });
  /** The source's own tools first, then what else reads such an item. */
  const direct = new Set();
  for (const source of voice.sources ?? []) {
    if (!news.some((entry) => entry.kind === source.kind)) {
      continue;
    }
    const own = (source.tools ?? []).map(({ tool }) => tool);
    const of = allowed.filter(({ server }) => server === source.server);
    (ITEM_READS[source.kind] ?? []).forEach((pattern, at) => {
      const chosen =
        (at === 0 && !isMessaging(source.kind) && of.find(({ tool }) => own.includes(tool.name))) ||
        of.find(({ tool }) => pattern.test(tool.name));
      if (chosen) {
        direct.add(chosen.full);
      }
    });
  }
  /** Added first, so the most tools a round is given never leaves them out. */
  allowed.sort((a, b) => Number(direct.has(b.full)) - Number(direct.has(a.full)));
  for (const { server, tool, full } of allowed) {
    if (!tools.has(full)) {
      deferred.push(full);
    }
    add(
      full,
      String(tool.description ?? '').slice(0, direct.has(full) ? 300 : 1_000),
      direct.has(full)
        ? compact(tool.inputSchema ?? object({}, []))
        : (tool.inputSchema ?? object({}, [])),
      async (args, signal) => {
        const text = textOf(await session.call(server, tool.name, args, signal));
        if (server === 'workspace') {
          sawFiles(files, tool.name, args, text);
        }
        return text;
      },
    );
  }

  if (cut > 0) {
    logger.warn(
      `[initiative] ${cut} tools of ${voice.id} are over the ${MAX_TOOLS} a round is given`,
    );
  }

  /** The tools that decide for themselves what may be asked of them, and so are not held to `leaks`. */
  const selfJudged = new Set(['web_fetch', 'web_search']);
  const starts = new Set();
  /** By the ref a page's matters rest on, whether the page was read: a matter of it may add a name of its own after a `/`. */
  const pageRefs = new Map();
  const pageOf = (ref) =>
    [...pageRefs.keys()].find((base) => ref === base || ref.startsWith(`${base}/`));
  /** Last of what is awaited: nothing after a page's process is started may fail the toolbox and leave it running. */
  for (const { server, start, hosts, ref, prefix = server } of pages) {
    let browser;
    try {
      browser = await session.browse(server, start, hosts);
    } catch (error) {
      logger.warn(
        `[initiative] the pages of ${server} cannot be read (${error instanceof SourceError ? error.message : (error?.name ?? 'Error')})`,
      );
      continue;
    }
    starts.add(start);
    if (ref) {
      pageRefs.set(ref, false);
    }
    /** As with the web's pages: only an address code gave or the site itself showed is opened, never one composed here. */
    const linked = new Set([start]);
    for (const tool of browser.tools) {
      const name = `${prefix}__${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      const opens = tool.name === 'open_page';
      if (opens) {
        selfJudged.add(name);
      }
      add(
        name,
        opens
          ? `${tool.description} The start page is ${start}; any other url must be one a snapshot showed.`
          : tool.description,
        tool.inputSchema,
        async (args, signal) => {
          if (opens && args.url != null && !linked.has(args.url)) {
            throw new SourceError('address_not_allowed');
          }
          const { text, isError } = await browser.use(tool.name, args, signal);
          if (isError) {
            /** The guard's own words: it relays nothing of a page or of the browser server in a refusal. */
            throw new SourceError(text);
          }
          if (ref && tool.name === 'take_snapshot') {
            pageRefs.set(ref, true);
          }
          for (const [, url] of text.matchAll(/ url="([^"]*)"/g)) {
            linked.add(url);
          }
          return text;
        },
      );
    }
  }

  /** Notes when the items of an answer last changed. */
  function note(text) {
    try {
      for (const record of records(JSON.parse(text))) {
        const [id, stamp] = record.split('|');
        versions.set(id, stamp);
      }
    } catch {
      for (const [line, id] of text.matchAll(/^.*\bID: ([^|\n]+?) \| Link:.*$/gm)) {
        versions.set(id, createHash('sha256').update(line).digest('base64url').slice(0, 22));
      }
    }
  }

  /** Every connector tool, and of those the ones still behind `open_tools`. */
  const reached = deferred.filter((name) => tools.has(name));
  const connectors = reached.filter((name) => !direct.has(name));
  const definitions = [...tools.values()]
    .map((tool) => tool.definition)
    .filter((definition) => !connectors.includes(definition.name));
  if (connectors.length > 0) {
    definitions.push(
      {
        name: 'open_tools',
        description: `Read what connector tools take, up to ${MAX_OPENED} at a time, before calling them with use_tool.`,
        parameters: object({ names: { type: 'array', items: string } }, ['names']),
      },
      {
        name: 'use_tool',
        description: 'Call one of the connector tools listed under open_tools.',
        parameters: object({ name: string, arguments: { type: 'object' } }, ['name']),
      },
    );
  }

  return {
    definitions,
    /** The connectors' tools, a line each, for the instructions: too long for one tool's description on some providers. */
    catalog: connectors.map((name) => lineOf(tools.get(name).definition)).join('\n'),
    /** A start page read is a page to record a matter from; `web_fetch` still opens only what the search listed. */
    cited: (url) => listedPages.has(url) || starts.has(url) || pageOf(url) != null,
    close: () => session.close(),
    asked: asking.covers,
    remember: (text) => recorded.push(text.toLowerCase()),
    hasRead: (ref) => pageRefs.get(pageOf(ref)) === true || sawSource(answers, ref),
    /** Whether the voice has a tool that opens a mail. */
    opensMail: reached.some((name) => OPENS_MAIL.test(name)),
    /** Whether a call asked for this item by its id: a list that only names it has not looked at it. */
    lookedAt: (id) => answers.some(({ asked }) => asked.includes(String(id).toLowerCase())),
    /** A file source: a mail or a page that names a path does not make it a file of the person's. */
    opened: (ref) => files.has(asPath(ref)),
    versionOf: (ref) => versions.get(ref) ?? null,
    async use(name, args, signal) {
      if (name === 'open_tools') {
        const opened = (Array.isArray(args?.names) ? args.names : [])
          .filter((one) => reached.includes(one))
          .slice(0, MAX_OPENED)
          .map((one) => tools.get(one).definition)
          .map(({ name: tool, description, parameters }) => ({
            name: tool,
            description: description.slice(0, 300),
            parameters: compact(parameters),
          }));
        return opened.length > 0
          ? JSON.stringify(opened)
          : 'error: name tools listed under open_tools';
      }
      if (name === 'use_tool') {
        return reached.includes(args?.name)
          ? this.use(args.name, args.arguments ?? {}, signal)
          : 'error: there is no such tool';
      }
      if (name === 'read_more') {
        const { text: whole, counts, asked } = long[args?.answer - 1] ?? {};
        const from = Math.max(Number(args?.offset) || 0, 0);
        const part = whole?.slice(from, from + MAX_RESULT_CHARS);
        if (!part) {
          return 'error: nothing was cut there';
        }
        if (counts) {
          answers.push({ text: part.toLowerCase(), asked });
        }
        const left = whole.length - from - part.length;
        return left > 0 ? `${part}\n[${left} more characters: offset ${from + part.length}]` : part;
      }
      const tool = tools.get(name);
      if (!tool) {
        return 'error: there is no such tool';
      }
      /** The web's two tools and a page's opening check their one argument themselves. */
      if (!selfJudged.has(name) && leaks(args, [...read, ...recorded], listedPages)) {
        return 'error: an argument may carry no address and no code taken from what was read';
      }
      try {
        const answer = await tool.run(args ?? {}, signal);
        /** A page is read for what it says, never as proof of a source: only its address is. */
        const counts = name !== 'web_search' && name !== 'web_fetch';
        const asked = counts ? stringsOf(args) : [];
        const seen = shown(answer, counts, asked);
        if (name !== 'web_search') {
          read.push(answer.toLowerCase());
          if (counts) {
            answers.push(...seen.parts.map((part) => ({ text: part.toLowerCase(), asked })));
          }
          note(answer);
        }
        return `${seen.text}${noted(answer)}`;
      } catch (error) {
        return `error: ${error instanceof SourceError ? error.message : 'call_failed'}`;
      }
    },
  };
}

module.exports = { MAX_SEARCHES, carriesAddress, carriesData, leaks, createToolbox };
