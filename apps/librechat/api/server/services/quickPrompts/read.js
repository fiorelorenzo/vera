/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Quick prompts").
 *
 * What the new chat screen is shown (LOR-762), from the person's one document and the tenant's fixed prompts:
 *
 *   - a person who cleared their suggestions sees none;
 *   - a set is shown up to 7 days after it was computed (a quiet person's last set is still right) and dropped after, with no marker
 *     at any age: the screen is the same whether it is a minute or six days old;
 *   - a prompt about a run that is no longer open, or a schedule that is gone or stopped, is left out, from a cheap check on its id
 *     when the screen reads, not by waiting for the next job;
 *   - a follow-up whose conversation is gone, or moved on after the set was written (the person already took it further), is left
 *     out the same way (LOR-973);
 *   - a prompt of a kind this version does not draw (a set written before LOR-973) is left out until the job writes the next one;
 *   - never more than the setting's maximum, even if the setting was lowered after the set was written;
 *   - a person with no conversation at all sees the tenant's fixed prompts (`quickPrompts.fallback`); a person with history and no set
 *     yet sees none, because a fixed prompt would read as a menu to someone who has a past.
 *
 * It reads one document and, for a set that names runs, asks dispatch for the person's own open runs, with a short bound: an
 * unanswering dispatch never delays the screen, the prompt stays.
 */
const mongoose = require('mongoose');
const { SOURCES } = require('./compute');

const DAY_MS = 24 * 60 * 60 * 1000;
/** A set older than this is dropped (`HARD_LIMIT` of the brief); between 24 hours and this it is still shown, unmarked. */
const HARD_LIMIT_MS = 7 * DAY_MS;
const RUN_CHECK_TIMEOUT_MS = 1500;
const LIVE_RUN_STATES = new Set(['starting', 'running']);
const KNOWN_SOURCES = new Set(Object.values(SOURCES));

/** What the screen is given of a prompt: its words, its kind, where it comes from, and the conversation a follow-up continues. */
const shownOf = ({ text, source, kind, ref, origin }) => ({
  text,
  source,
  ...(origin ? { origin } : {}),
  ...(kind === 'topic' && ref != null ? { conversationId: ref } : {}),
});

const within = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref?.()),
  ]);

/** The prompts of `set` that still point at something, or all of them when the check cannot be made. */
async function stillAbout(set, user, computedAt, { listRuns, schedules, conversations }) {
  const runs = set.filter((prompt) => prompt.kind === 'run');
  const scheduled = set.filter((prompt) => prompt.kind === 'schedule');
  let openRuns = null;
  if (runs.length > 0) {
    try {
      const listed = await within(listRuns(user), RUN_CHECK_TIMEOUT_MS);
      openRuns = new Set(
        (Array.isArray(listed) ? listed : [])
          .filter((run) => run?.waitingOn != null || LIVE_RUN_STATES.has(String(run?.state)))
          .map((run) => String(run.identifier).toLowerCase()),
      );
    } catch {
      openRuns = null;
    }
  }
  let liveSchedules = null;
  if (scheduled.length > 0 && mongoose.isValidObjectId(String(user._id ?? user.id))) {
    try {
      const rows = await schedules
        .find(
          {
            user: new mongoose.Types.ObjectId(String(user._id ?? user.id)),
            id: { $in: scheduled.map((prompt) => prompt.ref) },
            erased: { $ne: true },
            deleting: { $ne: true },
          },
          { projection: { id: 1 } },
        )
        .toArray();
      liveSchedules = new Set(rows.map((row) => row.id));
    } catch {
      liveSchedules = null;
    }
  }
  const followups = set.filter((prompt) => prompt.kind === 'topic' && prompt.ref != null);
  let still = null;
  if (followups.length > 0) {
    try {
      const rows = await conversations
        .find(
          {
            user: String(user._id ?? user.id),
            conversationId: { $in: followups.map((prompt) => prompt.ref) },
          },
          { projection: { conversationId: 1, updatedAt: 1 } },
        )
        .toArray();
      still = new Set(
        rows
          .filter((row) => new Date(row.updatedAt).getTime() <= computedAt)
          .map((row) => String(row.conversationId)),
      );
    } catch {
      still = null;
    }
  }
  return set.filter((prompt) => {
    if (prompt.kind === 'topic' && prompt.ref != null && still != null) {
      return still.has(prompt.ref);
    }
    if (prompt.kind === 'run' && openRuns != null) {
      return openRuns.has(String(prompt.ref).toLowerCase());
    }
    if (prompt.kind === 'schedule' && liveSchedules != null) {
      return liveSchedules.has(prompt.ref);
    }
    return true;
  });
}

/**
 * @param {object} args
 * @param {{ _id?: unknown, id?: string }} args.user the signed-in person
 * @param {{ max: number, fallback: string[] }} args.config
 * @param {number} args.now
 * @param {{ getSet: Function, hasHistory: Function, listRuns: Function, schedules: import('mongodb').Collection, conversations: import('mongodb').Collection }} args.deps
 * @returns {Promise<{ prompts: Array<{ text: string, source: string | null, origin?: string, conversationId?: string }>, origin: 'person' | 'tenant' }>}
 */
async function promptsFor({ user, config, now, deps }) {
  const userId = String(user.id ?? user._id);
  const doc = await deps.getSet(userId);
  if (doc?.cleared === true) {
    return { prompts: [], origin: 'person' };
  }
  if (doc != null) {
    const age = doc.computedAt == null ? Infinity : now - new Date(doc.computedAt).getTime();
    if (age > HARD_LIMIT_MS || !Array.isArray(doc.prompts)) {
      return { prompts: [], origin: 'person' };
    }
    const drawn = doc.prompts.filter((prompt) => KNOWN_SOURCES.has(prompt?.source));
    const kept = await stillAbout(drawn, user, new Date(doc.computedAt).getTime(), deps);
    return { prompts: kept.slice(0, config.max).map(shownOf), origin: 'person' };
  }
  if (config.fallback.length > 0 && !(await deps.hasHistory(userId))) {
    return {
      prompts: config.fallback.slice(0, config.max).map((text) => ({ text, source: null })),
      origin: 'tenant',
    };
  }
  return { prompts: [], origin: 'person' };
}

module.exports = { HARD_LIMIT_MS, promptsFor };
