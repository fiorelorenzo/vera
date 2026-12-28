/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, rule R2.
 *
 * What one person's apps may take of Vera: calls of one tool and of all of them in ten minutes, characters answered in the same
 * time and in one answer, calls in progress at once and the time of one. One app gets at most half of each total, so that it
 * cannot leave the others with nothing. They are counted on the record of the calls, so both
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
  /** The same for calls that write or send, which are fewer. */
  writeTool: 30,
  writes: 100,
  /** Characters answered to one person's apps in ten minutes, and in one answer. */
  total: 5_000_000,
  answer: 200_000,
  atOnce: 8,
  /** Of the calls, characters and places of a person, what one access may take. */
  share: 0.5,
  callMs: 45_000,
});
/** An hour of an access is unusual from this many calls on, and past this many times its busiest hour before. */
const UNUSUAL = Object.freeze({ floor: 100, times: 4, everyMs: 5 * 60 * 1000 });

const running = new Map();

function take(key) {
  running.set(key, (running.get(key) ?? 0) + 1);
  return () => {
    const left = running.get(key) - 1;
    if (left > 0) {
      running.set(key, left);
    } else {
      running.delete(key);
    }
  };
}

/**
 * Takes one of the places among the requests in progress, of the person's and of this access's share; answers what gives it back, or
 * null when none is left. Lists and calls have places of their own, so calls in progress never keep an app from seeing its tools.
 */
function enter(userId, grantId, kind) {
  const person = `${kind}:${userId}`;
  const ofAccess = `${person}:${grantId}`;
  if (
    (running.get(person) ?? 0) >= LIMITS.atOnce ||
    (running.get(ofAccess) ?? 0) >= LIMITS.atOnce * LIMITS.share
  ) {
    return null;
  }
  const leave = [take(person), take(ofAccess)];
  return () => leave.forEach((give) => give());
}

const AGAIN = 'Try again in a few minutes.';
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
/** The access that took the most of `field`: the one a limit is told about, whoever was refused. */
const most = (rows, field) => rows.reduce((top, row) => (row[field] > top[field] ? row : top))._id;

/**
 * The limit a call of `tool` through the access `grantId` would pass now: its words, the access to tell the person about, and the
 * function of the tool when it was called before. Null when there is room. Nothing is connected to for this.
 * `claim` is this call's own row: written and counted in one turn (`turn.js`), so every other row there is was ahead of it.
 */
async function reached(userId, grantId, tool, claim) {
  const rows = await callModel().aggregate([
    {
      $match: {
        userId,
        at: { $gte: new Date(Date.now() - WINDOW_MS) },
        ...(claim ? { _id: { $ne: claim } } : {}),
        outcome: { $in: ['ok', 'error', 'unknown'] },
      },
    },
    {
      $group: {
        _id: '$grantId',
        calls: { $sum: 1 },
        size: { $sum: '$size' },
        same: { $sum: { $cond: [{ $eq: ['$tool', tool] }, 1, 0] } },
        function: { $max: { $cond: [{ $eq: ['$tool', tool] }, '$function', null] } },
      },
    },
  ]);
  if (rows.length === 0) {
    return null;
  }
  const own = rows.find((row) => row._id === grantId) ?? { calls: 0, size: 0, same: 0 };
  const passed = [
    [own.same >= LIMITS.tool * LIMITS.share, 'Too many calls of this tool.', () => grantId],
    [sum(rows, 'same') >= LIMITS.tool, 'Too many calls of this tool.', () => most(rows, 'same')],
    [own.calls >= LIMITS.person * LIMITS.share, 'Too many calls.', () => grantId],
    [sum(rows, 'calls') >= LIMITS.person, 'Too many calls.', () => most(rows, 'calls')],
    [own.size >= LIMITS.total * LIMITS.share, 'Too much has been read.', () => grantId],
    [sum(rows, 'size') >= LIMITS.total, 'Too much has been read.', () => most(rows, 'size')],
  ].find(([over]) => over);
  if (!passed) {
    return null;
  }
  const known = rows.find((row) => row.function != null);
  return { words: `${passed[1]} ${AGAIN}`, by: passed[2](), function: known?.function ?? null };
}

/**
 * The limit one more write through the access `grantId` would pass now, or null: of one tool and of all that write or send, by the
 * person's apps together and by this access's share. Told to the person as the others are.
 */
async function reachedWriting(userId, grantId, tool, claim) {
  const rows = await callModel().aggregate([
    {
      $match: {
        userId,
        at: { $gte: new Date(Date.now() - WINDOW_MS) },
        ...(claim ? { _id: { $ne: claim } } : {}),
        outcome: { $in: ['ok', 'error', 'unknown'] },
        level: { $ne: null },
      },
    },
    {
      $group: {
        _id: '$grantId',
        calls: { $sum: 1 },
        same: { $sum: { $cond: [{ $eq: ['$tool', tool] }, 1, 0] } },
      },
    },
  ]);
  if (rows.length === 0) {
    return null;
  }
  const own = rows.find((row) => row._id === grantId) ?? { calls: 0, same: 0 };
  const passed = [
    [own.same >= LIMITS.writeTool * LIMITS.share, () => grantId],
    [sum(rows, 'same') >= LIMITS.writeTool, () => most(rows, 'same')],
    [own.calls >= LIMITS.writes * LIMITS.share, () => grantId],
    [sum(rows, 'calls') >= LIMITS.writes, () => most(rows, 'calls')],
  ].find(([over]) => over);
  return passed ? { words: `Too many changes. ${AGAIN}`, by: passed[1]() } : null;
}

/** Tells the person, at most once a day for this access, that it is using far more than it does. */
async function tellUnusual(grantId) {
  try {
    await access.notify(grantId, 'unusual', new Date(Date.now() - DAY_MS));
  } catch (error) {
    logger.warn(`[outside] an unusual use could not be told: ${error?.name}`);
  }
}

/** Until when each access was last looked at: a call in a loop does not count the history again and again. */
const looked = new Map();

/** Looks at the last hour of an access against its busiest hour of the two weeks before. */
async function watchUse(userId, grantId) {
  const due = looked.get(grantId) ?? 0;
  if (Date.now() < due) {
    return;
  }
  looked.set(grantId, Date.now() + UNUSUAL.everyMs);
  try {
    /* Told today already: there is nothing left to look for. */
    if (await access.toldSince(grantId, 'unusual', new Date(Date.now() - DAY_MS))) {
      return;
    }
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

module.exports = {
  LIMITS,
  UNUSUAL,
  enter,
  reached,
  reachedWriting,
  tellUnusual,
  watchUse,
};
