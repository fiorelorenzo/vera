/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Matters").
 *
 * A record of everything Vera noticed for a person, so a refused or settled matter does not come back as new. The collection
 * and its queries are `createMatterMethods` of data-schemas; this file is the lifecycle.
 *
 * A finding is `{ voice, sources: [{ kind, ref, version? }] }`. A chat is a source of kind `topic` (`CHAT_SOURCE`), by its
 * conversation id: a matter resting on nothing else is removed with the chat (`deleteConvos`). Its identity is the voice and the sources' `kind` and `ref`, so
 * the same matter found twice is one record. `version` is what a source says that would change the matter (where a chat
 * stands, a schedule's state); a source with none says nothing about change. Only hashes of it are kept.
 *
 *   open, shown   proposable
 *   used, refused, settled   not proposed again while the sources say the same; a different version reopens it
 *   put_off       not proposed until `returnAt`, then proposable
 *
 * What the person themselves answered (done, not interested, not now) also holds for a finding that only shares a source with
 * it (`unansweredFindings`): one more mail cited, or a comment on the same card, does not make it news.
 *
 * A matter settled with `recurs` (a schedule that stopped waiting) ended its occasion: the next finding reopens it whatever
 * it says. A record is removed 90 days after it was last found or acted on (or returns), when the person clears their
 * suggestions, and with their account. A matter's text is personal data: nothing of it is logged.
 */
const { createHash } = require('node:crypto');
const db = require('~/models');

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const TITLE_CHARS = 300;
const CLOSED_STATES = new Set(['used', 'refused', 'settled']);
/** The states only the person puts a matter in: done, not interested, not now. */
const ANSWERED_STATES = new Set(['used', 'refused', 'put_off']);

const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The sources of a finding as `[kind, ref, version]`, sorted, one per `kind` and `ref`. */
function sortedSources(sources) {
  const unique = new Map();
  for (const { kind, ref, version } of sources) {
    if (!kind || !ref) {
      throw new Error('matters: a source needs a kind and a ref');
    }
    unique.set(JSON.stringify([kind, ref]), [String(kind), String(ref), version ?? null]);
  }
  if (unique.size === 0) {
    throw new Error('matters: a matter rests on at least one source');
  }
  return [...unique.keys()].sort().map((id) => unique.get(id));
}

/** The identity of a matter. */
function matterKey(voice, sources) {
  if (!voice) {
    throw new Error('matters: an agent is required');
  }
  return hashOf([voice, sortedSources(sources).map(([kind, ref]) => [kind, ref])]);
}

/** What the sources say, or null when none of them says anything. */
function fingerprintOf(sources) {
  const sorted = sortedSources(sources);
  return sorted.some(([, , version]) => version != null) ? hashOf(sorted) : null;
}

const changed = (standing, fingerprint) =>
  fingerprint != null && standing.fingerprint != null && standing.fingerprint !== fingerprint;

/** Whether a matter standing so is kept from being proposed at `now`. */
function isClosed(standing, now) {
  if (standing.over) {
    return false;
  }
  if (standing.state === 'put_off') {
    return new Date(standing.returnAt).getTime() > now;
  }
  return CLOSED_STATES.has(standing.state);
}

/** Whether the person answered this matter and it has not returned since. */
const isAnswered = (matter, now = Date.now()) =>
  ANSWERED_STATES.has(matter.state) && isClosed(matter, now);

async function standingsOf(userId, keys) {
  const rows = await db.getMatterStandings(userId, keys);
  return new Map(rows.map((row) => [row.key, row]));
}

/**
 * The findings that may be proposed: new ones, open ones, returned ones and those whose sources changed since they were closed.
 * A matter found again is kept, a refused one too: its removal is put off from `now`.
 */
async function openFindings(userId, findings, now = Date.now()) {
  const keys = findings.map((finding) => matterKey(finding.voice, finding.sources));
  const standings = await standingsOf(userId, keys);
  if (standings.size > 0) {
    await db.extendMatters(userId, [...standings.keys()], new Date(now + RETENTION_MS));
  }
  return findings.filter((finding, index) => {
    const standing = standings.get(keys[index]);
    if (standing == null || !isClosed(standing, now)) {
      return true;
    }
    return standing.state !== 'put_off' && changed(standing, fingerprintOf(finding.sources));
  });
}

/**
 * The findings of one voice that are not something the person already answered: one that shares a source with an answered
 * matter is left out, unless it says what makes it another thing (`unlikeClosed`) or is recorded and open already, having said
 * so once. An answered matter found again is kept.
 */
async function unansweredFindings(userId, voice, findings, now = Date.now()) {
  const rows = await db.getVoiceMatters(userId, voice);
  const answered = rows.filter((row) => isAnswered(row, now));
  const open = new Set(rows.filter((row) => !isClosed(row, now)).map((row) => row.key));
  const idOf = ({ kind, ref }) => JSON.stringify([kind, ref]);
  const found = new Set();
  const left = findings.filter((finding) => {
    const ids = new Set(finding.sources.map(idOf));
    const same = answered.filter((row) => row.sources.some((source) => ids.has(idOf(source))));
    same.forEach((row) => found.add(row.key));
    return (
      same.length === 0 ||
      Boolean(finding.unlikeClosed) ||
      open.has(matterKey(voice, finding.sources))
    );
  });
  if (found.size > 0) {
    await db.extendMatters(userId, [...found], new Date(now + RETENTION_MS));
  }
  return left;
}

/** Of the matters under `keys`, the ones that are not to be shown at `now`. */
async function closedKeys(userId, keys, now = Date.now()) {
  const standings = await standingsOf(userId, keys);
  return new Set([...standings.values()].filter((s) => isClosed(s, now)).map((s) => s.key));
}

/**
 * Records a finding: a new open matter, or the one already there brought up to date. A material change drops what was
 * prepared and reopens the matter, unless it is put off, which only its return time does.
 * @param {string} userId
 * @param {{ voice: string, sources: object[], title: string, deadline?: Date, prepared?: object[] }} finding
 * @returns {Promise<string>} the matter's key
 */
async function noteMatter(userId, { voice, sources, title, deadline, prepared }, now = Date.now()) {
  const key = matterKey(voice, sources);
  const fingerprint = fingerprintOf(sources);
  const standing = (await standingsOf(userId, [key])).get(key);
  const fresh = standing != null && (standing.over === true || changed(standing, fingerprint));
  const reopen = fresh && (standing.over === true || standing.state !== 'put_off');
  const returns = !reopen && standing?.returnAt ? new Date(standing.returnAt).getTime() : 0;
  const stamp = new Date(now);
  const unset = {};
  if (fresh) {
    unset.over = '';
    if (deadline == null) {
      unset.deadline = '';
    }
    if (prepared == null) {
      unset.prepared = '';
    }
  }
  if (reopen) {
    unset.returnAt = '';
  }
  await db.saveMatter(userId, key, {
    set: {
      title: String(title).slice(0, TITLE_CHARS),
      sources: sortedSources(sources).map(([kind, ref]) => ({ kind, ref })),
      expiresAt: new Date(Math.max(now, returns) + RETENTION_MS),
      ...(fingerprint != null ? { fingerprint } : {}),
      ...(deadline != null ? { deadline } : {}),
      ...(prepared != null ? { prepared } : {}),
      ...(reopen ? { state: 'open', stateAt: stamp } : {}),
    },
    unset,
    insert: { voice, ...(reopen ? {} : { state: 'open', stateAt: stamp }) },
  });
  return key;
}

/**
 * Moves a matter of the person's to `state`. `put_off` needs `returnAt`; `shown` only marks a matter that may be proposed.
 * @param {string} userId
 * @param {string} key
 * @param {'open' | 'shown' | 'used' | 'put_off' | 'refused' | 'settled'} state
 * @param {{ returnAt?: Date, recurs?: boolean }} [options] `recurs` (with `settled`): its occasion ended
 * @returns {Promise<boolean>} false when there is nothing to move
 */
async function setMatterState(userId, key, state, { returnAt, recurs } = {}, now = Date.now()) {
  if (state === 'put_off' && !(returnAt instanceof Date)) {
    throw new Error('matters: putting a matter off needs its return time');
  }
  if (state === 'shown') {
    const standing = (await standingsOf(userId, [key])).get(key);
    if (standing == null || isClosed(standing, now)) {
      return false;
    }
  }
  const putOff = state === 'put_off';
  const over = state === 'settled' && recurs === true;
  return db.updateMatter(userId, key, {
    set: {
      state,
      stateAt: new Date(now),
      expiresAt: new Date(Math.max(now, putOff ? returnAt.getTime() : now) + RETENTION_MS),
      ...(putOff ? { returnAt } : {}),
      ...(over ? { over: true } : {}),
    },
    unset: { ...(putOff ? {} : { returnAt: '' }), ...(over ? {} : { over: '' }) },
  });
}

/**
 * What the person says of a matter. One already refused, used or settled stays so: a list read earlier, on another device say,
 * reopens nothing.
 * @returns {Promise<boolean>} false when the person has no such matter
 */
async function answerMatter(userId, key, state, options, now = Date.now()) {
  const standing = (await standingsOf(userId, [key])).get(key);
  if (['refused', 'used', 'settled'].includes(standing?.state)) {
    return true;
  }
  return setMatterState(userId, key, state, options, now);
}

/**
 * The `<kind>|<ref>` of the items of a shared box that another of its voices has a matter on and `voice` has not: two clients'
 * `PROJ-1` on two accounts are two things. Compared in code only: no word of another voice's matter leaves it, and no round is
 * given it.
 * @param {Record<string, string[]>} shared by kind of source, the other voices that read the same box
 */
async function otherVoicesSources(userId, voice, shared) {
  if (Object.keys(shared).length === 0) {
    return new Set();
  }
  const own = new Set();
  const theirs = [];
  for (const row of await db.getPersonMatters(userId)) {
    for (const { kind, ref } of row.sources) {
      if (row.voice === voice) {
        own.add(`${kind}|${ref}`);
      } else if (shared[kind]?.includes(row.voice)) {
        theirs.push(`${kind}|${ref}`);
      }
    }
  }
  return new Set(theirs.filter((key) => !own.has(key)));
}

/**
 * Settles the voice's matters that rest only on sources of `kind` of which none is among `waiting`: what they waited on is
 * done, and the next time it waits it is a new matter.
 */
async function settleGone(userId, voice, kind, waiting, now = Date.now()) {
  const live = new Set(waiting);
  const matters = await db.getVoiceMatters(userId, voice);
  for (const matter of matters) {
    const gone = matter.sources.every((source) => source.kind === kind && !live.has(source.ref));
    if (gone && !matter.over) {
      await setMatterState(userId, matter.key, 'settled', { recurs: true }, now);
    }
  }
}

/** Whether what `sources` say now is what they said when the matter was last found. */
const sameAsFound = (matter, sources) =>
  matter.over !== true && !changed(matter, fingerprintOf(sources));

/** Every matter of one voice of the person, as recorded. */
const voiceMatters = (userId, voice) => db.getVoiceMatters(userId, voice);

/** Replaces what was prepared for a matter the person has. */
const prepareMatter = (userId, key, prepared) =>
  db.updateMatter(userId, key, { set: { prepared } });

/** Removes the person's matters that rest on one of these chats and nothing else: for chats that are gone. */
const clearChatMatters = (userId, conversationIds) => db.deleteChatMatters(userId, conversationIds);

/** Removes every matter of the person. */
const clearMatters = (userId) => db.deleteMattersByUser(userId);

module.exports = {
  RETENTION_MS,
  matterKey,
  isAnswered,
  unansweredFindings,
  openFindings,
  closedKeys,
  noteMatter,
  answerMatter,
  otherVoicesSources,
  setMatterState,
  settleGone,
  sameAsFound,
  voiceMatters,
  prepareMatter,
  clearMatters,
  clearChatMatters,
};
