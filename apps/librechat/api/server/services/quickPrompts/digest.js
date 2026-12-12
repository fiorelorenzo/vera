/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Quick prompts").
 *
 * What the job tells the model about ONE person (LOR-762), built before any model call and bounded in every part:
 *
 *   topic     the titles of the person's conversations with their root voice in the last 30 days, grouped, newest first, with how
 *             many conversations carried the title and the date of the last one; at most 15. The newest 8 of the last 14 days also
 *             carry where they stand (LOR-973, the owner's choice of 2026-11-30): the person's first request (`asked`, 240
 *             characters) and the end of the assistant's last reply (`ended`, its last 400 characters). No other message is read.
 *   run       an open dispatch run (title and whether it waits on the person); at most 5
 *   schedule  a schedule of the person's that failed, stopped or is due within a day; at most 5
 *   memory    items of the person's own bank, newest first, never a `client:<x>` item and never a redacted one; at most 20
 *
 * Every query carries the person's id: conversations by `user`, schedules and runs by `user`, the bank by the URL the person's
 * own id names. A client voice's conversations and schedules are left out (only the person's root voice is read), so a prompt can
 * never name a client's work on a screen another voice also draws. What the model is shown carries no id of the database and no
 * email (`promptFor` strips every `ref` and `at`), and the digest is never logged: the job logs the person's id, the model, the
 * token counts and the outcome.
 *
 * `hash` covers the items (a topic's last activity included), the maximum and the model: unchanged, the job stops before the model;
 * new activity in a conversation or a changed setting recomputes.
 */
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { MARK } = require('./compute');

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_MS = 30 * DAY_MS;
const FAILURE_WINDOW_MS = 7 * DAY_MS;
const DUE_WINDOW_MS = DAY_MS;
const MAX_CONVERSATION_ROWS = 200;
const MAX_TOPICS = 15;
const MAX_RUNS = 5;
const MAX_SCHEDULES = 5;
const MAX_SCHEDULE_ROWS = 50;
const MAX_MEMORY = 20;
/** The conversations whose first request and last reply the model is shown, so it can write what comes next. */
const MAX_THREADS = 8;
const THREAD_WINDOW_MS = 14 * DAY_MS;
const ASKED_CHARS = 240;
const ENDED_CHARS = 400;
const TITLE_CHARS = 100;
const DEFAULT_TITLES = new Set(['', 'new chat', 'nuova chat', 'untitled']);
/** The states of a dispatch run that is still going (`LIVE_STATES` in `routes/tenantRuns.js`). */
const LIVE_RUN_STATES = new Set(['starting', 'running']);

const clean = (value, max) => {
  const flat = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** The last `max` characters of a text, flattened: where a reply ended is at its end. */
const tail = (value, max) => {
  const flat = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `…${flat.slice(flat.length - (max - 1)).trimStart()}` : flat;
};

/** The words of a message: its `text`, or the text parts of its `content` (an agent's reply), never its thinking or tool calls. */
function textOfMessage(row) {
  if (typeof row?.text === 'string' && row.text.trim() !== '') {
    return row.text;
  }
  if (!Array.isArray(row?.content)) {
    return '';
  }
  return row.content
    .filter((part) => part?.type === 'text')
    .map((part) => (typeof part.text === 'string' ? part.text : (part.text?.value ?? '')))
    .join(' ');
}

/**
 * Adds `asked` and `ended` to the newest topics of the last 14 days, from the conversation each one keeps (`ref`), two indexed
 * reads per conversation, each carrying the person's id. A conversation whose messages cannot be read keeps its title alone.
 */
async function withWhereTheyStand(db, userId, topics, now) {
  const recent = topics
    .filter((topic) => topic.ref != null && topic.at >= now - THREAD_WINDOW_MS)
    .slice(0, MAX_THREADS);
  await Promise.all(
    recent.map(async (topic) => {
      try {
        const filter = { user: userId, conversationId: topic.ref };
        const projection = { projection: { text: 1, content: 1 } };
        const [first, last] = await Promise.all([
          db.messages.findOne(
            { ...filter, isCreatedByUser: true },
            { ...projection, sort: { createdAt: 1 } },
          ),
          db.messages.findOne(
            { ...filter, isCreatedByUser: false, error: { $ne: true } },
            { ...projection, sort: { createdAt: -1 } },
          ),
        ]);
        const asked = clean(textOfMessage(first), ASKED_CHARS);
        const ended = tail(textOfMessage(last), ENDED_CHARS);
        // A text carrying a redaction mark is left out whole, as a memory item that carries one is.
        if (asked !== '' && !MARK.test(asked)) {
          topic.asked = asked;
        }
        if (ended !== '' && !MARK.test(ended)) {
          topic.ended = ended;
        }
      } catch {
        // The title alone still says what the conversation was about.
      }
    }),
  );
  return topics;
}

/** The collections the digest reads, as native collections of the connection. */
function digestCollections(connection = mongoose.connection) {
  return {
    conversations: connection.collection('conversations'),
    schedules: connection.collection('schedules'),
    scheduleruns: connection.collection('scheduleruns'),
    messages: connection.collection('messages'),
  };
}

/**
 * The person's conversations with their root voice, newest first, bounded; the titles grouped into topics. A topic keeps the newest
 * conversation of its title (`ref`, where a follow-up continues) and when it last moved (`at`, so new activity in it changes the
 * hash and a follow-up about where it stood is written again); the model sees neither.
 */
async function topicsOf(db, userId, rootAgentId, now) {
  if (!rootAgentId) {
    return [];
  }
  const rows = await db.conversations
    .find(
      {
        user: String(userId),
        agent_id: rootAgentId,
        isTemporary: { $ne: true },
        subagentThread: { $exists: false },
        updatedAt: { $gte: new Date(now - HISTORY_MS) },
      },
      { projection: { conversationId: 1, title: 1, updatedAt: 1 } },
    )
    .sort({ updatedAt: -1 })
    .limit(MAX_CONVERSATION_ROWS)
    .toArray();
  const groups = new Map();
  for (const row of rows) {
    const title = clean(row.title, TITLE_CHARS);
    if (DEFAULT_TITLES.has(title.toLowerCase())) {
      continue;
    }
    const key = title.toLowerCase();
    const parsed =
      row.updatedAt instanceof Date ? row.updatedAt.getTime() : Date.parse(row.updatedAt);
    const at = Number.isFinite(parsed) ? parsed : 0;
    const group = groups.get(key) ?? { title, count: 0, ref: null, at: -1 };
    group.count += 1;
    if (at > group.at) {
      group.ref = row.conversationId == null ? null : String(row.conversationId);
      group.at = at;
    }
    groups.set(key, group);
  }
  // Newest first: a next step belongs to work that is moving, not to the title asked most often.
  const topics = [...groups.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_TOPICS)
    .map((group, index) => ({
      id: `t${index + 1}`,
      kind: 'topic',
      ...(group.ref != null ? { ref: group.ref } : {}),
      at: group.at,
      title: group.title,
      count: group.count,
      last: new Date(group.at).toISOString().slice(0, 10),
    }));
  return withWhereTheyStand(db, String(userId), topics, now);
}

/** A schedule of the person's that failed lately, was stopped, or is due within a day. */
async function schedulesOf(db, userId, rootAgentId, now) {
  if (!rootAgentId || !mongoose.isValidObjectId(userId)) {
    return [];
  }
  const owner = new mongoose.Types.ObjectId(String(userId));
  const schedules = await db.schedules
    .find(
      {
        user: owner,
        agent_id: rootAgentId,
        erased: { $ne: true },
        deleting: { $ne: true },
      },
      { projection: { id: 1, name: 1, enabled: 1, disabledReason: 1, nextRunAt: 1 } },
    )
    .limit(MAX_SCHEDULE_ROWS)
    .toArray();
  if (schedules.length === 0) {
    return [];
  }
  const failed = new Set(
    await db.scheduleruns.distinct('scheduleId', {
      user: owner,
      scheduleId: { $in: schedules.map((schedule) => schedule.id) },
      status: 'error',
      scheduledFor: { $gte: new Date(now - FAILURE_WINDOW_MS) },
    }),
  );
  const rank = { failed: 0, stopped: 1, due: 2 };
  return schedules
    .map((schedule) => {
      let state = null;
      if (failed.has(schedule.id)) {
        state = 'failed';
      } else if (schedule.enabled === false && schedule.disabledReason) {
        state = 'stopped';
      } else if (
        schedule.enabled !== false &&
        schedule.nextRunAt != null &&
        new Date(schedule.nextRunAt).getTime() <= now + DUE_WINDOW_MS
      ) {
        state = 'due';
      }
      return state == null ? null : { schedule, state };
    })
    .filter(Boolean)
    .sort((a, b) => rank[a.state] - rank[b.state])
    .slice(0, MAX_SCHEDULES)
    .map(({ schedule, state }, index) => ({
      id: `s${index + 1}`,
      kind: 'schedule',
      ref: String(schedule.id),
      name: clean(schedule.name, TITLE_CHARS),
      state,
    }));
}

/** The runs of the person that are going or wait on them; the person's own list, as dispatch scopes it. */
async function runsOf(listRuns, user) {
  const runs = await listRuns(user);
  if (!Array.isArray(runs)) {
    return [];
  }
  return runs
    .filter(
      (run) =>
        typeof run?.identifier === 'string' &&
        (run.waitingOn != null || LIVE_RUN_STATES.has(String(run.state))),
    )
    .sort((a, b) => Number(b.waitingOn != null) - Number(a.waitingOn != null))
    .slice(0, MAX_RUNS)
    .map((run, index) => ({
      id: `r${index + 1}`,
      kind: 'run',
      ref: run.identifier,
      title: clean(run.title ?? run.identifier, TITLE_CHARS),
      state: run.waitingOn != null ? 'waiting for the person' : 'running',
    }));
}

/**
 * The digest of one person.
 * @param {object} args
 * @param {{ _id?: unknown, id?: string, email?: string }} args.user the person (the memory bank and dispatch scope by it)
 * @param {string | null} args.rootAgentId the agent of the person's root voice
 * @param {number} args.now
 * @param {number} args.max the setting's maximum, part of the hash
 * @param {string | null} args.model the model's reference, part of the hash
 * @param {ReturnType<typeof digestCollections>} args.db
 * @param {{ listRuns: Function, listMemory: Function }} args.sources
 * @param {(message: string) => void} [args.warn] a source that failed is skipped, never the whole digest
 * @returns {Promise<{ items: object[], hash: string }>}
 */
async function buildDigest({ user, rootAgentId, now, max, model, db, sources, warn = () => {} }) {
  const userId = String(user?.id ?? user?._id ?? '');
  if (userId === '') {
    throw new Error('quick prompts digest: a person is required');
  }
  const guarded = async (name, read) => {
    try {
      return await read();
    } catch (error) {
      warn(`${name}: ${error?.message ?? error}`);
      return [];
    }
  };
  const [topics, schedules, runs, memory] = await Promise.all([
    guarded('conversations', () => topicsOf(db, userId, rootAgentId, now)),
    guarded('schedules', () => schedulesOf(db, userId, rootAgentId, now)),
    guarded('runs', () => runsOf(sources.listRuns, user)),
    guarded('memory', () => sources.listMemory(user, { limit: MAX_MEMORY })),
  ]);
  const items = [
    ...runs,
    ...schedules,
    ...topics,
    ...memory.slice(0, MAX_MEMORY).map((entry, index) => ({
      id: `m${index + 1}`,
      kind: 'memory',
      text: clean(entry.text, 200),
    })),
  ];
  const hash = createHash('sha256').update(JSON.stringify({ max, model, items })).digest('hex');
  return { items, hash };
}

module.exports = {
  MAX_TOPICS,
  MAX_RUNS,
  MAX_SCHEDULES,
  MAX_MEMORY,
  MAX_THREADS,
  ASKED_CHARS,
  ENDED_CHARS,
  MAX_CONVERSATION_ROWS,
  HISTORY_MS,
  digestCollections,
  buildDigest,
};
