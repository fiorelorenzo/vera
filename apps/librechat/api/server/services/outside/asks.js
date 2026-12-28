/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Asking a voice".
 *
 * An app asks a voice its person opened. The question runs as a normal turn of that voice, in a chat of the person's, started the
 * way a schedule starts one, and it is narrowed like a program key's: handoffs reach opened voices only and nothing wakes it
 * again. An app cannot answer an approval, so in that turn only what the installation knows as reading is free: every other tool
 * asks the person in Vera. The hold covers every turn on the question itself (the asked one, its resumes, and a regenerate,
 * continue, edit or retry of it or of its answer), not what the person then writes below the answer.
 *
 * `TenantOutsideAsk` keeps which chat and which answer a question became, never the question or the answer. It is also the mark
 * that keeps the chat out of what Vera learns in the background (`askedChats.js`), so it lasts as long as the person.
 */
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { tenantSchema } = require('~/server/services/tenantScope');
const { logger } = require('@librechat/data-schemas');
const { createAgentTriggerEnvelope, GenerationJobManager } = require('@librechat/api');
const { Constants, ContentTypes } = require('librechat-data-provider');
const { Problem } = require('./problem');
const { hold } = require('./askedPolicy');
const { claimInTurn } = require('./turn');
const { outsideConfig } = require('./config');
const db = require('~/models');

const HOUR_MS = 60 * 60 * 1000;
/** How long a claimed question counts as unanswered before its turn has a job to be seen by. */
const STARTING_MS = 60 * 1000;
/** Questions a person's apps may ask in an hour (one access takes half at most), and how many may be unanswered at once. */
const LIMITS = Object.freeze({ hour: 20, share: 0.5, running: 2 });
/** How long one call waits for the answer before it says the voice is still working. Below the time of a call. */
const WAIT_MS = 30 * 1000;
const POLL_MS = 1000;
const QUESTION_MAX = 8000;
const ANSWER_MAX = 100_000;
/** The line above the question in the person's chat, in the installation's language. */
const FROM = {
  en: (name) => `From the app ${name}:`,
  it: (name) => `Dall'app ${name}:`,
};
/** Tools of the head's own that read, or only ask or show the person something. Every other one asks in an asked turn. */
const READING = Object.freeze([
  'tool_search',
  'subagent',
  'check_background_task',
  'lc_transfer_to_*',
  'read_file',
  'file_search',
  'web_search',
  'skill',
  'ask_user_question',
  'present',
]);
const MEMORY_READS = ['recall', 'reflect'];

function askModel() {
  if (mongoose.models.TenantOutsideAsk) {
    return mongoose.models.TenantOutsideAsk;
  }
  const schema = tenantSchema(
    {
      askId: { type: String, required: true, unique: true },
      userId: { type: String, required: true },
      grantId: { type: String, required: true },
      voice: { type: String, required: true },
      conversationId: { type: String, required: true },
      responseMessageId: { type: String, default: null },
      /** The generation job's `createdAt`: what tells the asked turn from a later one of the same chat. */
      generation: { type: Number, default: null },
      /** The person edited the answer: it is theirs, and the app is not given it. */
      changed: { type: Boolean, default: false },
      /** The chat was forked or duplicated from an asked one: it keeps the mark and the hold, and no app reads it. */
      copy: { type: Boolean, default: false },
      createdAt: { type: Date, default: Date.now },
    },
    { versionKey: false },
  );
  schema.index({ userId: 1, createdAt: -1 });
  schema.index({ conversationId: 1 });
  return mongoose.model('TenantOutsideAsk', schema);
}

const jobOf = async (record) => {
  const job = await GenerationJobManager.getJob(record.conversationId);
  if (!job) {
    return null;
  }
  return record.generation == null || job.createdAt === record.generation ? job : null;
};

const textOf = (message) => {
  const parts = Array.isArray(message.content) ? message.content : [];
  const text = parts
    .filter((part) => part?.type === 'text')
    .map((part) => (typeof part.text === 'string' ? part.text : (part.text?.value ?? '')))
    .join('')
    .trim();
  return text || (message.text ?? '');
};

/** Where the asked turn stands: `working`, `needs_person`, `answered` (with its text) or `failed`. */
async function stateOf(record) {
  const job = await jobOf(record);
  if (job?.status === 'requires_action') {
    return { status: 'needs_person' };
  }
  if (job?.status === 'running') {
    return { status: 'working' };
  }
  if (record.changed) {
    return { status: 'taken' };
  }
  if (job?.status !== 'error' && job?.status !== 'aborted' && record.responseMessageId) {
    const [message] = await db.getMessages({
      conversationId: record.conversationId,
      user: record.userId,
      messageId: record.responseMessageId,
    });
    /* A turn the person steered answers them too, not the app. */
    if (message?.content?.some((part) => part?.type === ContentTypes.STEER)) {
      return { status: 'taken' };
    }
    if (message && !message.unfinished && !message.error) {
      return { status: 'answered', answer: textOf(message).slice(0, ANSWER_MAX) };
    }
    if (!message && job) {
      return { status: 'working' };
    }
  }
  return { status: 'failed' };
}

/** What an app is told of a question, waiting up to `WAIT_MS` for the voice to be done with it. */
async function outcome(record, deadline) {
  let state = await stateOf(record);
  while (state.status === 'working' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    state = await stateOf(record);
  }
  const said = { ask: record.askId, ...state };
  const chat = `${process.env.DOMAIN_CLIENT ?? ''}/c/${record.conversationId}`;
  if (state.status === 'working') {
    return { ...said, next: 'Call read_voice_answer with this ask in a little while.' };
  }
  if (state.status === 'needs_person') {
    return {
      ...said,
      next: `The agent waits for the person's yes in Vera, at ${chat}. You cannot give it: tell them, then call read_voice_answer.`,
    };
  }
  if (state.status === 'taken') {
    return {
      ...said,
      status: 'failed',
      next: `The person took this turn over in Vera, so its answer is theirs: ${chat}.`,
    };
  }
  if (state.status === 'failed') {
    return {
      ...said,
      next: `The agent stopped before answering. The person can see why at ${chat}.`,
    };
  }
  return said;
}

/**
 * Claims a place for `claim`, or refuses past the hour's questions or with too many unanswered. The record is made and the ones
 * there before it are read in one turn (`turn.js`), so two questions at once cannot both take the last place.
 */
async function admit(claim) {
  const { userId, grantId } = claim;
  const { _id, earlier } = await claimInTurn(`outside-asks:${userId}`, async () => {
    const { _id } = await askModel().create(claim);
    const earlier = await askModel()
      .find({
        userId,
        _id: { $ne: _id },
        copy: { $ne: true },
        createdAt: { $gte: new Date(Date.now() - HOUR_MS) },
      })
      .lean();
    return { _id, earlier };
  });
  const own = earlier.filter((each) => each.grantId === grantId).length;
  let words = null;
  if (earlier.length >= LIMITS.hour || own >= LIMITS.hour * LIMITS.share) {
    words = 'Too many questions to agents. Try again in an hour.';
  } else {
    const open = await Promise.all(
      earlier.map(async (record) => {
        const status = (await jobOf(record))?.status;
        const starting =
          record.generation == null && Date.now() - record.createdAt.getTime() < STARTING_MS;
        return status === 'running' || status === 'requires_action' || (!status && starting);
      }),
    );
    if (open.filter(Boolean).length >= LIMITS.running) {
      words =
        'Two questions are still open. Read their answers, or wait for the person, before asking another.';
    }
  }
  if (words) {
    await askModel().deleteOne({ _id, userId });
    throw Object.assign(new Problem(words), { limited: true });
  }
}

async function ask(person, { voice, question }, context) {
  const deadline = Date.now() + WAIT_MS;
  const { getAppConfig } = require('~/server/services/Config');
  const config = await getAppConfig({
    role: person.role,
    tenantId: person.tenantId,
    userId: person.id,
  });
  const agentId = config?.modelSpecs?.list?.find((spec) => spec.name === voice)?.preset?.agent_id;
  if (!agentId) {
    throw new Problem('That agent cannot be asked now.');
  }
  const askId = randomUUID();
  const conversationId = randomUUID();
  const record = { askId, userId: person.id, grantId: context.grantId, voice, conversationId };
  await admit(record);
  try {
    await context.writing('write', conversationId);
  } catch (error) {
    await askModel().deleteOne({ askId, userId: person.id });
    throw error;
  }
  const from = FROM[(process.env.TENANT_DEFAULT_LOCALE ?? '').slice(0, 2)] ?? FROM.en;
  const now = Date.now();
  /* Required here, not at load: the trigger service builds itself when first required. */
  const { dispatchAgentTrigger } = require('~/server/services/Agents/triggers');
  let started;
  try {
    started = await dispatchAgentTrigger(
      createAgentTriggerEnvelope({
        mode: 'fire',
        requestId: askId,
        deliveryId: askId,
        receivedAt: now,
        principal: { id: person.id, role: person.role, tenantId: person.tenantId },
        event: {
          id: askId,
          type: 'outside.question',
          occurredAt: now,
          source: { id: context.grantId, type: 'outside_app' },
        },
        target: { agentId },
        run: { conversationId },
        input: `${from(context.app)}\n\n${question}`,
      }),
    );
  } catch (error) {
    if (error?.certainty !== 'definite') {
      throw error;
    }
    logger.warn(`[outside] an agent could not be asked: ${error.code}`);
    await askModel().deleteOne({ askId, userId: person.id });
    throw new Problem('The agent could not be asked now. Try again later.');
  }
  const made = {
    responseMessageId: started.responseMessageId ?? null,
    generation: started.generationCreatedAt ?? null,
  };
  await askModel().updateOne({ askId, userId: person.id }, made);
  return outcome({ ...record, ...made }, deadline);
}

async function readAnswer(person, { ask: askId }, context) {
  const record = await askModel()
    .findOne({ askId, userId: person.id, grantId: context.grantId, copy: { $ne: true } })
    .lean();
  if (!record || !context.voices.has(record.voice)) {
    throw new Problem('There is no such question of this app.');
  }
  return outcome(record, Date.now() + WAIT_MS);
}

/** The two tools an app gets when its person opened a voice to it; none otherwise. `reach` is `reachOf`'s. */
function askTools(reach) {
  const voices = reach
    .filter((each) => each.kind === 'voice')
    .map((each) => ({ id: each.id.slice('voice:'.length), name: each.name }));
  if (voices.length === 0) {
    return [];
  }
  const ids = voices.map((voice) => voice.id);
  const escaped = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const open = new Set(ids);
  return [
    {
      function: 'voice',
      name: 'ask_voice',
      level: 'write',
      description: `Ask one of the person's agents a question or give it a task: it knows the person and their work and answers as in their chat. It starts a chat of theirs; before it changes or sends anything it asks them in Vera. Agents: ${voices.map((voice) => `${voice.id} (${voice.name})`).join(', ')}.`,
      inputSchema: {
        type: 'object',
        properties: {
          voice: {
            type: 'string',
            enum: ids,
            pattern: `^(${escaped.join('|')})$`,
            minLength: 1,
            maxLength: 100,
          },
          question: {
            type: 'string',
            description: 'The question or the task, with everything the agent needs',
            minLength: 1,
            maxLength: QUESTION_MAX,
          },
        },
        required: ['voice', 'question'],
        additionalProperties: false,
      },
      run: ask,
    },
    {
      function: 'voice',
      name: 'read_voice_answer',
      description:
        'The answer to a question asked with ask_voice, when the agent was not done yet. Waits a little.',
      inputSchema: {
        type: 'object',
        properties: {
          ask: {
            type: 'string',
            description: 'What ask_voice answered as ask',
            minLength: 1,
            maxLength: 100,
          },
        },
        required: ['ask'],
        additionalProperties: false,
      },
      run: (person, args, context) => readAnswer(person, args, { ...context, voices: open }),
    },
  ];
}

/**
 * The record of an asked chat when `req` starts or resumes a turn on its question, or null. A request that is in an asked
 * chat at all is marked `_askedChat`, which keeps it out of the memory agent.
 */
async function askOf(req) {
  const { newConversationId, conversationId, parentMessageId } = req.body ?? {};
  const userId = req.user?.id;
  const fired = req._isAgentTrigger === true && typeof newConversationId === 'string';
  const chat = fired ? newConversationId : conversationId;
  /* Not asked of the feature: turning outside access off never loosens a turn that waits for its person. */
  /* A stop or a steer starts no turn. */
  if (
    req.method !== 'POST' ||
    /^\/(abort|steer)/.test(req.path) ||
    !userId ||
    typeof chat !== 'string'
  ) {
    return null;
  }
  const record = await askModel().findOne({ userId, conversationId: chat }).lean();
  if (!record) {
    return null;
  }
  req._askedChat = true;
  /* The turn's own message is the chat's first, or an edit of it: the question. A rerun of its answer names it the same way. */
  let parent = fired ? Constants.NO_PARENT : parentMessageId;
  if (!fired && req.path === '/resume') {
    parent = (await GenerationJobManager.getJob(chat))?.metadata?.userMessage?.parentMessageId;
  }
  const held = (parent ?? Constants.NO_PARENT) === Constants.NO_PARENT;
  if (!held) {
    hold(chat, null);
  }
  return held ? record : null;
}

/** A forked or duplicated chat keeps the mark of the one it was made from. */
async function followCopy(userId, fromId, toId) {
  const record = await askModel().findOne({ userId, conversationId: fromId }).lean();
  if (record && typeof toId === 'string') {
    const { grantId, voice } = record;
    await askModel().create({
      askId: randomUUID(),
      userId,
      grantId,
      voice,
      conversationId: toId,
      copy: true,
    });
  }
}

/** Express middleware of the message routes: an answer the person changes is no longer what the voice answered an app. */
async function noteEdits(req, _res, next) {
  /* A rating changes no word of the answer. */
  if (req.method === 'GET' || req.path.endsWith('/feedback') || !req.user?.id || !outsideConfig()) {
    return next();
  }
  try {
    await askModel().updateMany(
      { userId: req.user.id, responseMessageId: { $in: req.path.split('/').filter(Boolean) } },
      { changed: true },
    );
    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * What runs free in a turn of `voice`: the head's own reading tools, the voice's memory recall and, of its connectors' tools,
 * those Vera's own rounds may call. A list that cannot be told adds nothing, so its tools ask.
 */
async function readsOf(user, voice) {
  const {
    fetchInitiativeReads,
    fetchInitiativeSources,
  } = require('~/server/services/tenantChoices');
  const { getMCPServerTools } = require('~/server/services/Config');
  const found = (await fetchInitiativeSources(user))?.find((each) => each.id === voice);
  if (!found) {
    return [...READING];
  }
  const memory = found.memory.flatMap(({ server }) =>
    MEMORY_READS.map((tool) => `${tool}${Constants.mcp_delimiter}${server}`),
  );
  const listed = {};
  const keys = new Map();
  await Promise.all(
    found.servers.map(async (server) => {
      const tools = await getMCPServerTools(user.id, server);
      listed[server] = Object.keys(tools ?? {}).map((key) => {
        const name = key.slice(0, key.lastIndexOf(Constants.mcp_delimiter));
        keys.set(`${server}\n${name}`, key);
        return { name, readOnly: false };
      });
    }),
  );
  const reads = (await fetchInitiativeReads(user, voice, listed)) ?? {};
  const connectors = Object.entries(reads).flatMap(([server, names]) =>
    names.map((name) => keys.get(`${server}\n${name}`)).filter(Boolean),
  );
  return [...READING, ...memory, ...connectors];
}

/**
 * Express middleware of the head's chat routes, before anything of the turn is built: a request that starts or resumes an asked
 * turn is marked (`programKeys` narrows it, `askedPolicy.js` gives it its tool policy). Fails closed.
 */
async function holdAsked(req, _res, next) {
  try {
    const record = await askOf(req);
    if (record) {
      req._outsideAsk = record.grantId;
      req._outsideReads = await readsOf(req.user, record.voice);
      hold(record.conversationId, req._outsideReads);
      if (req.body?.editedContent) {
        await askModel().updateOne({ askId: record.askId }, { changed: true });
      }
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

const eraseUser = (userId) => askModel().deleteMany({ userId: String(userId) });

module.exports = {
  LIMITS,
  askModel,
  askOf,
  askTools,
  eraseUser,
  followCopy,
  holdAsked,
  noteEdits,
  readsOf,
};
