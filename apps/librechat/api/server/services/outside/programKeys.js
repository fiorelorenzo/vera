/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, "Keys for programs".
 *
 * A program key is a key of the agent API (`/api/agents/v1`). With `features.outside` on it comes under the rules of everything
 * outside: it has no choices of its own and reaches the voices its person opened, checked at every call; it is made with an end; and
 * a key made before these rules gets a date it closes on. With the feature off a key works as it always did. A key bound to a
 * channel (`sk-bound-`) is the channel's, and none of this touches it.
 *
 * What is kept of a key is beside upstream's own record, in `TenantProgramKey`: that it was made under the rules, or the date it
 * closes on, and whether its end was told. Never the key or its hash.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { outsideConfig } = require('./config');
const { reachOf } = require('./apps');
const { tell } = require('./notices');

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a key made before the rules still works once the feature is on. */
const GRACE_DAYS = 30;
/** How long before its end a key's person is told. */
const NOTICE_DAYS = 7;
/** The longest end offered: a year, leap day included. */
const LONGEST_DAYS = 366;
const BOUND = 'sk-bound-';

function keyModel() {
  if (mongoose.models.TenantProgramKey) {
    return mongoose.models.TenantProgramKey;
  }
  const schema = new mongoose.Schema(
    {
      keyId: { type: String, required: true, unique: true },
      userId: { type: String, required: true, index: true },
      underRules: { type: Boolean, default: false },
      closesAt: { type: Date, default: null },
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
    await keyModel().create({
      keyId: String(made.id),
      userId: String(params.userId),
      underRules: true,
    });
  }
  return made;
};

/** `listAgentApiKeys`, each key made before the rules marked `old`, with the date it closes on once the feature is on. */
const listing = (listAgentApiKeys) => async (userId) => {
  const keys = await listAgentApiKeys(userId);
  if (outsideConfig()) {
    await stamp({ userId });
  }
  const records = await keyModel()
    .find({ userId: String(userId) })
    .lean();
  const byKey = new Map(records.map((record) => [record.keyId, record]));
  return keys.map((key) => {
    const record = byKey.get(key.id);
    if (key.keyPrefix.startsWith(BOUND) || record?.underRules) {
      return key;
    }
    const closesAt = outsideConfig() ? record?.closesAt : null;
    return { ...key, old: true, ...(closesAt ? { closesAt } : {}) };
  });
};

const personal = (filter) =>
  mongoose.models.AgentApiKey.find({ ...filter, keyPrefix: { $not: /^sk-bound-/ } });

/** Gives every key made before the rules, that has none yet, the date it closes on. */
async function stamp(filter = {}) {
  const keys = await personal(filter).select('_id userId').lean();
  const known = new Set(
    await keyModel().distinct('keyId', { keyId: { $in: keys.map((key) => String(key._id)) } }),
  );
  const fresh = keys.filter((key) => !known.has(String(key._id)));
  if (fresh.length === 0) {
    return;
  }
  const closesAt = new Date(Date.now() + GRACE_DAYS * DAY_MS);
  await keyModel().bulkWrite(
    fresh.map((key) => ({
      updateOne: {
        filter: { keyId: String(key._id) },
        update: { $setOnInsert: { userId: String(key.userId), closesAt } },
        upsert: true,
      },
    })),
  );
}

/** Whether a personal key is past the date it closes on. Never while the feature is off. */
async function isClosed(keyId) {
  if (!outsideConfig()) {
    return false;
  }
  const record = await keyModel()
    .findOne({ keyId: String(keyId) }, 'closesAt')
    .lean();
  return record?.closesAt != null && record.closesAt.getTime() <= Date.now();
}

/** Whether the request was made with a personal key of the agent API. */
const byKey = (req) =>
  req.apiKeyId != null && !req.headers.authorization?.startsWith(`Bearer ${BOUND}`);

/**
 * The agents a request may reach: null when nothing narrows it (no personal key, or the feature is off), else those of the voices
 * the key's person has open now, within what the administrator allows. None for a person who may not let anything in.
 * `req.config` must be loaded.
 * @returns {Promise<Set<string> | null>}
 */
async function agentsOf(req) {
  const config = outsideConfig();
  if (!config || !byKey(req)) {
    return null;
  }
  const { mayLetIn } = require('./access');
  if (!(await mayLetIn(req.user))) {
    return new Set();
  }
  const open = new Set(
    (await reachOf(req.user, config))
      .filter((each) => each.kind === 'voice')
      .map((each) => each.id.slice('voice:'.length)),
  );
  return new Set(
    (req.config?.modelSpecs?.list ?? [])
      .filter((spec) => open.has(spec.name) && spec.preset?.agent_id)
      .map((spec) => spec.preset.agent_id),
  );
}

/** Whether the conversation behind `id` (its own, or a response of it) is one of those agents', or none at all yet. */
async function ofAgents(userId, id, agents) {
  const db = require('~/models');
  const message = await db.getMessage({ user: userId, messageId: id });
  const conversation = await db.getConvo(userId, message?.conversationId ?? id);
  return conversation == null || agents.has(conversation.agent_id);
}

const REFUSED = {
  error: {
    message: 'This key reaches only the voices its person opened to the outside.',
    type: 'permission_error',
    code: 'access_denied',
  },
};

/**
 * Express middleware after the head's own check of the agent: the agent asked for, and the conversation a request goes on from or
 * reads, must be a voice's the key reaches.
 */
async function voiceGate(req, res, next) {
  try {
    const agents = await agentsOf(req);
    if (agents === null) {
      return next();
    }
    const asked = req.body?.model ?? req.body?.target?.agentId;
    if (asked !== undefined && !agents.has(asked)) {
      return res.status(403).json(REFUSED);
    }
    const earlier = [req.body?.conversation_id, req.body?.previous_response_id, req.params?.id];
    for (const id of earlier) {
      if (typeof id === 'string' && !(await ofAgents(req.user.id, id, agents))) {
        return res.status(403).json(REFUSED);
      }
    }
    return next();
  } catch (error) {
    logger.error(`[outside] a program key's reach could not be checked: ${error?.name}`);
    return res.status(503).json(REFUSED);
  }
}

/** Tells each person, once, of a key that ends within the notice. Keys made under the rules and before them alike. */
async function sweep() {
  await stamp();
  const soon = new Date(Date.now() + NOTICE_DAYS * DAY_MS);
  const keys = await personal({}).select('_id userId name expiresAt').lean();
  const records = await keyModel()
    .find({ keyId: { $in: keys.map((key) => String(key._id)) }, toldAt: null })
    .lean();
  const byId = new Map(records.map((record) => [record.keyId, record]));
  for (const key of keys) {
    const record = byId.get(String(key._id));
    const ends = [key.expiresAt, record?.closesAt].filter((date) => date != null);
    if (!record || !ends.some((date) => date <= soon && date > new Date())) {
      continue;
    }
    const claimed = await keyModel().updateOne(
      { keyId: record.keyId, toldAt: null },
      { $set: { toldAt: new Date() } },
    );
    if (claimed.modifiedCount === 1) {
      await tell('ending', { userId: record.userId, grantId: record.keyId, name: key.name });
    }
  }
}

const erase = (userId) => keyModel().deleteMany({ userId: String(userId) });

module.exports = {
  GRACE_DAYS,
  keyModel,
  requireEnd,
  creating,
  listing,
  isClosed,
  byKey,
  agentsOf,
  voiceGate,
  sweep,
  erase,
};
