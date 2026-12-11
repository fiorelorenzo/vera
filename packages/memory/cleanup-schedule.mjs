// LOR-873: when the memory cleanup (`cleanup.mjs`) runs on its own. The tenant's `memory.cleanup` block says how often (`daily`, `weekly`, `off`) and at which
// local time (`HH:MM`, in `locale.timezone`, else UTC); every field has a default, so a tenant that never names the block is cleaned weekly at 04:30.
//
// Pure functions over the clock: no timer lives here. The memory gate's process (`server.mjs`) asks `isDue` every few minutes and keeps, in the cleanup's
// state file, when the last scheduled run started. A run started by hand from the memory page is not a scheduled one and moves nothing here.

/** What a tenant without a `memory.cleanup` block gets. */
export const CLEANUP_DEFAULTS = Object.freeze({ schedule: "weekly", at: "04:30", staleExperienceDays: 180 });
export const CLEANUP_SCHEDULES = Object.freeze(["daily", "weekly", "off"]);
export const CLEANUP_AT = /^([01]\d|2[0-3]):[0-5]\d$/;

const DAY = 86_400_000;
/** A weekly run is due once the last one is a week old at the slot, less two hours, so a daylight-saving change between the two never skips a week. */
const WEEK_GAP = 7 * DAY - 2 * 3_600_000;

/** The tenant's cleanup settings with every default filled in, and the zone its time is read in. */
export function cleanupSettings(tenant) {
  const own = tenant?.memory?.cleanup ?? {};
  return {
    schedule: own.schedule ?? CLEANUP_DEFAULTS.schedule,
    at: own.at ?? CLEANUP_DEFAULTS.at,
    staleExperienceDays: own.staleExperienceDays ?? CLEANUP_DEFAULTS.staleExperienceDays,
    timezone: tenant?.locale?.timezone ?? "UTC",
  };
}

/** The wall-clock fields of `ms` in `timeZone`. */
function wallClock(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(ms);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** How far `timeZone` is ahead of UTC at `ms`, in milliseconds. */
function offsetAt(ms, timeZone) {
  const w = wallClock(ms, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant the wall clock of `timeZone` reads `hour:minute` on the calendar day `year-month-day` (a time a DST jump skips lands just after it). */
function instantOf({ year, month, day }, hour, minute, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall - offsetAt(wall, timeZone);
  guess = wall - offsetAt(guess, timeZone);
  return guess;
}

/** The most recent slot (`at` in `timeZone`) at or before `now`, as epoch milliseconds. */
export function lastSlot(now, at, timeZone) {
  const [hour, minute] = at.split(":").map(Number);
  const today = wallClock(now, timeZone);
  const slot = instantOf(today, hour, minute, timeZone);
  if (slot <= now) return slot;
  const yesterday = wallClock(now - DAY, timeZone);
  return instantOf(yesterday, hour, minute, timeZone);
}

/**
 * Whether a scheduled run is due at `now`, and the slot it stands for. `lastScheduled` is when the last scheduled run started (null before the first);
 * `since` is when the gate began watching, so a fresh install waits for its first slot instead of running the moment it starts.
 *
 * @returns {{ due: boolean, slot: number | null }}
 */
export function isDue({ settings, now, lastScheduled = null, since = now }) {
  if (settings.schedule === "off") return { due: false, slot: null };
  const slot = lastSlot(now, settings.at, settings.timezone);
  const reference = lastScheduled ?? since;
  if (reference >= slot) return { due: false, slot };
  if (settings.schedule === "weekly" && lastScheduled !== null && slot - lastScheduled < WEEK_GAP) return { due: false, slot };
  return { due: true, slot };
}

/** When the next scheduled run will start, as epoch milliseconds, or null when the schedule is off. */
export function nextRun({ settings, now, lastScheduled = null }) {
  if (settings.schedule === "off") return null;
  let candidate = lastSlot(now, settings.at, settings.timezone);
  // Step forward a day at a time from the last slot until one is after `now` and, weekly, far enough from the last run (eight steps at most).
  for (let i = 0; i < 9; i += 1) {
    const ahead = candidate > now;
    const farEnough = settings.schedule !== "weekly" || lastScheduled === null || candidate - lastScheduled >= WEEK_GAP;
    if (ahead && farEnough) return candidate;
    const w = wallClock(candidate + DAY + 3_600_000, settings.timezone);
    const [hour, minute] = settings.at.split(":").map(Number);
    candidate = instantOf(w, hour, minute, settings.timezone);
  }
  return candidate;
}
