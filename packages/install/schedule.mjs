// The systemd timers of a devbox (`OnBootSec`/`OnUnitActiveSec`, `OnCalendar=*-*-* HH:MM`,
// `OnCalendar=Mon *-*-* HH:MM`), as data a container can run without systemd: the compose profile's
// `run-service.mjs` loops over a schedule and runs the job's command at each tick (LOR-641).
//
//   { every: 600, first: 120 }       run `first` seconds after start, then every `every` seconds after the
//                                    previous run ENDED (OnUnitActiveSec counts from the unit's last activation)
//   { at: "03:17" }                  every day at 03:17, the container's local time
//   { at: "07:00", weekday: 1 }      every Monday at 07:00 (0 is Sunday)
//
// `Persistent=true` of the calendar timers (a run missed while the box was off happens at the next
// boot) is not reproduced: a container that was down has no record of the miss, and the next run is the right time for it.

/** @typedef {{ every: number, first?: number } | { at: string, weekday?: number }} Schedule */

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Throws on a malformed schedule; returns it unchanged otherwise. */
export function checkSchedule(schedule) {
  if ("every" in schedule) {
    if (!Number.isInteger(schedule.every) || schedule.every < 1) throw new Error(`schedule: every must be a positive whole number of seconds, got ${schedule.every}`);
    if (schedule.first !== undefined && (!Number.isInteger(schedule.first) || schedule.first < 0)) throw new Error(`schedule: first must be a whole number of seconds, got ${schedule.first}`);
    return schedule;
  }
  if (typeof schedule.at !== "string" || !HHMM.test(schedule.at)) throw new Error(`schedule: at must be HH:MM (24 hours), got ${JSON.stringify(schedule.at)}`);
  if (schedule.weekday !== undefined && !(Number.isInteger(schedule.weekday) && schedule.weekday >= 0 && schedule.weekday <= 6)) throw new Error(`schedule: weekday is 0 (Sunday) to 6, got ${schedule.weekday}`);
  return schedule;
}

/**
 * Milliseconds to wait before the next run.
 *
 * @param {Schedule} schedule
 * @param {{ now: Date, firstRun: boolean }} state - `firstRun`: no run has started yet in this process.
 * @returns {number}
 */
export function delayUntilNext(schedule, { now, firstRun }) {
  checkSchedule(schedule);
  if ("every" in schedule) return (firstRun ? (schedule.first ?? schedule.every) : schedule.every) * 1000;
  const [h, m] = schedule.at.split(":").map(Number);
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  if (schedule.weekday !== undefined) {
    next.setDate(next.getDate() + ((schedule.weekday - next.getDay() + 7) % 7));
  }
  // At or before this very moment: the slot has passed (or is being served right now), take the next one.
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + (schedule.weekday !== undefined ? 7 : 1));
  return next.getTime() - now.getTime();
}

/** The schedules of the timer units, one place, so the unit templates and the container agree (`service-spec.test.mjs` reads both). */
export const TIMER_SCHEDULES = {
  "budget-guard": { every: 600, first: 120 },
  // LOR-784: the reaper's hourly pass (a run's own end already reaps its worktree; this is the retry).
  reap: { every: 3600, first: 300 },
  // LOR-783: the installation's own check, once a minute; a break is told after two checks in a row fail.
  "self-monitor": { every: 60, first: 60 },
};
