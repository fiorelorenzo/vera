/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The chats of a person's own messaging accounts that wait for them, read with tools that send nothing back: no read receipt,
 * no typing, no presence. What waits is decided here, before any model: a direct chat whose last message is the other
 * person's, or a group or a channel where the person is mentioned, replied to or asked by name since they last wrote there.
 * A direct chat waits only once it has been left half an hour, so one in full swing starts nothing. Muted and archived chats,
 * bots, channel broadcasts, Telegram's service account, login codes and the person's own messages start nothing.
 *
 * Each item is one chat, `{ hash, id, subject }`: `id` is what the reading tools take, `hash` is of the first message that
 * waits, so more of the same start nothing new, and `subject` (who and the start of what they said) is for sorting it between
 * voices and is never kept. A look also says which chats it found with nothing waiting; one it did not read, over the count or
 * the time, or could not read, is in neither, so what waits of it stays.
 */
const { createHash } = require('node:crypto');
const { logger } = require('@librechat/data-schemas');
const { SourceError, textOf } = require('./session');

/** How far back a chat is looked at: what the mail search looks back. */
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** The most chats listed, and of those the most read, at one look. */
const LISTED_CHATS = 40;
const READ_CHATS = 20;
/** The last messages read to tell whether a chat waits. */
const HISTORY = 20;
const SUBJECT_CHARS = 120;
/** How long a direct chat is left before it waits. */
const QUIET_MS = 30 * 60 * 1000;
/** The most time one look at one account takes. */
const ACCOUNT_MS = 60 * 1000;
/** Telegram's own account, which writes login codes. */
const TELEGRAM_SERVICE = 777000;
/** A message that carries a code to sign in with: nothing of it is shown to a model. */
const CODE =
  /(?:\b(?:code|codice|otp|pin|passcode|verification|verifica|sign[- ]?in|log[- ]?in)\b[^\n]{0,60}?(?<!\d)(?:\d{3}[- ]\d{3}|\d{4,8})(?!\d))|(?:(?<!\d)(?:\d{3}[- ]\d{3}|\d{4,8})(?!\d)[^\n]{0,60}?\b(?:code|codice|otp|passcode)\b)/i;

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

/**
 * Reads the chats one by one while the account's time lasts. `examine` answers the chat's item, `'answered'` where nothing
 * waits, or null where something may yet: one that cannot be read is left as it was.
 */
async function examined(open, idOf, examine, signal) {
  const items = [];
  const answered = [];
  let failed = 0;
  for (const chat of open) {
    if (signal.aborted) {
      break;
    }
    try {
      const found = await examine(chat);
      if (found === 'answered') {
        answered.push(idOf(chat));
      } else if (found) {
        items.push(found);
      }
    } catch {
      failed += 1;
    }
  }
  if (failed > 0) {
    logger.info(`[initiative] ${failed} chats could not be read and are left for the next check`);
  }
  return { items, answered };
}

/**
 * What a chat's id is hashed with: the first message that waits, or, where the person's last one is further back than what was
 * read, one word for the whole of it, since the first of a full page moves with every new message.
 */
const anchorOf = (first, mine, read) => (mine >= 0 || read < HISTORY ? first.id : 'unanswered');

/** WhatsApp, through OpenWA: `SessionGetChats` lists, `MessageHistory` reads; neither marks anything seen. */
async function whatsapp({ call, since, now, signal }) {
  const session = jsonIn(await call('SessionFindAll', {})).find((one) => one.status === 'ready');
  if (!session) {
    throw new SourceError('needs_sign_in');
  }
  const chats = jsonIn(
    await call('SessionGetChats', { sessionId: session.id, limit: LISTED_CHATS }),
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
  const examine = async (chat) => {
    const messages = jsonIn(
      await call('MessageHistory', { sessionId: session.id, chatId: chat.id, limit: HISTORY }),
    )
      .filter((message) => !message.isStatusBroadcast)
      .sort((a, b) => a.timestamp - b.timestamp);
    const mine = messages.findLastIndex((message) => message.fromMe);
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
    const group = chat.kind === 'group';
    const theirs = messages
      .slice(mine + 1)
      .filter((message) => !CODE.test(message.body ?? '') && (!group || asks(message)));
    const last = theirs.at(-1);
    if (!last || last.timestamp * 1000 < since) {
      return 'answered';
    }
    if (!group && now - last.timestamp * 1000 < QUIET_MS) {
      return null;
    }
    const anchor = anchorOf(theirs[0], mine, messages.length);
    return itemOf(chat.id, anchor, chat.name, last.body || last.type);
  };
  return examined(open, (chat) => chat.id, examine, signal);
}

/** Telegram, through telegram-mcp: `list_chats` and `get_history` only read; `mark_as_read` is not registered at all. */
async function telegram({ call, since, now, signal }) {
  const me = jsonIn(await call('get_me', {}));
  const answer = await call('list_chats', {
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
        chat.chat_id !== TELEGRAM_SERVICE &&
        /** Only a bot's username ends so. */
        !/bot$/i.test(chat.username ?? ''),
    )
    .slice(0, READ_CHATS);
  const examine = async (chat) => {
    const messages = jsonIn(
      await call('get_history', { chat_id: chat.chat_id, limit: HISTORY }),
    ).results.sort((a, b) => a.id - b.id);
    const mine = messages.findLastIndex((message) => message.out);
    const after = messages.slice(mine + 1).filter((message) => !CODE.test(message.text ?? ''));
    const sent = new Set(messages.filter((message) => message.out).map((message) => message.id));
    const asks = (message) =>
      sent.has(message.reply_to) ||
      says(message.text, me.username) ||
      says(message.text, firstName(me.name));
    const direct = chat.type === 'User';
    let theirs = direct ? after : after.filter(asks);
    let anchor = theirs[0] && anchorOf(theirs[0], mine, messages.length);
    /**
     * Telegram counts a mention and a reply to them, which the words may not show. Nothing here marks it read, so the chat is
     * new again only once the person has written there, or is named once more.
     */
    if (theirs.length === 0 && chat.unread_mentions > 0 && after.length > 0) {
      theirs = after;
      anchor = mine >= 0 ? `after:${messages[mine].id}` : `mentions:${chat.unread_mentions}`;
    }
    const last = theirs.at(-1);
    if (!last || Date.parse(last.date) < since) {
      return 'answered';
    }
    if (direct && now - Date.parse(last.date) < QUIET_MS) {
      return null;
    }
    return itemOf(String(chat.chat_id), anchor, chat.name ?? chat.title, last.text ?? last.media);
  };
  return examined(open, (chat) => String(chat.chat_id), examine, signal);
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
async function slack({ call, tools, since, now, signal }) {
  const described = (await tools()).find(
    (tool) => tool.name === 'slack_search_public_and_private',
  )?.description;
  const me = /user_id is (\w+)/.exec(described ?? '')?.[1];
  if (!me) {
    throw new SourceError('call_failed', 'slack named no user');
  }
  /** `after:` leaves its own day out. */
  const after = new Date(since - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const search = async (query, channelTypes, direct) =>
    slackResults(
      await call('slack_search_public_and_private', {
        query,
        channel_types: channelTypes,
        sort: 'timestamp',
        include_context: false,
        limit: 20,
      }),
    )
      .filter(
        (result) =>
          result.from?.[2] !== me &&
          Number(result.ts) * 1000 >= since &&
          !CODE.test(result.said ?? ''),
      )
      .map((result) => ({ ...result, direct }));
  const found = [
    ...(await search(`to:me after:${after}`, 'im', true)),
    ...(await search(`<@${me}> after:${after}`, 'public_channel,private_channel,mpim', false)),
  ];
  const channels = new Map();
  for (const result of found) {
    channels.set(result.channel, [...(channels.get(result.channel) ?? []), result]);
  }
  const wroteIn = async (channel, thread) =>
    slackWroteAt(
      thread
        ? await call('slack_read_thread', { channel_id: channel, message_ts: thread })
        : await call('slack_read_channel', { channel_id: channel, limit: HISTORY }),
      me,
    );
  const examine = async ([channel, results]) => {
    results.sort((a, b) => Number(a.ts) - Number(b.ts));
    const waiting = [];
    let channelAt;
    for (const result of results) {
      channelAt ??= await wroteIn(channel);
      let wrote = channelAt;
      /** A mention is answered in its thread as often as below it; a message with no thread may have none to read. */
      if (result.thread) {
        wrote = Math.max(wrote, await wroteIn(channel, result.thread));
      } else if (!result.direct) {
        wrote = Math.max(wrote, await wroteIn(channel, result.ts).catch(() => 0));
      }
      if (wrote < Number(result.ts)) {
        waiting.push(result);
      }
    }
    const last = waiting.at(-1);
    if (!last) {
      return 'answered';
    }
    if (last.direct && now - Number(last.ts) * 1000 < QUIET_MS) {
      return null;
    }
    return itemOf(channel, waiting[0].ts, last.from?.[1] ?? '', last.said);
  };
  return examined([...channels].slice(0, READ_CHATS), ([channel]) => channel, examine, signal);
}

const MESSAGING = { whatsapp, telegram, slack };

/** Whether a source kind is a messaging account: a chat of it is an item, looked at only once opened. */
const isMessaging = (kind) => Object.hasOwn(MESSAGING, kind);

/**
 * The chats of one messaging source that wait for the person, and those found with nothing waiting.
 * @param {object} args
 * @param {{ kind: string, server: string }} args.source
 * @param {(server: string, tool: string, args: object, signal?: AbortSignal) => Promise<object>} args.call
 * @param {(server: string) => Promise<object[]>} args.tools
 * @param {number} args.now
 * @param {AbortSignal} [args.signal] the account's time
 * @returns {Promise<{ items: object[], answered: string[] }>}
 */
function waitingChats({ source, call, tools, now, signal = AbortSignal.timeout(ACCOUNT_MS) }) {
  return MESSAGING[source.kind]({
    call: (tool, args) => call(source.server, tool, args, signal),
    tools: () => tools(source.server),
    since: now - WINDOW_MS,
    now,
    signal,
  });
}

module.exports = { isMessaging, waitingChats };
