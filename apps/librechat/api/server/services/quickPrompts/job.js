/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * The background job that writes each person's quick prompts, in the head's process beside the scheduler. It never runs
 * for a screen: the new chat screen reads one small document and calls no model.
 *
 * When a person's set is computed:
 *   - only for people with a conversation in the last 7 days (an idle account costs nothing);
 *   - once their last conversation has been quiet for 30 minutes, which is how "the day's last conversation ended" is told;
 *   - not before there is activity the last attempt had not seen;
 *   - at most once an hour per person, failed attempts included (a failed one is retried at the next slot);
 *   - not at all after the person cleared their suggestions;
 *   - and the model is called only when the digest's hash changed.
 *
 * What it writes is recorded as matters (`services/matters`): a refused or settled one stays out of the digest, and a
 * schedule that stopped waiting settles its matter.
 *
 * One tick looks at a bounded number of people, one after another, so a large installation spreads its calls over the ticks. The
 * claim of a person (`attemptedAt`, written before anything is read) is the only lock: two processes cannot both compute one person
 * inside an hour, and a person who cleared in between is never written.
 */
const { logger, CHAT_SOURCE, installationWork } = require('@librechat/data-schemas');
const { quickPromptsConfig } = require('./config');
const { buildDigest, digestCollections } = require('./digest');
const { computeSet, findingOf } = require('./compute');
const {
  openFindings,
  noteMatter,
  settleGone,
  clearMatters,
  clearChatMatters,
} = require('~/server/services/matters');
const { quickPromptsCollection } = require('./store');

const MINUTE_MS = 60 * 1000;
const QUIET_MS = 30 * MINUTE_MS;
const MIN_INTERVAL_MS = 60 * MINUTE_MS;
const ACTIVE_WINDOW_MS = 7 * 24 * 60 * MINUTE_MS;
const TICK_MS = 5 * MINUTE_MS;
const MAX_PEOPLE_PER_TICK = 5;
const MAX_CANDIDATES = 200;

/**
 * @param {object} deps
 * @param {() => ReturnType<typeof quickPromptsConfig>} [deps.getConfig]
 * @param {() => Promise<import('mongodb').Collection>} [deps.getCollection]
 * @param {() => ReturnType<typeof digestCollections>} [deps.getDb]
 * @param {(userId: string) => Promise<object | null>} deps.loadUser the person as a plain object (`_id`, `email`, `role`)
 * @param {(user: object) => Promise<{ voice: string, agentId: string } | null>} deps.rootVoiceOf the person's root voice
 * @param {{ listMemory: Function }} deps.sources
 * @param {(request: object, user: object) => Promise<{ text: string, usage?: object }>} deps.complete
 * @param {() => number} [deps.now]
 * @param {{ info: Function, warn: Function }} [deps.log]
 */
function createQuickPromptsJob({
  getConfig = quickPromptsConfig,
  getCollection = quickPromptsCollection,
  getDb = digestCollections,
  loadUser,
  engineOn = async () => false,
  rootVoiceOf,
  sources,
  complete,
  now = Date.now,
  log = logger,
}) {
  let timer = null;
  let running = false;

  /** The ids of the people with a conversation inside the active window, newest activity first, with that activity. */
  async function candidates(db, at) {
    const rows = await installationWork('timed-job', () =>
      db.conversations
        .aggregate([
          {
            $match: {
              updatedAt: { $gte: new Date(at - ACTIVE_WINDOW_MS) },
              isTemporary: { $ne: true },
            },
          },
          { $group: { _id: '$user', last: { $max: '$updatedAt' } } },
          { $sort: { last: -1 } },
          { $limit: MAX_CANDIDATES },
        ])
        .toArray(),
    );
    return rows
      .filter((row) => typeof row._id === 'string' && row._id !== '')
      .map((row) => ({ userId: row._id, last: new Date(row.last) }));
  }

  /** Takes the person's slot: false when somebody else holds it, they cleared, or an hour has not passed. */
  async function claim(collection, userId, at) {
    try {
      const result = await collection.updateOne(
        {
          user: userId,
          cleared: { $ne: true },
          $or: [
            { attemptedAt: { $exists: false } },
            { attemptedAt: { $lte: new Date(at - MIN_INTERVAL_MS) } },
          ],
        },
        { $set: { attemptedAt: new Date(at) } },
        { upsert: true },
      );
      return result.upsertedCount > 0 || result.modifiedCount > 0;
    } catch (error) {
      if (error?.code === 11000) {
        return false;
      }
      throw error;
    }
  }

  /** The items of a digest whose matter may still be proposed; an item that stands for no matter is kept. */
  async function openItems(userId, voice, items, at) {
    const findings = items.map((item) => findingOf(voice, item));
    const open = new Set(await openFindings(userId, findings.filter(Boolean), at));
    return items.filter((_item, index) => findings[index] == null || open.has(findings[index]));
  }

  /** Of the chats these matters rest on, the ones that are no longer there. */
  async function goneChats(userId, matters) {
    const chats = matters
      .flatMap((matter) => matter.sources)
      .filter((source) => source.kind === CHAT_SOURCE)
      .map((source) => source.ref);
    if (chats.length === 0) {
      return [];
    }
    const rows = await getDb()
      .conversations.find(
        { user: userId, conversationId: { $in: chats } },
        { projection: { conversationId: 1 } },
      )
      .toArray();
    const there = new Set(rows.map((row) => String(row.conversationId)));
    return chats.filter((chat) => !there.has(chat));
  }

  /**
   * Records what was written. A person who cleared their suggestions meanwhile keeps no matter, one whose account was
   * deleted meanwhile keeps neither the set nor a matter, and a chat deleted meanwhile keeps none of its own: all are looked
   * at after the writes, so none slips in between.
   */
  async function record(collection, userId, matters, at) {
    for (const matter of matters) {
      await noteMatter(userId, matter, at);
    }
    if ((await loadUser(userId)) == null) {
      await collection.deleteOne({ user: userId });
      await clearMatters(userId);
    } else if ((await collection.findOne({ user: userId }))?.cleared === true) {
      await clearMatters(userId);
    } else {
      const gone = await goneChats(userId, matters);
      if (gone.length > 0) {
        await clearChatMatters(userId, gone);
      }
    }
  }

  /** One person's pass; returns the outcome word the log carries. */
  async function runPerson(userId, last, config, at) {
    const collection = await getCollection();
    const existing = await collection.findOne({ user: userId });
    if (existing?.cleared === true) {
      return 'cleared';
    }
    if (at - last.getTime() < QUIET_MS) {
      return 'active';
    }
    if (
      existing?.coveredUntil != null &&
      new Date(existing.coveredUntil).getTime() >= last.getTime()
    ) {
      return 'nothing_new';
    }
    if (
      existing?.attemptedAt != null &&
      at - new Date(existing.attemptedAt).getTime() < MIN_INTERVAL_MS
    ) {
      return 'too_soon';
    }
    if (!(await claim(collection, userId, at))) {
      return 'not_claimed';
    }
    try {
      const user = await loadUser(userId);
      if (user == null) {
        /** The claim above may have made the document anew for a person who is gone. */
        await collection.deleteOne({ user: userId, cleared: { $ne: true } });
        return 'no_person';
      }
      /** Vera's rounds look for this person: nobody pays for the same thing twice. */
      if (await engineOn(user)) {
        return 'rounds_on';
      }
      const root = await rootVoiceOf(user);
      const voice = root?.voice ?? null;
      const digest = await buildDigest({
        user,
        rootAgentId: root?.agentId ?? null,
        now: at,
        max: config.max,
        model: config.model,
        db: getDb(),
        sources,
        warn: (message) => log.warn(`[quick-prompts] ${userId}: a source was skipped (${message})`),
        ...(voice != null ? { keep: (items) => openItems(userId, voice, items, at) } : {}),
      });
      if (voice != null && digest.waiting != null) {
        await settleGone(userId, voice, 'schedule', digest.waiting, at);
      }
      const result = await computeSet({
        user,
        digest,
        config,
        existing,
        coveredUntil: last,
        now: at,
        collection,
        voice,
        complete: (request) => complete(request, user),
      });
      /** The person may have been erased while the model wrote: nothing of the pass stays then. */
      if ((await loadUser(userId)) == null) {
        await collection.deleteOne({ user: userId });
        await clearMatters(userId);
        return 'no_person';
      }
      if (result.outcome === 'written') {
        await record(collection, userId, result.matters, at);
      }
      log.info(
        `[quick-prompts] ${userId}: ${result.outcome}, ${result.count} prompts` +
          (result.usage
            ? `, ${result.usage.promptTokens} in / ${result.usage.completionTokens} out tokens`
            : '') +
          (config.model ? `, model ${config.model}` : ''),
      );
      return result.outcome;
    } catch (error) {
      if (error?.code === 'no_account') {
        log.info(`[quick-prompts] ${userId}: skipped, no account given for the plan model`);
        return 'no_account';
      }
      // The old document stays; the claim above keeps the next try an hour away.
      log.warn(
        `[quick-prompts] ${userId}: refresh failed, ${error?.code ?? error?.name ?? 'error'}: ${error?.message ?? error}`,
      );
      return 'failed';
    }
  }

  /** One pass over the people who may be due. Resolves with the outcome per person (for the spec and the log). */
  async function tick() {
    const config = getConfig();
    // No model, no prompt to write: the tenant's fixed prompts still show, and nothing is read for anyone.
    if (config == null || config.model == null || running) {
      return [];
    }
    running = true;
    const outcomes = [];
    try {
      const at = now();
      let handled = 0;
      for (const { userId, last } of await candidates(getDb(), at)) {
        if (handled >= MAX_PEOPLE_PER_TICK) {
          break;
        }
        const outcome = await runPerson(userId, last, config, at);
        outcomes.push({ userId, outcome });
        if (
          ['written', 'unchanged', 'empty', 'failed', 'no_model', 'no_person'].includes(outcome)
        ) {
          handled += 1;
        }
      }
    } catch (error) {
      log.warn(`[quick-prompts] a pass failed: ${error?.message ?? error}`);
    } finally {
      running = false;
    }
    return outcomes;
  }

  function start() {
    const config = getConfig();
    if (timer != null || config == null) {
      return false;
    }
    if (config.model == null) {
      log.warn(
        '[quick-prompts] no model: set models.services.quickPrompts (or the title model) to have prompts written; the fixed ones still show',
      );
      return false;
    }
    timer = setInterval(() => void tick(), TICK_MS);
    timer.unref?.();
    return true;
  }

  function stop() {
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, tick };
}

module.exports = {
  QUIET_MS,
  MIN_INTERVAL_MS,
  ACTIVE_WINDOW_MS,
  TICK_MS,
  MAX_PEOPLE_PER_TICK,
  createQuickPromptsJob,
};
