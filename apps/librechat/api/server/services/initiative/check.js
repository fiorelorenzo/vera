/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The check for something new, in code, with no model call. For each person whose rounds run, at the installation's frequency:
 * each voice's connectors and chats are asked what they hold, compared with what they held last time, and a round is asked for
 * each voice with something new, and for every voice at the start of the person's day.
 *
 *   cursor   per person, voice and source, hashes of the items seen (`initiativecheck`). The first look at a source is its
 *            baseline and is not news. A source that cannot be read keeps its cursor and stops nothing else; it is tried again
 *            at the next check, never sooner.
 *   claim    one atomic write of `checkedAt`, so two heads (a roll keeps two up) never check one person at once.
 *   waiting  while the rounds do not run for a person (off, no model, the plan above 80%) nothing is read and no cursor
 *            moves, so what arrived meanwhile is news when they run again.
 */
const { logger } = require('@librechat/data-schemas');

const MINUTE_MS = 60 * 1000;
const TICK_MS = 5 * MINUTE_MS;
/** The person's local hour from which their day has started. */
const MORNING_HOUR = 6;
const MAX_SEEN = 500;

/** The person's local day (`YYYY-MM-DD`) and hour at `at`, in `zone`. */
function localTime(zone, at) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/**
 * @param {object} deps
 * @param {() => Promise<string[]>} deps.candidates the ids of the people who used the head lately
 * @param {(userId: string) => Promise<object | null>} deps.loadPerson null for one who is gone or being deleted
 * @param {(user: object) => Promise<{ on: boolean, everyMinutes: number } | null>} deps.fetchInitiative
 * @param {(user: object) => Promise<object[] | null>} deps.fetchSources the person's voices and their probes
 * @param {(user: object) => Promise<object>} deps.initiativeFor
 * @param {(user: object) => Promise<string>} deps.zoneOf the person's time zone
 * @param {(user: object, now: number) => Promise<(voice: string, source: object) => Promise<string[]>>} deps.readerFor
 * @param {(round: object) => Promise<void>} deps.runRound
 * @param {object} deps.store the `InitiativeCheck` methods
 * @param {() => number} [deps.now]
 * @param {{ info: Function, warn: Function }} [deps.log]
 */
function createInitiativeCheck({
  candidates,
  loadPerson,
  fetchInitiative,
  fetchSources,
  initiativeFor,
  zoneOf,
  readerFor,
  runRound,
  store,
  now = Date.now,
  log = logger,
}) {
  let timer = null;
  let running = false;

  /** One claimed check of one person; returns the outcome word the log carries. */
  async function checkPerson(person, state, at) {
    const answer = await initiativeFor(person);
    if (!answer.runs) {
      return answer.reason;
    }
    const voices = await fetchSources(person);
    if (voices == null) {
      return 'unavailable';
    }
    const local = localTime(await zoneOf(person), at);
    const morning = local.hour >= MORNING_HOUR && state.day !== local.day;
    const read = await readerFor(person, at);
    const held = new Map((state.cursors ?? []).map((cursor) => [cursor.key, cursor.seen]));
    const cursors = [];
    let rounds = 0;
    for (const voice of voices) {
      const counts = new Map();
      for (const source of [...voice.sources, { kind: 'chats' }]) {
        const key = JSON.stringify([voice.id, source.server ?? '', source.kind]);
        const seen = held.get(key);
        let items;
        try {
          items = await read(voice.id, source);
        } catch (error) {
          log.info(
            `[initiative] ${person.id}: ${source.kind} of ${voice.id} was skipped (${error?.message ?? error})`,
          );
          if (seen) {
            cursors.push({ key, seen: [...seen] });
          }
          continue;
        }
        const known = new Set(seen);
        const fresh = seen ? items.filter((item) => !known.has(item)).length : 0;
        if (fresh > 0) {
          counts.set(source.kind, (counts.get(source.kind) ?? 0) + fresh);
        }
        cursors.push({ key, seen: [...new Set([...items, ...(seen ?? [])])].slice(0, MAX_SEEN) });
      }
      if (counts.size === 0 && !morning) {
        continue;
      }
      await runRound({
        person,
        voice: voice.id,
        reason: counts.size > 0 ? 'new' : 'day',
        news: [...counts].map(([kind, count]) => ({ kind, count })),
        ref: answer.ref,
        account: answer.account,
        at: new Date(at),
      });
      rounds += 1;
    }
    await store.saveInitiativeCheck(person.id, {
      cursors,
      ...(morning ? { day: local.day } : {}),
    });
    /** Looked at after the writes, so an account deleted meanwhile keeps nothing. */
    if ((await loadPerson(person.id)) == null) {
      await store.deleteInitiativeCheckByUser(person.id);
    }
    return `${rounds} rounds`;
  }

  /** One pass over the people who may be due. Resolves with the outcome per person checked. */
  async function tick() {
    if (running) {
      return [];
    }
    running = true;
    const outcomes = [];
    try {
      let installation = null;
      for (const userId of await candidates()) {
        try {
          const person = await loadPerson(userId);
          if (person == null) {
            continue;
          }
          installation ??= await fetchInitiative(person);
          if (!installation?.on) {
            break;
          }
          const at = now();
          /** A check a tick early still counts as due, or each one would drift a tick later. */
          const dueBefore = at - installation.everyMinutes * MINUTE_MS + MINUTE_MS;
          const state = await store.claimInitiativeCheck(userId, new Date(dueBefore), new Date(at));
          if (state == null) {
            continue;
          }
          const outcome = await checkPerson(person, state, at);
          outcomes.push({ userId, outcome });
          log.info(`[initiative] ${userId}: checked, ${outcome}`);
        } catch (error) {
          log.warn(`[initiative] ${userId}: check failed (${error?.message ?? error})`);
        }
      }
    } catch (error) {
      log.warn(`[initiative] a pass failed: ${error?.message ?? error}`);
    } finally {
      running = false;
    }
    return outcomes;
  }

  function start() {
    if (timer != null) {
      return false;
    }
    timer = setInterval(() => void tick(), TICK_MS);
    timer.unref?.();
    return true;
  }

  return { start, tick };
}

module.exports = { TICK_MS, MORNING_HOUR, localTime, createInitiativeCheck };
