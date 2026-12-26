/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * What the new chat screen shows of the matters: the open ones in the last pass's order, those it grouped as one row, its
 * opening line while what it speaks of is still open, and what was found settled lately. Read fresh, so a matter closed since
 * the pass is gone at once.
 */
const db = require('~/models');
const matters = require('~/server/services/matters');
const { matcherOf } = require('./asked');
const { localTime } = require('./timezone');

/** How long a matter found settled is still listed as checked. */
const CHECKED_MS = 48 * 60 * 60 * 1000;
const MAX_ROWS = 60;

/** A matter of the rounds carries what they found (`brief`): the quick prompts job's records are not Vera's work. */
const ofRounds = (row) => row.prepared?.some((entry) => entry.kind === 'brief') === true;

/**
 * The person's matters still open, of the voices given.
 * @param {string} userId
 * @param {string[]} voices the voices the person may use now
 */
async function openMatters(userId, voices, asked = []) {
  const allowed = new Set(voices);
  const rows = (await db.getPersonMatters(userId)).filter(
    (row) => allowed.has(row.voice) && ofRounds(row),
  );
  const closed = await matters.closedKeys(
    userId,
    rows.map((row) => row.key),
  );
  /** A matter resting only on what now asks the person itself is not shown beside it. */
  const asking = matcherOf(asked);
  const open = rows.filter(
    (row) =>
      !closed.has(row.key) &&
      !asking.covers(
        row.sources.map(({ kind, ref }) => ({ kind: kind === 'topic' ? 'chat' : kind, ref })),
      ),
  );
  return { rows, open };
}

/** One matter as the screen needs it; `voice` is the voice's id, `voiceLabel` what the person reads. */
function entryOf(row, labels) {
  const prepared = row.prepared ?? [];
  return {
    id: row.key,
    voice: row.voice,
    voiceLabel: labels[row.voice] ?? row.voice,
    title: row.title,
    summary: prepared.find((entry) => entry.kind === 'brief')?.text ?? '',
    ...(row.deadline ? { deadline: row.deadline } : {}),
    /** A file is a path in the voice's workspace folder; a question stops the work until the person answers. */
    work: prepared
      .filter((entry) => entry.kind === 'file' || entry.kind === 'question')
      .map(({ kind, ref, text }) => (kind === 'file' ? { kind, path: ref } : { kind, text })),
    sources: row.sources.map(({ kind, ref }) => ({ kind: kind === 'topic' ? 'chat' : kind, ref })),
  };
}

/**
 * @param {object} args
 * @param {string} args.userId
 * @param {string[]} args.voices
 * @param {Record<string, string>} args.labels the label of each voice
 * @param {number} [args.now]
 */
async function feedFor({ userId, voices, labels, asked, zone = 'UTC', now = Date.now() }) {
  const { rows, open } = await openMatters(userId, voices, asked);
  const written = (await db.getInitiativeCheck(userId))?.brief;
  /** The line and the notes are of the day they were written: once it ends where the person is, they wait for the next pass. */
  const stale = written && localTime(zone, written.at).day !== localTime(zone, now).day;
  const brief = written && stale ? { ...written, line: null, groups: [] } : written;
  const byKey = new Map(open.map((row) => [row.key, row]));
  const ordered = [
    ...(brief?.order ?? []).filter((key) => byKey.has(key)),
    ...open.map((row) => row.key).filter((key) => !brief?.order?.includes(key)),
  ];
  const listed = new Set();
  const shown = [];
  for (const key of ordered) {
    if (listed.has(key)) {
      continue;
    }
    /** What the pass said of a group is of all of it: with one gone, closed or no longer the person's, it is not said. */
    const group = brief?.groups?.find(
      (entry) => entry.keys.includes(key) && entry.keys.every((one) => byKey.has(one)),
    );
    const others = (group?.keys ?? []).filter((other) => other !== key && byKey.has(other));
    [key, ...others].forEach((one) => listed.add(one));
    const entry = entryOf(byKey.get(key), labels);
    const also = others.map((other) => entryOf(byKey.get(other), labels));
    shown.push({
      ...entry,
      state: [entry, ...also].some((one) => one.work.some((work) => work.kind === 'question'))
        ? 'blocking'
        : 'waiting',
      ...(also.length > 0 ? { note: group.note, also } : {}),
    });
  }
  /**
   * The line was written over every matter in the pass's order, so it goes with any of them the person may no longer see, and
   * with any it speaks of that is closed.
   */
  const held = new Set(rows.map((row) => row.key));
  const line = brief?.line;
  const said =
    line && line.keys.every((key) => byKey.has(key)) && brief.order.every((key) => held.has(key));
  return {
    /** `about` are the matters it speaks of, so the screen can say where it comes from. */
    line: said ? { text: line.text, about: line.keys } : null,
    rows: shown.slice(0, MAX_ROWS),
    checked: rows
      .filter(
        (row) => row.state === 'settled' && now - new Date(row.stateAt).getTime() < CHECKED_MS,
      )
      .map((row) => ({
        id: row.key,
        voice: row.voice,
        voiceLabel: labels[row.voice] ?? row.voice,
        title: row.title,
      })),
  };
}

module.exports = { ofRounds, openMatters, feedFor };
