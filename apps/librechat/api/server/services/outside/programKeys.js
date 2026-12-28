/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Keys for programs".
 *
 * A program key is a key of the agent API (`/api/agents/v1`). With `features.outside` on it comes under the rules of everything
 * outside: it has no choices of its own and reaches the voices its person opened, checked at every call; it is made with an end; and
 * a key made before these rules gets a date it closes on. With the feature off a key works as it always did. A key bound to a
 * channel (`sk-bound-`) is the channel's, and none of this touches it.
 *
 * What is kept of a key is beside upstream's own record, in `TenantProgramKey`: that it was made under the rules, and whether its
 * end was told. Never the key or its hash. A key with no such record was made before the rules.
 */
const mongoose = require('mongoose');
const { tenantSchema } = require('../tenantScope');
const { logger, installationWork } = require('@librechat/data-schemas');
const { outsideConfig } = require('./config');
const { reachOf } = require('./apps');
const { tell } = require('./notices');

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long before its end a key's person is told. */
const NOTICE_DAYS = 7;
/** The longest end offered: a year, leap day included. */
const LONGEST_DAYS = 366;
const BOUND = 'sk-bound-';
/** Set by the trigger queue on the run of an event a key sent (`agents/triggers/host.ts`). */
const SOURCE_KEY_HEADER = 'x-lc-agent-event-source-key';

function keyModel() {
  if (mongoose.models.TenantProgramKey) {
    return mongoose.models.TenantProgramKey;
  }
  const schema = tenantSchema(
    {
      keyId: { type: String, required: true, unique: true },
      userId: { type: String, required: true, index: true },
      toldAt: { type: Date, default: null },
    },
    { versionKey: false },
  );
  return mongoose.model('TenantProgramKey', schema);
}

/** Why a new key may not have the end asked for, or null. Nothing is asked of it while the feature is off. */
function endProblem(expiresAt) {
  const config = outsideConfig();
  if (!config) {
    return null;
  }
  if (!expiresAt) {
    return config.keysWithoutEnd ? null : 'A key needs an end date.';
  }
  const left = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(left) || left <= 0) {
    return 'The end date must be in the future.';
  }
  return left > LONGEST_DAYS * DAY_MS && !config.keysWithoutEnd
    ? 'A key ends within a year.'
    : null;
}

/** Express middleware of the route that makes a key. */
function requireEnd(req, res, next) {
  const problem = endProblem(req.body?.expiresAt);
  return problem ? res.status(400).json({ error: problem }) : next();
}

/** `createAgentApiKey`, noting that the key was made under the rules. */
const creating = (createAgentApiKey) => async (params) => {
  const made = await createAgentApiKey(params);
  if (outsideConfig()) {
    await keyModel().create({ keyId: String(made.id), userId: String(params.userId) });
  }
  return made;
};

/**
 * Why a personal key answers no more under the rules, or null: `rules`, made before them; `endless`, made with no end where the
 * administrator no longer allows one. Nothing while the feature is off.
 */
function closedBy(key, underRules) {
  const config = outsideConfig();
  if (!config) {
    return null;
  }
  if (!underRules) {
    return 'rules';
  }
  return !key.expiresAt && !config.keysWithoutEnd ? 'endless' : null;
}

/** `listAgentApiKeys`, each key made before the rules marked `old`, and one that answers no more with why. */
const listing = (listAgentApiKeys) => async (userId) => {
  const keys = await listAgentApiKeys(userId);
  const records = await keyModel()
    .find({ userId: String(userId) }, 'keyId')
    .lean();
  const underRules = new Set(records.map((record) => record.keyId));
  return keys.map((key) => {
    if (key.keyPrefix.startsWith(BOUND)) {
      return key;
    }
    const closed = closedBy(key, underRules.has(key.id));
    return {
      ...key,
      ...(underRules.has(key.id) ? {} : { old: true }),
      ...(closed ? { closed } : {}),
    };
  });
};

/** The personal keys that have not passed their end. */
const personal = () =>
  mongoose.models.AgentApiKey.find({
    keyPrefix: { $not: /^sk-bound-/ },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  });

/** Whether the personal key `keyId` answers no more. One bound to a channel is not judged here; one that is gone answers nothing. */
async function isClosed(keyId) {
  if (!outsideConfig()) {
    return false;
  }
  /* TENANT-ONLY: asked while the key is being checked, before its person is the request's. */
  const key = await installationWork('sign-in', () =>
    mongoose.models.AgentApiKey.findById(keyId, 'keyPrefix expiresAt').lean(),
  );
  if (!key) {
    return true;
  }
  if (key.keyPrefix.startsWith(BOUND)) {
    return false;
  }
  const underRules = await installationWork('sign-in', () =>
    keyModel().exists({ keyId: String(keyId) }),
  );
  return closedBy(key, underRules != null) !== null;
}

/** How many personal keys, of how many people, stop when the rules start to apply. */
async function closing() {
  /* TENANT-ONLY: a count of everybody's keys, for an administrator, with no key in it. */
  const keys = await installationWork('metrics', () => personal().select('_id userId').lean());
  const underRules = new Set(
    await installationWork('metrics', () =>
      keyModel().distinct('keyId', { keyId: { $in: keys.map((key) => String(key._id)) } }),
    ),
  );
  const old = keys.filter((key) => !underRules.has(String(key._id)));
  return { keys: old.length, people: new Set(old.map((key) => String(key.userId))).size };
}

/** Whether the request was made with a personal key of the agent API. */
const byKey = (req) =>
  req.apiKeyId != null && !req.headers.authorization?.startsWith(`Bearer ${BOUND}`);

/**
 * The key a request is made with or for: the one presented; that of the response a worker runs in the background; that of the
 * event a delivery carries. The access of an app whose question the turn is (`asks.js`) is held the same way. Null when a
 * person's own session asks.
 */
function keyOf(req) {
  if (req._outsideAsk || req._outsideKey) {
    return req._outsideAsk ?? req._outsideKey;
  }
  if (byKey(req)) {
    return req.apiKeyId;
  }
  const { getBackgroundResponseWorkerRecord } = require('@librechat/api');
  const background = getBackgroundResponseWorkerRecord?.(req);
  if (background) {
    return background.sourceKeyId;
  }
  return req._isAgentTrigger === true ? (req.get?.(SOURCE_KEY_HEADER) ?? null) : null;
}

/** Which key a paused run was made with: an approval resumes it from the person's own session, which carries no key. */
function runModel() {
  if (mongoose.models.TenantProgramRun) {
    return mongoose.models.TenantProgramRun;
  }
  const schema = tenantSchema(
    {
      userId: { type: String, required: true },
      conversationId: { type: String, required: true },
      /** The generation job's `createdAt`: a later turn of the person's in that chat is not the key's. */
      generation: { type: Number, required: true },
      keyId: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
    },
    { versionKey: false },
  );
  schema.index({ conversationId: 1, generation: 1 });
  schema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
  return mongoose.model('TenantProgramRun', schema);
}

/** Keeps, for a run a program key is behind, which key, once its job is made. */
async function noteRun(req, conversationId, generation) {
  const keyId = req._outsideAsk ? null : keyOf(req);
  if (keyId != null && outsideConfig()) {
    await runModel().create({
      userId: req.user.id,
      conversationId,
      generation,
      keyId: String(keyId),
    });
  }
}

/** Express middleware of the chat routes: a resume of a key's run is held to the key again. Fails closed. */
async function holdKey(req, _res, next) {
  const conversationId = req.body?.conversationId;
  if (req.method !== 'POST' || req.path !== '/resume' || typeof conversationId !== 'string') {
    return next();
  }
  try {
    const record = await runModel()
      .findOne({ userId: req.user.id, conversationId })
      .sort({ generation: -1 })
      .lean();
    if (record) {
      const { GenerationJobManager } = require('@librechat/api');
      const job = await GenerationJobManager.getJob(conversationId);
      if (!job || job.createdAt === record.generation) {
        req._outsideKey = record.keyId;
      }
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

/** Whether a key may still read the delivery it made: the voice it went to must still be open to it. */
async function eventGate(req, res, next) {
  try {
    const agents = await agentsOf(req);
    if (agents === null) {
      return next();
    }
    const { getAgentTriggerDelivery } = require('~/server/services/Agents/triggers');
    const delivery = await getAgentTriggerDelivery(req.params.id);
    const agentId = delivery?.envelope?.target?.agentId;
    const asked = { agents: [agentId], earlier: [] };
    if (!agentId || (await within(req.user, agents, req.config ?? {}, asked))) {
      return next();
    }
    return res.status(403).json(REFUSED);
  } catch (error) {
    logger.error(`[outside] a program key's reach could not be checked: ${error?.name}`);
    return res.status(503).json(REFUSED);
  }
}

/** The agents of the voices `user` has open now, within what the administrator allows. None for one who may not let anything in. */
async function openAgents(user, modelSpecs, config) {
  const { mayLetIn } = require('./access');
  if (!(await mayLetIn(user))) {
    return new Set();
  }
  const open = new Set(
    (await reachOf(user, config))
      .filter((each) => each.kind === 'voice')
      .map((each) => each.id.slice('voice:'.length)),
  );
  return new Set(
    (modelSpecs?.list ?? [])
      .filter((spec) => open.has(spec.name) && spec.preset?.agent_id)
      .map((spec) => spec.preset.agent_id),
  );
}

/** Whether a program key is behind the request and the rules hold it: when `agentsOf` answers a set. */
const narrowed = (req) => outsideConfig() != null && keyOf(req) != null;

/**
 * The agents a request may reach: null when nothing narrows it (no program key behind it, or the feature is off), else those of
 * the voices the key's person has open now. `req.config` must be loaded.
 * @returns {Promise<Set<string> | null>}
 */
async function agentsOf(req) {
  return narrowed(req) ? openAgents(req.user, req.config?.modelSpecs, outsideConfig()) : null;
}

/**
 * For one request, the loaders of agents behind handoffs and subagents, nested ones included: a voice the key does not reach is not
 * found. An agent that is no voice (a voice's helpers) is loaded as ever.
 */
function narrowing(req) {
  let shut;
  const shutVoices = async () => {
    const agents = await agentsOf(req);
    if (agents === null) {
      return null;
    }
    const voices = (req.config?.modelSpecs?.list ?? []).map((spec) => spec.preset?.agent_id);
    return new Set(voices.filter((id) => id && !agents.has(id)));
  };
  return (load) =>
    async (...args) => {
      shut ??= shutVoices();
      /* TENANT-ONLY: the agent a key names is read to be judged, here and by the check that asked for it. */
      const [agent, closed] = await Promise.all([
        installationWork('grant-check', () => load(...args)),
        shut,
      ]);
      return agent && closed?.has(agent.id) ? null : agent;
    };
}

let responses = null;
/** The record of a response made in the background, which names the agent that made it. */
function backgroundRecord(user, id) {
  const { createResponseStorage } = require('@librechat/data-schemas');
  responses ??= createResponseStorage(mongoose);
  return responses.read({ userId: user.id, tenantId: user.tenantId || undefined }, id);
}

/** Whether the conversation was only ever those agents': the one it is set to, and every agent an answer in it names. */
async function onlyAgents(db, user, conversation, agents, config) {
  if (!agents.has(conversation.agent_id)) {
    return false;
  }
  const messages = await db.getMessages(
    { user: user.id, conversationId: conversation.conversationId },
    'isCreatedByUser endpoint model content',
  );
  const shut = (config.modelSpecs?.list ?? [])
    .map((spec) => spec.preset?.agent_id)
    .filter((id) => id && !agents.has(id));
  return messages.every((message) => {
    if (message.isCreatedByUser) {
      return true;
    }
    if (message.endpoint === 'agents' && message.model && !agents.has(message.model)) {
      return false;
    }
    /* A handoff or a subagent leaves its agent's id in the answer's parts. */
    const parts = JSON.stringify(message.content ?? []);
    return shut.every((id) => !parts.includes(id));
  });
}

/**
 * Whether what `id` names is of those agents alone: a response made in the background by its own record, and in any case the
 * conversation behind the id, whole. `unknown` is answered when nothing says whose it is.
 */
async function ofAgents(user, id, agents, config, unknown) {
  const record = await backgroundRecord(user, id);
  if (record && !agents.has(record.agentId)) {
    return false;
  }
  const db = require('~/models');
  const message = record ? null : await db.getMessage({ user: user.id, messageId: id });
  const conversation = await db.getConvo(
    user.id,
    record?.conversationId ?? message?.conversationId ?? id,
  );
  if (conversation) {
    return onlyAgents(db, user, conversation, agents, config);
  }
  return record ? true : unknown;
}

const REFUSED = {
  error: {
    message: 'This key reaches only the voices its person opened to the outside.',
    type: 'permission_error',
    code: 'access_denied',
  },
};

/** Every agent a request names, and every conversation or response it goes on from, writes into or reads back. */
function named(req) {
  const body = req.body ?? {};
  const agents = [body.model, body.agent_id, body.target?.agentId, req.params?.model];
  /* A new chat may be named by the id it will have; what is gone on from, or read back, is there already. */
  const fresh = body.mode === undefined || body.mode === 'fire';
  const earlier = [
    [body.conversation_id, true],
    [body.conversationId, fresh],
    [body.target?.conversationId, fresh],
    [body.parentConversationId, false],
    [body.previous_response_id, false],
    [req.params?.id, false],
  ];
  return {
    agents: agents.filter((id) => id !== undefined),
    earlier: earlier.filter(([id]) => id !== undefined && id !== null),
  };
}

/** Whether `agents` alone answers for everything `ids` names. */
async function within(user, agents, config, { agents: asked, earlier }) {
  if (asked.some((id) => !agents.has(id))) {
    return false;
  }
  for (const [id, unknown] of earlier) {
    if (typeof id !== 'string' || !(await ofAgents(user, id, agents, config, unknown))) {
      return false;
    }
  }
  return true;
}

/**
 * Express middleware after the head's own check of the agent: everything a request made with a program key names must be of the
 * voices the key reaches.
 */
async function voiceGate(req, res, next) {
  try {
    const agents = await agentsOf(req);
    if (agents === null || (await within(req.user, agents, req.config ?? {}, named(req)))) {
      return next();
    }
    return res.status(403).json(REFUSED);
  } catch (error) {
    logger.error(`[outside] a program key's reach could not be checked: ${error?.name}`);
    return res.status(503).json(REFUSED);
  }
}

/**
 * Whether work made with the key `keyId` may still run for `user` on `agentId`: the key still answers and the voice is still
 * open. Asked when queued, retried or approved work runs, not only when it was accepted.
 */
async function stillReaches({ keyId, agentId, user, modelSpecs, conversationId, fresh = false }) {
  const config = outsideConfig();
  if (!config) {
    return true;
  }
  const key = await mongoose.models.AgentApiKey.findOne(
    { _id: keyId, userId: user.id },
    'keyPrefix',
  ).lean();
  if (key?.keyPrefix.startsWith(BOUND)) {
    return true;
  }
  if (await isClosed(keyId)) {
    return false;
  }
  const agents = await openAgents(user, modelSpecs, config);
  return within(
    user,
    agents,
    { modelSpecs },
    {
      agents: [agentId],
      earlier: conversationId ? [[conversationId, fresh]] : [],
    },
  );
}

/**
 * The trigger queue's check before it runs a delivery (`authorizeSource`): an event a program key sent, or one continued on a
 * key's binding, runs only while the key still reaches its voice. Anything else is not judged.
 */
async function authorizeDelivery(envelope) {
  const { event, target, principal, mode } = envelope;
  const keyId = event.source.type === 'remote_api_key' ? event.source.id : target.sourceKeyId;
  if (!keyId || !outsideConfig()) {
    return;
  }
  const { getAppConfig } = require('~/server/services/Config');
  const db = require('~/models');
  const user = await db.getUserById(principal.userId, '_id email role tenantId');
  const config =
    user &&
    (await getAppConfig({ role: user.role, userId: principal.userId, tenantId: user.tenantId }));
  const allowed =
    user &&
    (await stillReaches({
      keyId,
      agentId: target.agentId,
      user: { ...user, id: principal.userId },
      modelSpecs: config.modelSpecs,
      conversationId: target.conversationId,
      fresh: mode === 'fire',
    }));
  if (!allowed) {
    const { AgentTriggerExecutionError } = require('@librechat/api');
    throw new AgentTriggerExecutionError('The key behind this event no longer reaches it', {
      mode,
      certainty: 'definite',
      retryable: false,
      code: 'key_reach_changed',
      status: 403,
    });
  }
}

/** Tells each person, once, of a key that ends within the notice. Run by the outside doors' timed job (`access.js`). */
async function sweep() {
  const records = await keyModel().find({ toldAt: null }, 'keyId userId').lean();
  const ending = await mongoose.models.AgentApiKey.find(
    {
      _id: { $in: records.map((record) => record.keyId) },
      expiresAt: { $gt: new Date(), $lte: new Date(Date.now() + NOTICE_DAYS * DAY_MS) },
    },
    'name',
  ).lean();
  const owners = new Map(records.map((record) => [record.keyId, record.userId]));
  for (const key of ending) {
    const keyId = String(key._id);
    const claimed = await keyModel().updateOne(
      { keyId, toldAt: null },
      { $set: { toldAt: new Date() } },
    );
    if (claimed.modifiedCount === 1) {
      await tell('ending', { userId: owners.get(keyId), grantId: keyId, name: key.name });
    }
  }
}

const erase = async (userId) => {
  await runModel().deleteMany({ userId: String(userId) });
  await keyModel().deleteMany({ userId: String(userId) });
};

module.exports = {
  keyModel,
  closing,
  requireEnd,
  creating,
  listing,
  isClosed,
  byKey,
  keyOf,
  agentsOf,
  narrowed,
  narrowing,
  stillReaches,
  authorizeDelivery,
  voiceGate,
  eventGate,
  holdKey,
  noteRun,
  runModel,
  sweep,
  erase,
};
