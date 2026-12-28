/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * One round of one voice for one person: it records that it was asked, runs the reader (`reader.js`) with the voice's own
 * connectors, memory tags and matters, and has the maker (`maker.js`) prepare what the reader found worth preparing, on the
 * model and account the check found.
 */
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');
const matters = require('~/server/services/matters');
const {
  keepRoute,
  fetchJobModel,
  fetchInitiativeReads,
} = require('~/server/services/tenantChoices');
const { resolveRef } = require('~/server/services/tenantModel');
const { MAX_MS, readRound } = require('./reader');
const { makerTools, makeWork } = require('./maker');
const { createToolbox } = require('./toolbox');
const { askedRefs } = require('./asked');
const { lastPass } = require('./lastPass');
const { localTime } = require('./timezone');
const { ofRounds, openMatters } = require('./feed');
const { PAGE_REF, SIGN_IN } = require('./visits');

const MAX_OUTPUT_TOKENS = 8192;
const MAX_KNOWN = 30;
/** The most matters one round prepares, and the least time worth starting one with. */
const MAX_MADE = 2;
const MIN_MAKE_MS = 30 * 1000;

/** Whether the account is deleted, being deleted or erased: not one whose access only ended, whose records stay. */
async function accountGone(userId) {
  if (await require('~/server/services/tenantErasureRecords').isErased(userId)) {
    return true;
  }
  const found = await db.getUserById(userId, 'email +agentTriggerDeletionStartedAt');
  return found == null || found.agentTriggerDeletionStartedAt != null;
}

/** `message` with a cache mark on its last block, whoever's it is: a tool's answer as much as the person's words. */
function marked(message) {
  const blocks =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : [...message.content];
  const last = blocks[blocks.length - 1];
  if (last == null || last.text === '') {
    return message;
  }
  blocks[blocks.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
  return new message.constructor({ ...message, content: blocks });
}

/**
 * The messages with Anthropic's cache marks: one on the instructions, which with the tools every call of a round repeats, and one
 * on the latest message, so the next call reads everything up to it from the cache. The last call of a run is given other tools,
 * so it reads nothing from the cache. Other providers cache on their own.
 */
function cached(model, messages) {
  if (model._llmType?.() !== 'anthropic') {
    return messages;
  }
  const [system, ...rest] = messages;
  return [marked(system), ...rest.slice(0, -1), ...rest.slice(-1).map(marked)];
}

/** A call of the round's model with `definitions`, on a background account, booked in the ledger as `initiative`. */
async function modelFor(
  { person, ref },
  definitions,
  closingNames = ['hand_over', 'done', 'ask_person'],
) {
  const { clientFor, spend, usageOf } = require('~/server/services/quickPrompts/model');
  const target = resolveRef(ref);
  if (target == null) {
    throw new Error('no_model');
  }
  const { model, appConfig, provider, user } = await clientFor(
    /**
     * No retry of the client's own: a second try would ask for accounts again, and not as background work. A step that fails
     * ends the round.
     */
    { model: ref, maxOutputTokens: MAX_OUTPUT_TOKENS, noRetry: true },
    person,
    target,
  );
  /** With no definition the model is called as it is: it has nothing to call. */
  const bind = (offered) =>
    offered.length === 0
      ? model
      : model.bindTools(
          offered.map(({ name, description, parameters }) => ({
            type: 'function',
            function: { name, description, parameters },
          })),
        );
  const bound = bind(definitions);
  /** The last call of a run is given only what ends it. */
  const closingBound = () => bind(definitions.filter(({ name }) => closingNames.includes(name)));
  return async (messages, signal, closing = false) => {
    if (target.providerKind === 'subscription') {
      /** Asked at every step, so a plan that fills up while the round runs stops it. */
      const answer = await fetchJobModel(person, 'initiative', { background: true, route: true });
      if (answer?.ref !== ref || !(answer.route?.accounts?.length > 0)) {
        throw new Error(answer?.reason ?? 'window');
      }
      keepRoute(user, target, answer.route, user.subscriptionAccount);
    }
    const message = await (closing ? closingBound() : bound).invoke(cached(model, messages), {
      signal,
    });
    const usage = usageOf(message, provider);
    await spend(person, target, usage, appConfig, 'initiative').catch((error) => {
      logger.warn(`[initiative] a call could not be metered: ${error?.message ?? error}`);
    });
    return {
      message,
      used: usage.promptTokens + usage.completionTokens,
      prompt: usage.promptTokens,
      cacheRead: usage.cacheRead ?? 0,
      completion: usage.completionTokens,
    };
  };
}

/** The voice's matters still to be checked, as the model is given them. */
async function knownMatters({ person, voice, items = [] }) {
  const rows = (await db.getVoiceMatters(person.id, voice)).filter(ofRounds);
  const closed = await matters.closedKeys(
    person.id,
    rows.map((row) => row.key),
  );
  /** A page has one address for all it shows: its closed matters are given too, or one would come back under a new name. */
  const fromPage = (row) => row.sources.some(({ ref }) => ref.includes(PAGE_REF));
  /** A matter that asks to sign in is the check's own: no round can look at its source or report it. */
  const given = rows.filter((row) => !row.sources.some(({ kind }) => kind === SIGN_IN));
  const open = given.filter((row) => !closed.has(row.key));
  /**
   * What the person answered is given too, or a round finds it again as new: first what rests on one of its own new items,
   * however old, since a new request there is dropped unless the round knows to say what sets it apart, then the latest.
   */
  const own = new Set(items.flatMap(({ id, key }) => [id, key]));
  const onItem = (row) => row.sources.some(({ ref }) => own.has(ref));
  const done = given
    .filter((row) => closed.has(row.key) && (matters.isAnswered(row) || fromPage(row)))
    .sort(
      (a, b) => Number(onItem(b)) - Number(onItem(a)) || new Date(b.stateAt) - new Date(a.stateAt),
    );
  return [...open.slice(0, MAX_KNOWN), ...done.slice(0, MAX_KNOWN)].map((row) => ({
    title: row.title,
    ...(closed.has(row.key) && { closed: true }),
    sources: row.sources.map(({ kind, ref }) => ({
      kind: kind === 'topic' ? 'chat' : kind,
      ref,
    })),
    ...(row.deadline ? { deadline: row.deadline } : {}),
  }));
}

/**
 * @param {object} round
 * @param {{ id: string, email?: string, role?: string }} round.person
 * @param {{ id: string, servers: string[], memory: object[], web: string | null }} round.voice the voice and what it may read
 * @param {string | undefined} round.agentId the voice's agent
 * @param {'new' | 'day'} round.reason something new was found, or the person's day started
 * @param {Array<{ kind: 'mail' | 'calendar' | 'tracker' | 'chats', count: number }>} round.news how many new items each kind of
 * source had, empty for `day`; what they are is for the round to read, since the check keeps no word of them
 * @param {string} round.ref the model, `<provider id>/<model id>[#<account id>]`
 * @param {Date} round.at
 * @param {Array<{ server: string, start: string, hosts?: string[], name?: string, what?: string }>} [round.pages] the pages of
 * the daily visit that changed, each with the address code chose (`toolbox.js`); none when unset
 * @param {object} deps `{ contextOf, loadPerson, initiativeFor, zoneOf }`
 * @returns {Promise<{ ended: string, matters: number }>}
 */
async function runRound(round, { contextOf, loadPerson, initiativeFor, zoneOf }) {
  const { person, voice, agentId, reason, news, at } = round;
  await db.addInitiativeRound(person.id, { voice: voice.id, reason, news, at });
  /** Whether the person is still here and their rounds still run: asked again before anything is written for them. */
  const mayWrite = async () => {
    if ((await loadPerson(person.id)) == null) {
      return false;
    }
    const answer = await initiativeFor(person);
    return answer.runs || !['off', 'person_off'].includes(answer.reason);
  };
  /** Reading and making share the round's minutes. */
  const started = Date.now();
  const signal = AbortSignal.timeout(MAX_MS);
  /** What the whole round, reading and making, has asked of the model. */
  const cost = {
    calls: round.cost?.calls ?? 0,
    promptTokens: round.cost?.promptTokens ?? 0,
    completionTokens: round.cost?.completionTokens ?? 0,
    cacheReadTokens: 0,
  };
  const metered = async (asked, definitions) => {
    const call = await modelFor(asked, definitions);
    return async (...args) => {
      const reply = await call(...args);
      cost.calls += 1;
      cost.promptTokens += reply.prompt;
      cost.completionTokens += reply.completion;
      cost.cacheReadTokens += reply.cacheRead;
      return reply;
    };
  };
  let ended = 'failed';
  let limit;
  /** How many of the new items the round never looked at: a blind round, not a cheap one. */
  let unseen;
  const note = async () => {
    logger.info(
      `[initiative] ${person.id}: the round of ${voice.id} ended (${ended}${limit ? ` at the ${limit} limit` : ''}, ${cost.calls} calls, ${cost.promptTokens} prompt (${cost.cacheReadTokens} read from cache) and ${cost.completionTokens} completion tokens${unseen == null ? '' : `, ${unseen} new items never looked at`})`,
    );
    /** A record that could not be written fails nothing: the round ran, and its own error is the one to report. */
    await db
      .endInitiativeRound(person.id, { voice: voice.id, at }, { ended, limit, unseen, ...cost })
      .catch((error) => {
        logger.warn(`[initiative] ${person.id}: a round's cost was not kept (${error?.message})`);
      });
  };
  try {
    const outcome = await readAndMake();
    return outcome;
  } catch (error) {
    ended = error?.message === 'window' ? 'window' : 'failed';
    throw error;
  } finally {
    await note();
  }

  async function readAndMake() {
    let toolbox;
    const outcome = await readRound(
      { ...round, voice: voice.id, signal, started },
      {
        toolboxFor: async ({ signal }) => {
          toolbox = await createToolbox({
            asked: await askedRefs(person),
            signal,
            person,
            voice,
            agentId,
            contextOf,
            fetchReads: fetchInitiativeReads,
            now: at.getTime(),
            news: round.news,
            pages: round.pages,
          });
          return toolbox;
        },
        modelFor: metered,
        knownMatters,
        matters,
        mayWrite,
        accountGone,
        zoneOf,
      },
      /** The pages are read by the reader alone: what reads them ends before anything is made. */
    ).finally(() => toolbox?.close?.());
    ended = outcome.ended;
    limit = outcome.limit;
    unseen = outcome.unseen?.length;
    if (outcome.sorting) {
      cost.calls += outcome.sorting.calls;
      cost.promptTokens += outcome.sorting.promptTokens;
      cost.completionTokens += outcome.sorting.completionTokens;
    }
    if (!voice.workspace) {
      return outcome;
    }
    /** What is not made now keeps its record: the next round that finds it still open makes it. */
    for (const matter of outcome.toMake.slice(0, MAX_MADE)) {
      if (MAX_MS - (Date.now() - started) < MIN_MAKE_MS || !(await mayWrite())) {
        break;
      }
      let prepared = null;
      try {
        prepared = await makeWork({
          person,
          voice: voice.id,
          workspace: voice.workspace,
          matter,
          mayWrite,
          call: await metered(round, makerTools(voice.workspace)),
          signal,
        });
      } catch (error) {
        /** The plan filling up is no fault of the matter: it keeps its tries. */
        logger.warn(
          `[initiative] ${person.id}: a matter of ${voice.id} failed (${error?.message})`,
        );
        if (error?.message === 'window') {
          break;
        }
      }
      /**
       * A matter that was not made counts a try and stays with its record, so the reading is not paid again for it: the round has
       * done its own work.
       */
      if (await mayWrite()) {
        await matters.prepareMatter(person.id, matter.key, [
          { kind: 'brief', text: matter.brief },
          ...(prepared ?? [{ kind: 'attempt', ref: String(matter.attempts + 1) }]),
        ]);
      }
      if (await accountGone(person.id)) {
        await matters.clearMatters(person.id);
        break;
      }
    }
    return outcome;
  }
}

/**
 * The last pass over what every voice of the person has open (`lastPass.js`), kept with their check record. With nothing open
 * there is no call and no line.
 * @param {{ person: object, ref: string, voices: string[] }} pass
 * @param {object} deps `{ zoneOf, languageOf, loadPerson }`
 */
async function runLastPass({ person, ref, voices }, { zoneOf, languageOf, loadPerson }) {
  const { open } = await openMatters(person.id, voices, await askedRefs(person));
  const brief =
    open.length === 0
      ? { at: new Date(), order: [], groups: [], line: null }
      : await lastPass({
          person,
          rows: open,
          call: await modelFor({ person, ref }, []),
          language: await languageOf(person),
          zone: await zoneOf(person),
        });
  if ((await loadPerson(person.id)) != null) {
    /** A mark not pushed yet (the night, an unreachable phone) holds while its matter is open, whatever this pass says. */
    const record = await db.getInitiativeCheck(person.id);
    const now = Date.now();
    const marked = new Set((brief.urgent ?? []).map(({ key }) => key));
    const done = new Set((record?.pushed ?? []).map(({ key }) => key));
    const waiting = new Set(
      open.filter((row) => new Date(row.deadline ?? 0).getTime() > now).map((row) => row.key),
    );
    const held = (record?.brief?.urgent ?? []).filter(
      ({ key }) => waiting.has(key) && !marked.has(key) && !done.has(key),
    );
    /** Each mark keeps when it was first given for the day it is due: a list read since then has shown it. */
    const zone = await zoneOf(person);
    const due = new Map(
      open.map((row) => [row.key, row.deadline ? localTime(zone, row.deadline).day : undefined]),
    );
    const before = new Map((record?.brief?.urgent ?? []).map((mark) => [mark.key, mark]));
    const since = (key) =>
      before.get(key)?.day === due.get(key) ? before.get(key)?.at : undefined;
    brief.urgent = [...(brief.urgent ?? []), ...held].map(({ key, private: hidden }) => ({
      key,
      private: hidden,
      /** Its `private` was said of what the matter held at an earlier pass. */
      ...(marked.has(key) ? {} : { held: true }),
      at: since(key) ?? brief.at,
      day: due.get(key),
    }));
    await db.saveInitiativeCheck(person.id, { brief });
  }
}

module.exports = { modelFor, knownMatters, runRound, runLastPass };
