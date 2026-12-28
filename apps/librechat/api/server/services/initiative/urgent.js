/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * What cannot wait is pushed to the phone, once. The last pass marks it; whether it is sent is decided here, in code, so a
 * model that marks too much changes nothing: only a matter whose deadline is within a day, never one that rests on chats
 * alone (a chat pushes by itself) or that already asks the person, at most two a day, once a matter unless its deadline moves to
 * another day and then not the same day, and nothing at night where the person is. What night holds back, and what no device
 * took, is looked at again at the next check, and so is what was not sent because they were in Vera. Once they have read the new
 * chat's list since the mark, the matter is marked seen, is not sent and counts for nothing.
 */
const { logger } = require('@librechat/data-schemas');
const { openMatters } = require('./feed');
const { sentence } = require('./lastPass');
const { MORNING_HOUR, localTime } = require('./timezone');

const NIGHT_HOUR = 22;
const DUE_MS = 24 * 60 * 60 * 1000;
const MAX_A_DAY = 2;
/** The most of what was found that is handed over with a title: a notification has room for one short sentence. */
const MAX_DETAIL_CHARS = 120;
/** How many pushes are remembered: enough for every matter still open. */
const KEPT = 100;
/** The day each person was last warned of a push that did not leave: with no device it would be said at every check. */
const warned = new Map();

/**
 * @param {object} args
 * @param {{ id: string }} args.person
 * @param {string[]} args.voices the voices the person may use now
 * @param {object} deps
 * @param {(userId: string) => Promise<object | null>} deps.check the person's check record
 * @param {(userId: string, pushed: object[]) => Promise<void>} deps.remember
 * @param {(person: object) => Promise<object[]>} deps.askedRefs
 * @param {(person: object) => Promise<string>} deps.zoneOf
 * @param {(person: object) => Promise<boolean>} deps.wants the person's own switch
 * @param {(person: object) => Promise<string>} deps.rootVoice the voice whose matters are the person's own
 * @param {(voice: string) => Promise<string | undefined>} deps.labelOf what the person reads as the voice's name
 * @param {(person: object) => Promise<string>} deps.languageOf
 * @param {(person: object, matter: object) => Promise<{ status: number, body: { ok?: boolean, waiting?: boolean } | null }>} deps.report to the service that pushes
 * @param {number} [args.now]
 * @returns {Promise<number>} how many were pushed
 */
async function pushUrgent({ person, voices, now = Date.now() }, deps) {
  const found = await deps.check(person.id);
  const marks = new Map((found?.brief?.urgent ?? []).map((mark) => [mark.key, mark]));
  if (marks.size === 0 || !(await deps.wants(person))) {
    return 0;
  }
  const zone = await deps.zoneOf(person);
  const local = localTime(zone, now);
  if (local.hour < MORNING_HOUR || local.hour >= NIGHT_HOUR) {
    return 0;
  }
  const pushed = [...(found.pushed ?? [])];
  const today = pushed.filter((one) => localTime(zone, one.at).day === local.day);
  let left = MAX_A_DAY - today.filter((one) => !one.seen).length;
  const { open } = await openMatters(person.id, voices, await deps.askedRefs(person));
  /** Once for each day a matter is due, and once a day whatever it is due. */
  const dayOf = (key, deadline) => `${key}|${localTime(zone, deadline).day}`;
  const told = new Set(pushed.map((one) => dayOf(one.key, one.deadline)));
  const toldToday = new Set(today.map((one) => one.key));
  const due = open
    .filter((row) => {
      const at = row.deadline ? new Date(row.deadline).getTime() : NaN;
      return (
        marks.has(row.key) &&
        at > now &&
        at - now <= DUE_MS &&
        !toldToday.has(row.key) &&
        !told.has(dayOf(row.key, at)) &&
        row.sources.some(({ kind }) => kind !== 'topic')
      );
    })
    .sort((a, b) => new Date(a.deadline) - new Date(b.deadline));
  if (due.length === 0) {
    return 0;
  }
  const root = await deps.rootVoice(person);
  const language = await deps.languageOf(person);
  let sent = 0;
  const remember = async (row, seen) => {
    pushed.push({
      key: row.key,
      deadline: row.deadline,
      at: new Date(now),
      ...(seen ? { seen } : {}),
    });
    await deps.remember(person.id, pushed.slice(-KEPT));
  };
  /**
   * Whether they read the new chat's list, which holds it, after it was marked or last told, and in the day before it is due: a
   * glance days earlier reminds of nothing.
   */
  const listed = ({ key, deadline }) => {
    const since = Math.max(
      new Date(marks.get(key).at ?? now).getTime(),
      ...pushed.filter((one) => one.key === key).map((one) => new Date(one.at).getTime()),
    );
    const read = found.listedAt == null ? NaN : new Date(found.listedAt).getTime();
    return read > since && read >= new Date(deadline).getTime() - DUE_MS;
  };
  for (const row of due) {
    if (listed(row)) {
      await remember(row, true);
      continue;
    }
    if (left <= 0) {
      continue;
    }
    /**
     * A voice that works for someone else, words not for a locked screen, or a title with what a hostile mail would want the
     * person to use: when it is due, of which voice and from what kind of source, never what it is.
     */
    const hidden =
      row.voice !== root ||
      marks.get(row.key).private !== false ||
      sentence(row.title, row.title.length) === null;
    try {
      const brief = (row.prepared ?? []).find((entry) => entry.kind === 'brief')?.text ?? '';
      /**
       * Its first paragraph is what was found; what follows is for who prepares the work. Marks of emphasis go before it is
       * looked at, or they would hide a number. Not sent for a mark this pass did not give: it was given for other words.
       */
      const detail =
        hidden || marks.get(row.key).held
          ? null
          : sentence(brief.split('\n\n')[0].replace(/[*_`~]/g, ''), MAX_DETAIL_CHARS);
      const label = hidden && row.voice !== root ? await deps.labelOf(row.voice) : undefined;
      const answer = await deps.report(person, {
        key: row.key,
        voice: row.voice,
        ...(hidden
          ? {
              hidden,
              source: row.sources.find(({ kind }) => kind !== 'topic').kind,
              ...(label ? { label } : {}),
            }
          : { title: row.title, ...(detail ? { detail } : {}) }),
        deadline: new Date(row.deadline).toISOString(),
        timeZone: zone,
        language,
      });
      /** They are in Vera: the next check asks again. */
      if (answer?.body?.waiting === true) {
        continue;
      }
      if (answer?.body?.ok !== true) {
        throw new Error(answer?.body?.reason ?? `refused with ${answer?.status}`);
      }
    } catch (error) {
      /** Not remembered, so the next check tries again. */
      if (warned.get(person.id) !== local.day) {
        warned.set(person.id, local.day);
        logger.warn(
          `[initiative] ${person.id}: what cannot wait was not pushed (${error?.message})`,
        );
      }
      continue;
    }
    await remember(row);
    left -= 1;
    sent += 1;
  }
  return sent;
}

module.exports = { pushUrgent };
