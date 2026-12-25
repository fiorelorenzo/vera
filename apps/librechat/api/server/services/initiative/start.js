/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * Wires the check to the head's own parts and arms it once the server listens, where there is a Settings service to ask.
 * Whether it does anything is asked at every tick, so switching the rounds on needs no restart.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');
const {
  settingsConfigured,
  fetchInitiative,
  fetchInitiativeSources,
} = require('~/server/services/tenantChoices');
const { initiativeFor } = require('.');
const { createInitiativeCheck } = require('./check');
const { createReader } = require('./sources');
const { runRound } = require('./round');
const { isZone } = require('./timezone');

const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 200;

/** The people with a conversation in the last 30 days: an account nobody uses is not checked. */
async function candidates() {
  const rows = await mongoose.connection
    .collection('conversations')
    .aggregate([
      { $match: { updatedAt: { $gte: new Date(Date.now() - ACTIVE_WINDOW_MS) } } },
      { $group: { _id: '$user' } },
      { $limit: MAX_CANDIDATES },
    ])
    .toArray();
  return rows.map((row) => row._id).filter((id) => typeof id === 'string' && id !== '');
}

/** The person's time zone: their browser's, else the installation's, else UTC. */
async function zoneOf(person) {
  const found = await db.getUserById(person.id, 'personalization.timezone');
  const own = found?.personalization?.timezone;
  const installation = (process.env.TENANT_TIMEZONE ?? '').trim();
  if (isZone(own)) {
    return own;
  }
  return isZone(installation) ? installation : 'UTC';
}

/** The agent each voice talks as, from the rendered model specs. */
async function voiceAgents() {
  const { getAppConfig } = require('~/server/services/Config/app');
  const appConfig = await getAppConfig({ baseOnly: true });
  return Object.fromEntries(
    (appConfig?.modelSpecs?.list ?? []).map((spec) => [spec.name, spec.preset?.agent_id]),
  );
}

const contextOf = (user) => require('~/server/services/machineConnectors').contextOf(user);

async function readerFor(person, now) {
  return createReader({ person, contextOf, agents: await voiceAgents(), now });
}

let check = null;

/** Starts the check. Returns whether it started. */
function startInitiativeCheck() {
  if (check != null || !settingsConfigured()) {
    return false;
  }
  try {
    const { loadPerson } = require('~/server/services/quickPrompts');
    check = createInitiativeCheck({
      candidates,
      loadPerson,
      fetchInitiative,
      fetchSources: fetchInitiativeSources,
      initiativeFor,
      zoneOf,
      readerFor,
      runRound: async (round) =>
        runRound(
          { ...round, agentId: (await voiceAgents())[round.voice.id] },
          { contextOf, loadPerson, zoneOf },
        ),
      store: db,
    });
    return check.start();
  } catch (error) {
    logger.error(`[initiative] the check could not start: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = { startInitiativeCheck };
