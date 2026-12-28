/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * Wires the quick prompts job to the head's own parts: the person from the user store, the root voice from the rendered
 * model specs, the person's open runs from dispatch (their identity signed per call), their own memory bank, the model from
 * `model.js`. Started once after the server listens; a failure to start is logged and never stops the head.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { quickPromptsConfig, isQuickPromptsEnabled } = require('./config');
const { createQuickPromptsJob } = require('./job');
const { digestCollections } = require('./digest');
const { getSet, clearSet, deleteSet, quickPromptsCollection } = require('./store');
const { promptsFor } = require('./read');
const { closedKeys, clearMatters } = require('~/server/services/matters');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isOutsider } = require('~/server/services/guestRole');

/**
 * The person as the host services and the bank scope know them: a plain object with a string id. Null for one who is gone or
 * whose account is being deleted (the fence every deletion sets before it erases anything), and for one whose access was ended
 * or whose guest days ran out, and for a guest or a person account: nothing may read for them.
 */
async function loadPerson(userId) {
  const { getUserById } = require('~/models');
  const found = await getUserById(
    userId,
    'email role name tenantId accessEndedAt guestExpiresAt +agentTriggerDeletionStartedAt',
  );
  if (
    found == null ||
    found.agentTriggerDeletionStartedAt != null ||
    isAccessEnded(found) ||
    isOutsider(found)
  ) {
    return null;
  }
  return {
    _id: String(found._id ?? userId),
    id: String(found._id ?? userId),
    email: found.email,
    role: found.role,
    tenantId: found.tenantId,
  };
}

/** The voice a new chat of `person` starts on (their root voice) and its agent, from the rendered model specs. */
async function rootVoiceOf(person) {
  const { getAppConfig } = require('~/server/services/Config/app');
  const { startVoice } = require('~/server/services/tenantVoices');
  const appConfig = await getAppConfig({ baseOnly: true });
  const name = startVoice(person, appConfig?.modelSpecs);
  const spec = (appConfig?.modelSpecs?.list ?? []).find((entry) => entry?.name === name);
  const agentId = spec?.preset?.agent_id;
  return typeof agentId === 'string' && agentId !== '' ? { voice: name, agentId } : null;
}

/** The person's own memory, through the same read-only bank reader as the memory page. */
const listMemory = (person, options) =>
  require('~/server/services/memoryBrowser').listMemoryForDigest(person, options);

let job = null;

/** Starts the job where `features.quickPrompts` is on. Returns whether it started. */
function startQuickPromptsJob() {
  if (job != null || !isQuickPromptsEnabled()) {
    return false;
  }
  try {
    job = createQuickPromptsJob({
      loadUser: loadPerson,
      rootVoiceOf,
      engineOn: (person) => require('~/server/services/initiative').initiativeOn(person),
      sources: { listMemory },
      complete: async (request, person) => {
        const { modelForPerson } = require('~/server/services/tenantJobModel');
        const model = await modelForPerson(person, 'quickPrompts', request.model);
        return require('./model').completeForPerson({ ...request, model }, person);
      },
    });
    const started = job.start();
    if (started) {
      logger.info('[quick-prompts] the background job is armed');
    }
    return started;
  } catch (error) {
    logger.error(`[quick-prompts] the job could not start: ${error?.message ?? error}`);
    return false;
  }
}

function stopQuickPromptsJob() {
  job?.stop();
  job = null;
}

/** What the new chat screen shows `user`: one document read, no model. */
async function readPrompts(user, now = Date.now()) {
  const config = quickPromptsConfig();
  const db = digestCollections(mongoose.connection);
  return promptsFor({
    user,
    config,
    now,
    deps: {
      engineOn: await require('~/server/services/initiative').initiativeOn(user),
      getSet,
      closedKeys,
      hasHistory: async (userId) =>
        (await db.conversations.findOne({ user: userId }, { projection: { _id: 1 } })) != null,
      schedules: db.schedules,
      conversations: db.conversations,
    },
  });
}

/** "Clear suggestions": the set, the job for this person, and the matters recorded for them. */
async function clearSuggestions(userId) {
  await clearSet(userId);
  await clearMatters(userId);
  /** What the last pass wrote speaks of the matters that are gone. */
  await require('~/models').clearInitiativeBrief(userId);
}

module.exports = {
  loadPerson,
  startQuickPromptsJob,
  stopQuickPromptsJob,
  readPrompts,
  clearSuggestions,
  deleteSet,
  quickPromptsCollection,
};
