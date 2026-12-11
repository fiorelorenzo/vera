import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSchedule, delayUntilNext, TIMER_SCHEDULES } from "./schedule.mjs";

const at = (iso) => new Date(iso); // local time, no zone suffix

test("every: the first run waits `first`, later runs wait `every`", () => {
  const s = { every: 600, first: 120 };
  assert.equal(delayUntilNext(s, { now: at("2026-10-19T10:00:00"), firstRun: true }), 120_000);
  assert.equal(delayUntilNext(s, { now: at("2026-10-19T10:00:00"), firstRun: false }), 600_000);
  assert.equal(delayUntilNext({ every: 30 }, { now: new Date(), firstRun: true }), 30_000, "no `first` means one period");
});

test("daily: before the time it is today, after it is tomorrow, and exactly at it is tomorrow", () => {
  const s = { at: "03:17" };
  assert.equal(delayUntilNext(s, { now: at("2026-10-19T03:00:00"), firstRun: true }), 17 * 60_000);
  assert.equal(delayUntilNext(s, { now: at("2026-10-19T03:17:00"), firstRun: false }), 24 * 3600_000);
  assert.equal(delayUntilNext(s, { now: at("2026-10-19T04:17:00"), firstRun: false }), 23 * 3600_000);
});

test("weekly: Monday 07:00 from a Monday morning, a Monday afternoon and a Friday", () => {
  const s = { at: "07:00", weekday: 1 };
  // 2026-07-06 is a Monday, and the week has no daylight-saving change in any zone, so wall-clock arithmetic is exact.
  assert.equal(at("2026-07-06T00:00:00").getDay(), 1);
  assert.equal(delayUntilNext(s, { now: at("2026-07-06T06:00:00"), firstRun: true }), 3600_000);
  assert.equal(delayUntilNext(s, { now: at("2026-07-06T08:00:00"), firstRun: true }), (7 * 24 - 1) * 3600_000);
  assert.equal(delayUntilNext(s, { now: at("2026-07-10T07:00:00"), firstRun: true }), 3 * 24 * 3600_000);
  assert.equal(delayUntilNext(s, { now: at("2026-07-12T07:00:00"), firstRun: true }), 24 * 3600_000, "Sunday to Monday");
});

test("a malformed schedule is refused, naming the field", () => {
  assert.throws(() => checkSchedule({ every: 0 }), /every/);
  assert.throws(() => checkSchedule({ every: 5, first: -1 }), /first/);
  assert.throws(() => checkSchedule({ at: "24:00" }), /HH:MM/);
  assert.throws(() => checkSchedule({ at: "7:00" }), /HH:MM/);
  assert.throws(() => checkSchedule({ at: "07:00", weekday: 7 }), /weekday/);
});

test("every timer unit has a valid schedule", () => {
  for (const [name, schedule] of Object.entries(TIMER_SCHEDULES)) assert.doesNotThrow(() => checkSchedule(schedule), name);
});
