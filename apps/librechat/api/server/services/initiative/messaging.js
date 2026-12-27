/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The chats of a person's own messaging accounts that wait for them, read with tools that send nothing back: no read receipt,
 * no typing, no presence. What waits is decided here, before any model: a direct chat whose last message is the other
 * person's, or a group or a channel where the person is mentioned, replied to or asked by name since they last wrote there.
 * Muted and archived chats, bots, channel broadcasts and the person's own messages start nothing.
 *
 * Each item is one chat, `{ hash, id, subject }`: `id` is what the reading tools take, `hash` changes with the message that
 * makes it wait, and `subject` (who and the start of what they said) is for sorting it between voices and is never kept.
 */
const { createHash } = require('node:crypto');
const { SourceError, textOf } = require('./session');

/** How far back a chat is looked at: what the mail search looks back. */
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** The most chats listed, and of those the most read, at one look. */
const LISTED_CHATS = 40;
const READ_CHATS = 20;
/** The last messages read to tell whether a chat waits. */
const HISTORY = 20;
const SUBJECT_CHARS = 120;

const hashOf = (value) => createHash('sha256').update(value).digest('base64url').slice(0, 22);

const itemOf = (id, message, who, said) => ({
  hash: hashOf(`${id}|${message}`),
  id,
  subject: `${who}: ${String(said ?? '').replace(/\s+/g, ' ')}`.slice(0, SUBJECT_CHARS),
});

/** Whether `text` says `name` as a word of its own; a name under three letters says nothing. */
function says(text, name) {
  if (!name || name.length < 3) {
    return false;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(text ?? '');
}

const firstName = (name) =>
  String(name ?? '')
    .trim()
    .split(/\s+/)[0];

/** The JSON of an answer that may have words around it (OpenWA frames what others wrote). */
function jsonIn(raw) {
  const text = textOf(raw);
  const start = text.search(/\[\s*[{\]]|^\s*\{/);
  const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new SourceError('unreadable_answer');
  }
}

/** WhatsApp, through OpenWA: `SessionGetChats` lists, `MessageHistory` reads; neither marks anything seen. */
async function whatsapp({ call, server, since }) {
  const session = jsonIn(await call(server, 'SessionFindAll', {})).find(
    (one) => one.status === 'ready',
  );
  if (!session) {
    throw new SourceError('needs_sign_in');
  }
  const chats = jsonIn(
    await call(server, 'SessionGetChats', { sessionId: session.id, limit: LISTED_CHATS }),
  );
  const open = chats
    .filter(
      (chat) =>
        !chat.muted &&
        !chat.archived &&
        (chat.kind === 'individual' || chat.kind === 'group') &&
        chat.timestamp * 1000 >= since,
    )
    .slice(0, READ_CHATS);
  const items = [];
  for (const chat of open) {
    const messages = jsonIn(
      await call(server, 'MessageHistory', {
        sessionId: session.id,
        chatId: chat.id,
        limit: HISTORY,
      }),
    )
      .filter((message) => !message.isStatusBroadcast)
      .sort((a, b) => a.timestamp - b.timestamp);
    const mine = messages.findLastIndex((message) => message.fromMe);
    const theirs = messages.slice(mine + 1).filter((message) => message.timestamp * 1000 >= since);
    /** A group names a person by their number, or by the private id their own messages there carry. */
    const me = new Set([
      `${session.phone}@c.us`,
      ...messages.filter((message) => message.fromMe).map((message) => message.author),
    ]);
    const asks = (message) =>
      message.mentionedIds?.some((id) => me.has(id)) ||
      /** An id of one's own message starts with `true_`. */
      message.quotedMessage?.id?.startsWith('true_') ||
      says(message.body, session.phone) ||
      says(message.body, firstName(session.pushName));
    const waiting = chat.kind === 'group' ? theirs.filter(asks) : theirs;
    const last = waiting.at(-1);
    if (last) {
      items.push(itemOf(chat.id, last.id, chat.name, last.body || last.type));
    }
  }
  return items;
}

/** Telegram, through telegram-mcp: `list_chats` and `get_history` only read; `mark_as_read` is not registered at all. */
async function telegram({ call, server, since }) {
  const me = jsonIn(await call(server, 'get_me', {}));
  const answer = await call(server, 'list_chats', {
    limit: LISTED_CHATS,
    archived: false,
    unmuted_only: true,
  });
  const chats = textOf(answer).startsWith('No chats') ? [] : jsonIn(answer).results;
  const open = chats
    .filter(
      (chat) =>
        !chat.muted &&
        !chat.archived &&
        chat.type !== 'Channel' &&
        chat.chat_id !== me.id &&
        /** Only a bot's username ends so. */
        !/bot$/i.test(chat.username ?? ''),
    )
    .slice(0, READ_CHATS);
  const items = [];
  for (const chat of open) {
    const messages = jsonIn(
      await call(server, 'get_history', { chat_id: chat.chat_id, limit: HISTORY }),
    ).results.sort((a, b) => a.id - b.id);
    const mine = messages.findLastIndex((message) => message.out);
    const theirs = messages.slice(mine + 1).filter((message) => Date.parse(message.date) >= since);
    const sent = new Set(messages.filter((message) => message.out).map((message) => message.id));
    const asks = (message) =>
      sent.has(message.reply_to) ||
      says(message.text, me.username) ||
      says(message.text, firstName(me.name));
    let waiting = chat.type === 'User' ? theirs : theirs.filter(asks);
    /** Telegram counts a mention and a reply to them, which the words may not show. */
    if (waiting.length === 0 && chat.unread_mentions > 0) {
      waiting = theirs;
    }
    const last = waiting.at(-1);
    if (last) {
      items.push(
        itemOf(String(chat.chat_id), last.id, chat.name ?? chat.title, last.text ?? last.media),
      );
    }
  }
  return items;
}

/** The results of a Slack search, from the words its MCP server answers with. */
function slackResults(raw) {
  let text = textOf(raw);
  try {
    text = JSON.parse(text).results ?? text;
  } catch {
    /* the words alone */
  }
  if (!/^# Search Results/m.test(text)) {
    throw new SourceError('unreadable_answer');
  }
  return text
    .split(/^### Result /m)
    .slice(1)
    .flatMap((block) => {
      const channel = /^Channel: .*?\(ID: (\w+)\)/m.exec(block)?.[1];
      const ts = /^Message_ts: ([\d.]+)/m.exec(block)?.[1];
      if (!channel || !ts) {
        return [];
      }
      return [
        {
          channel,
          ts,
          from: /^From: (.*?)\s*(?:<[^>]*>)?\s*\(ID: (\w+)\)/m.exec(block),
          thread: /^Permalink: .*[?&]thread_ts=([\d.]+)/m.exec(block)?.[1],
          said: /^Text:\n([\s\S]*?)(?:\n(?:Context|---)|$)/m.exec(block)?.[1],
        },
      ];
    });
}

/** When the person last wrote in a channel or thread as read by Slack's MCP server, 0 if nothing there is theirs. */
function slackWroteAt(raw, me) {
  let text = textOf(raw);
  try {
    text = JSON.parse(text).messages ?? text;
  } catch {
    /* the words alone */
  }
  let author = null;
  let at = 0;
  for (const line of String(text).split('\n')) {
    const by = /^(?:=== .*?from |From: ).*\((U\w+|W\w+)\)/i.exec(line);
    if (by) {
      author = by[1];
    }
    const ts = /^(?:Message )?TS: ([\d.]+)/i.exec(line)?.[1];
    if (ts && author === me) {
      at = Math.max(at, Number(ts));
    }
  }
  return at;
}

/**
 * Slack, through its own MCP server: searches and reads, which move no read mark. Its answers say nothing of a muted channel,
 * and an archived one takes no message.
 */
async function slack({ call, server, since, tools }) {
  const described = (await tools(server)).find(
    (tool) => tool.name === 'slack_search_public_and_private',
  )?.description;
  const me = /user_id is (\w+)/.exec(described ?? '')?.[1];
  if (!me) {
    throw new SourceError('call_failed', 'slack named no user');
  }
  /** `after:` leaves its own day out. */
  const after = new Date(since - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const search = async (query, channelTypes) =>
    slackResults(
      await call(server, 'slack_search_public_and_private', {
        query,
        channel_types: channelTypes,
        sort: 'timestamp',
        include_context: false,
        limit: 20,
      }),
    ).filter((result) => result.from?.[2] !== me && Number(result.ts) * 1000 >= since);
  const found = [
    ...(await search(`to:me after:${after}`, 'im')),
    ...(await search(`<@${me}> after:${after}`, 'public_channel,private_channel,mpim')),
  ];
  const latest = new Map();
  for (const result of found) {
    if (!(Number(latest.get(result.channel)?.ts) >= Number(result.ts))) {
      latest.set(result.channel, result);
    }
  }
  const items = [];
  for (const result of [...latest.values()].slice(0, READ_CHATS)) {
    const read = result.thread
      ? await call(server, 'slack_read_thread', {
          channel_id: result.channel,
          message_ts: result.thread,
        })
      : await call(server, 'slack_read_channel', { channel_id: result.channel, limit: HISTORY });
    if (slackWroteAt(read, me) < Number(result.ts)) {
      items.push(itemOf(result.channel, result.ts, result.from?.[1] ?? '', result.said));
    }
  }
  return items;
}

const MESSAGING = { whatsapp, telegram, slack };

/** Whether a source kind is a messaging account: a chat of it is an item, looked at only once opened. */
const isMessaging = (kind) => Object.hasOwn(MESSAGING, kind);

/**
 * The chats of one messaging source that wait for the person.
 * @param {object} args
 * @param {{ kind: string, server: string }} args.source
 * @param {(server: string, tool: string, args: object) => Promise<object>} args.call
 * @param {(server: string) => Promise<object[]>} args.tools
 * @param {number} args.now
 */
const waitingChats = ({ source, call, tools, now }) =>
  MESSAGING[source.kind]({ call, tools, server: source.server, since: now - WINDOW_MS });

module.exports = { isMessaging, waitingChats };
