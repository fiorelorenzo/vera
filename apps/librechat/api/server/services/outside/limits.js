/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, rule R2.
 *
 * What one person's apps may take of Vera: calls of one tool and of all of them in ten minutes, characters answered in the same
 * time and in one answer, calls in progress at once and the time of one. They are counted on the record of the calls, so both
 * heads of an update count the same and a restart forgets nothing; what is in progress is this head's own. A limit reached, and a
 * use far past what an access ever did, are told to the person once a day.
 */
const { logger } = require('@librechat/data-schemas');
const { callModel } = require('./calls');
const access = require('./access');

const WINDOW_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_MS = 14 * DAY_MS;
const LIMITS = Object.freeze({
  /** Calls of one tool, and of all of them, by one person's apps together in ten minutes. */
  tool: 100,
  person: 600,
  /** Characters answered to one person's apps in ten minutes, and in one answer. */
  total: 5_000_000,
  answer: 200_000,
  atOnce: 8,
  callMs: 45_000,
});
/** An hour of an access is unusual from this many calls on, and past this many times its busiest hour before. */
const UNUSUAL = Object.freeze({ floor: 100, times: 4 });

const running = new Map();

/** Takes one of the person's places among the requests in progress; answers what gives it back, or null when all are taken. */
function enter(userId) {
  const taken = running.get(userId) ?? 0;
  if (taken >= LIMITS.atOnce) {
    return null;
  }
  running.set(userId, taken + 1);
  return () => {
    const left = running.get(userId) - 1;
    if (left > 0) {
      running.set(userId, left);
    } else {
      running.delete(userId);
    }
  };
}

/** The words for the limit a call of `tool` would pass now, or null when there is room. */
async function reached(userId, tool) {
  const [used] = await callModel().aggregate([
    {
      $match: {
        userId,
        at: { $gte: new Date(Date.now() - WINDOW_MS) },
        outcome: { $in: ['ok', 'error'] },
      },
    },
    {
      $group: {
        _id: null,
        calls: { $sum: 1 },
        size: { $sum: '$size' },
        same: { $sum: { $cond: [{ $eq: ['$tool', tool] }, 1, 0] } },
      },
    },
  ]);
  if (!used) {
    return null;
  }
  if (used.same >= LIMITS.tool) {
    return 'Too many calls of this tool. Try again in a few minutes.';
  }
  if (used.calls >= LIMITS.person) {
    return 'Too many calls. Try again in a few minutes.';
  }
  return used.size >= LIMITS.total ? 'Too much has been read. Try again in a few minutes.' : null;
}

/** Tells the person, at most once a day for this access, that it is using far more than it does. */
async function tellUnusual(grantId) {
  try {
    await access.notify(grantId, 'unusual', new Date(Date.now() - DAY_MS));
  } catch (error) {
    logger.warn(`[outside] an unusual use could not be told: ${error?.name}`);
  }
}

/** Looks at the last hour of an access against its busiest hour of the two weeks before. */
async function watchUse(userId, grantId) {
  try {
    const hourAgo = Date.now() - HOUR_MS;
    const now = await callModel().countDocuments({
      userId,
      at: { $gte: new Date(hourAgo) },
      grantId,
    });
    if (now < UNUSUAL.floor) {
      return;
    }
    const [busiest] = await callModel().aggregate([
      {
        $match: {
          userId,
          at: { $gte: new Date(hourAgo - HISTORY_MS), $lt: new Date(hourAgo) },
          grantId,
        },
      },
      {
        $group: { _id: { $floor: { $divide: [{ $toLong: '$at' }, HOUR_MS] } }, calls: { $sum: 1 } },
      },
      { $sort: { calls: -1 } },
      { $limit: 1 },
    ]);
    if (now > UNUSUAL.times * (busiest?.calls ?? 0)) {
      await tellUnusual(grantId);
    }
  } catch (error) {
    logger.warn(`[outside] the use of an access could not be looked at: ${error?.name}`);
  }
}

module.exports = { LIMITS, UNUSUAL, enter, reached, tellUnusual, watchUse };
