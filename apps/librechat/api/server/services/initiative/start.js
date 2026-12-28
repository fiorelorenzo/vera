/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * Wires the check to the head's own parts and arms it once the server listens, where there is a Settings service to ask.
 * Whether it does anything is asked at every tick, so switching the rounds on needs no restart.
 */
const mongoose = require('mongoose');
const { logger, tenantCollection, installationWork } = require('@librechat/data-schemas');
const { personLanguage } = require('@librechat/api');
const db = require('~/models');
const matters = require('~/server/services/matters');
const {
  settingsConfigured,
  fetchInitiative,
  fetchInitiativeSources,
} = require('~/server/services/tenantChoices');
const { initiativeFor } = require('.');
const { triage } = require('./triage');
const { ofRounds } = require('./feed');
const { createInitiativeCheck } = require('./check');
const { withoutOffSources } = require('~/server/services/tenantVera');
const { askedRefs } = require('./asked');
const { pushUrgent } = require('./urgent');
const { createReader } = require('./sources');
const { SIGN_IN, runVisits, signInMatters } = require('./visits');
const { modelFor, runRound, runLastPass } = require('./round');
const { localTime, zoneOf } = require('./timezone');

const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 200;

/** The people with a conversation in the last 30 days: an account nobody uses is not checked. */
async function candidates() {
  const rows = await installationWork('timed-job', () =>
    tenantCollection(mongoose.connection.collection('conversations'))
      .aggregate([
        { $match: { updatedAt: { $gte: new Date(Date.now() - ACTIVE_WINDOW_MS) } } },
        { $group: { _id: '$user' } },
        { $limit: MAX_CANDIDATES },
      ])
      .toArray(),
  );
  return rows.map((row) => row._id).filter((id) => typeof id === 'string' && id !== '');
}

/** The language of the person's last message, else the installation's. */
async function languageOf(person) {
  const found = await db.getUserById(person.id, 'personalization.language');
  return found?.personalization?.language ?? personLanguage(undefined);
}

/** The agent each voice talks as, from the rendered model specs. */
async function voiceAgents() {
  const { getAppConfig } = require('~/server/services/Config/app');
  const appConfig = await getAppConfig({ baseOnly: true });
  return Object.fromEntries(
    (appConfig?.modelSpecs?.list ?? []).map((spec) => [spec.name, spec.preset?.agent_id]),
  );
}

/** Whether the start of `day` is worth a round: a matter of the voice still to check, or one put off whose deadline is that day. */
async function hasMatters(person, voice, day, zone) {
  /** A matter that asks to sign in is nothing a round can look at. */
  const rows = (await db.getVoiceMatters(person.id, voice)).filter(
    (row) => ofRounds(row) && !row.sources.some(({ kind }) => kind === SIGN_IN),
  );
  const closed = await matters.closedKeys(
    person.id,
    rows.map((row) => row.key),
  );
  return rows.some(
    (row) =>
      !closed.has(row.key) ||
      (row.state === 'put_off' && row.deadline && localTime(zone, row.deadline).day === day),
  );
}

/** The voice of each new item of a box these voices read (`triage.js`), on the round's own model, booked like a round's call. */
async function sortItems({ person, ref, voices, items }) {
  const { getAppConfig } = require('~/server/services/Config/app');
  const { startVoice } = require('~/server/services/tenantVoices');
  const { modelSpecs } = await getAppConfig({ baseOnly: true });
  const described = voices.map((id) => {
    const spec = (modelSpecs?.list ?? []).find((entry) => entry.name === id);
    return { id, label: spec?.label, description: spec?.description };
  });
  /** The general voice: the one the person's new chats start on, where it reads the box. */
  const root = startVoice(person, modelSpecs);
  return triage({
    items,
    voices: described,
    general: voices.includes(root) ? root : voices[0],
    model: () => modelFor({ person, ref }, []),
  });
}

/** The voice whose matters are the person's own: the one their new chats start on. */
async function rootVoice(person) {
  const { getAppConfig } = require('~/server/services/Config/app');
  const { startVoice } = require('~/server/services/tenantVoices');
  return startVoice(person, (await getAppConfig({ baseOnly: true })).modelSpecs);
}

/** What the person reads as a voice's name. */
async function labelOf(voice) {
  const { getAppConfig } = require('~/server/services/Config/app');
  const { modelSpecs } = await getAppConfig({ baseOnly: true });
  return (modelSpecs?.list ?? []).find((spec) => spec.name === voice)?.label;
}

/** The person's switch for the push alone; on unless they turned it off. */
async function wantsPush(person) {
  const found = await db.getUserById(person.id, 'personalization.initiativePush');
  return found?.personalization?.initiativePush !== false;
}

const urgentDeps = (zone) => ({
  check: db.getInitiativeCheck,
  remember: (userId, pushed) => db.saveInitiativeCheck(userId, { pushed }),
  askedRefs,
  zoneOf: zone,
  wants: wantsPush,
  rootVoice,
  labelOf,
  languageOf,
  report: (person, matter) =>
    require('~/server/services/TenantEscalationClient').reportUrgent(person, matter),
});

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
      gone: require('~/server/services/tenantErasureRecords').isErased,
      fetchInitiative,
      /** The first voice reads for its rounds no service its person turned off for it. */
      fetchSources: async (person) =>
        withoutOffSources(person, await fetchInitiativeSources(person)),
      initiativeFor,
      zoneOf,
      readerFor,
      sortItems,
      hasMatters,
      visitPages: (args) =>
        runVisits({
          ...args,
          signIn: signInMatters({ matters, standings: db.getMatterStandings, languageOf }),
        }),
      runLastPass: (pass) => runLastPass(pass, { zoneOf, languageOf, loadPerson }),
      runRound: async (round) =>
        runRound(
          { ...round, agentId: (await voiceAgents())[round.voice.id] },
          { contextOf, loadPerson, initiativeFor, zoneOf },
        ),
      /** A head with no key to the service that pushes has none to push through. */
      ...(process.env.BROWSER_GATE_KEY && {
        pushUrgent: (pass) => pushUrgent(pass, urgentDeps(zoneOf)),
      }),
      store: db,
    });
    return check.start();
  } catch (error) {
    logger.error(`[initiative] the check could not start: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = { startInitiativeCheck };
