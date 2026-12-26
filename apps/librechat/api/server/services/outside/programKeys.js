/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, "Keys for programs".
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
const { logger } = require('@librechat/data-schemas');
const { outsideConfig } = require('./config');
const { reachOf } = require('./apps');
const { tell } = require('./notices');

const DAY_MS = 24 * 60 * 60 * 1000;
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

/** `listAgentApiKeys`, each key made before the rules marked `old`, and `closed` while they apply. */
const listing = (listAgentApiKeys) => async (userId) => {
  const keys = await listAgentApiKeys(userId);
  const records = await keyModel()
    .find({ userId: String(userId) }, 'keyId')
    .lean();
  const underRules = new Set(records.map((record) => record.keyId));
  return keys.map((key) =>
    key.keyPrefix.startsWith(BOUND) || underRules.has(key.id)
      ? key
      : { ...key, old: true, ...(outsideConfig() ? { closed: true } : {}) },
  );
};

const personal = () => mongoose.models.AgentApiKey.find({ keyPrefix: { $not: /^sk-bound-/ } });

/** Whether a personal key answers no more: one made before the rules, while they apply. */
async function isClosed(keyId) {
  if (!outsideConfig()) {
    return false;
  }
  return (await keyModel().exists({ keyId: String(keyId) })) == null;
}

/** How many personal keys, of how many people, stop when the rules start to apply. */
async function closing() {
  const keys = await personal().select('_id userId').lean();
  const underRules = new Set(
    await keyModel().distinct('keyId', { keyId: { $in: keys.map((key) => String(key._id)) } }),
  );
  const old = keys.filter((key) => !underRules.has(String(key._id)));
  return { keys: old.length, people: new Set(old.map((key) => String(key.userId))).size };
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

let responses = null;
/** The record of a response made in the background, which names the agent that made it. */
function backgroundRecord(user, id) {
  const { createResponseStorage } = require('@librechat/data-schemas');
  responses ??= createResponseStorage(mongoose);
  return responses.read({ userId: user.id, tenantId: user.tenantId || undefined }, id);
}

/**
 * Whether what `id` names is of one of those agents: a response made in the background by its own record, else the conversation
 * behind a conversation's or a response's id. `unknown` is answered when nothing says whose it is.
 */
async function ofAgents(user, id, agents, unknown) {
  const record = await backgroundRecord(user, id);
  if (record) {
    return agents.has(record.agentId);
  }
  const db = require('~/models');
  const message = await db.getMessage({ user: user.id, messageId: id });
  const conversation = await db.getConvo(user.id, message?.conversationId ?? id);
  return conversation ? agents.has(conversation.agent_id) : unknown;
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
    /* A conversation id may name a chat not begun yet; an id to go on from or read back names something there already. */
    const earlier = [
      [req.body?.conversation_id, true],
      [req.body?.previous_response_id, false],
      [req.params?.id, false],
    ];
    for (const [id, unknown] of earlier) {
      if (typeof id === 'string' && !(await ofAgents(req.user, id, agents, unknown))) {
        return res.status(403).json(REFUSED);
      }
    }
    return next();
  } catch (error) {
    logger.error(`[outside] a program key's reach could not be checked: ${error?.name}`);
    return res.status(503).json(REFUSED);
  }
}

/** Tells each person, once, of a key that ends within the notice. */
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

const erase = (userId) => keyModel().deleteMany({ userId: String(userId) });

module.exports = {
  keyModel,
  closing,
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
