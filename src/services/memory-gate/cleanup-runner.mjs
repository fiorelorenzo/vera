// Who runs the memory cleanup (`cleanup.mjs`) and when. The memory gate's process (`server.mjs`) creates one runner; the gate's
// `/cleanup/<bank>` route (`gate.mjs`, the head's key only) asks it for a bank's status and starts a run by hand, and a timer asks it every few
// minutes whether the schedule (`cleanup-schedule.mjs`) is due, then cleans every bank Hindsight holds, one after the other.
//
// The tenant file is read again on every tick, so a schedule changed in Settings applies without restarting anything; a file that does not load
// keeps the last one that did. One run per bank at a time: a second start while one runs is refused, never queued, and so is a start by hand
// within `COOLDOWN_MS` of the bank's last run, since every run lists the whole archive.
import { cleanBank, listBanks, readState, writeState } from "./cleanup.mjs";
import { cleanupSettings, isDue, nextRun } from "./cleanup-schedule.mjs";
import { createThemeStore } from "./themes.mjs";
import { createConflictStore } from "./conflicts.mjs";
import { groupBank } from "../../tenant/memory-bank.mjs";
import { join } from "node:path";

/** How often the timer looks at the schedule. */
export const TICK_MS = 5 * 60_000;
/** How soon after a bank's last run a run by hand may start again. */
export const COOLDOWN_MS = 10 * 60_000;

/**
 * `modelFor(tenant, bank)` is the model of the archive for the merge, conflict and theme steps (`server.mjs`: the person's own on theirs, `memory-model.mjs` on the
 * installation's): `{ call }`, or `{ reason }` when it cannot be called, in which case a run does everything else and says why once in the log. With `resetsAt` (the
 * person's plan is above its window), the bank is run again after that moment, whatever the schedule. It is asked again on every run, so a model changed in Settings
 * applies to the next one.
 *
 * `library` is the gate's client of the skills service (`library-client.mjs`), null where the installation has no skills service: the memories are then not compared with rules and skills.
 *
 * @param {{ hindsightUrl: string, hindsightKey: string, dir: string, loadTenant: () => object, modelFor?: (tenant: object, bank: string) => { call?: Function, reason?: string, resetsAt?: string | null } | Promise<{ call?: Function, reason?: string, resetsAt?: string | null }>, library?: object|null, now?: () => number, log?: (entry: object) => void }} options
 */
export function createCleanupRunner({ hindsightUrl, hindsightKey, dir, loadTenant, modelFor = () => ({ reason: "no memory model is wired" }), library = null, marks = null, now = Date.now, log = () => {}, gone = () => false }) {
  const said = new Set();
  const since = now();
  /** bank -> the promise of its run in progress. */
  const running = new Map();
  let tenant = loadTenant();
  /** The catalogues of themes, one file pair per bank (`themes.mjs`); the gate serves them to the head. */
  const themes = createThemeStore(join(dir, "themes"));
  /** The conflict records and the memories the person confirmed, one file pair per bank (`conflicts.mjs`). */
  const conflicts = createConflictStore(join(dir, "conflicts"));
  let timer = null;
  let scheduled = null;

  const settings = () => {
    try {
      tenant = loadTenant();
    } catch (err) {
      log({ level: "warn", msg: "memory cleanup: the tenant file did not load, the last one that did is used", error: err.message });
    }
    return cleanupSettings(tenant);
  };

  async function runOne(bank, trigger) {
    const own = settings();
    let model;
    try {
      model = await modelFor(tenant, bank);
    } catch (err) {
      model = { reason: err.message };
    }
    if (!model.call && !said.has(model.reason)) {
      said.add(model.reason);
      log({ level: "warn", msg: "memory cleanup: memories are not merged and themes are not kept", reason: model.reason });
    }
    const report = await cleanBank({ hindsightUrl, hindsightKey, bank, trigger, staleExperienceDays: own.staleExperienceDays, callModel: model.call ?? null, themes, conflicts, library, group: groupBank(tenant) === bank, now, log }).catch((err) => ({
      bank, trigger, startedAt: new Date(now()).toISOString(), finishedAt: new Date(now()).toISOString(), outcome: "failed", counts: {}, remaining: 0, errors: [err.message],
    }));
    // The run invalidates and retains beside the gate: the map is told here.
    marks?.touch(bank);
    // Read again before writing: a run of another bank, or the schedule, may have written meanwhile. Only this run touches this bank's entry.
    const latest = readState(dir);
    // Held for the window: the steps the model does are owed, and run after the reset.
    latest.banks[bank] = { last: report, ...(model.resetsAt ? { owed: model.resetsAt } : {}) };
    writeState(dir, latest);
    log({ level: report.outcome === "done" ? "info" : "warn", msg: "memory cleanup finished", bank, trigger, outcome: report.outcome, counts: report.counts, remaining: report.remaining, errors: report.errors });
    return report;
  }

  /**
   * Starts a run of `bank` and resolves at once, the run going on in the background: `started`, or why not (`running`, or `recent` for a start by
   * hand within `COOLDOWN_MS` of the bank's last run).
   */
  function start(bank, trigger = "manual") {
    if (gone(bank)) return "recent";
    if (running.has(bank)) return "running";
    const finished = Date.parse(readState(dir).banks[bank]?.last?.finishedAt ?? "");
    if (trigger === "manual" && Number.isFinite(finished) && now() - finished < COOLDOWN_MS) return "recent";
    const run = runOne(bank, trigger).finally(() => running.delete(bank));
    running.set(bank, run);
    run.catch(() => {});
    return "started";
  }

  /** What the memory page shows for `bank`. */
  function status(bank) {
    const own = settings();
    const state = readState(dir);
    const next = nextRun({ settings: own, now: now(), lastScheduled: state.lastScheduled ? Date.parse(state.lastScheduled) : null });
    return {
      bank,
      running: running.has(bank),
      schedule: { every: own.schedule, at: own.at, timezone: own.timezone, next: next === null ? null : new Date(next).toISOString() },
      last: state.banks[bank]?.last ?? null,
    };
  }

  /** One look at the schedule: when it is due, every bank is cleaned in turn. Resolves when that pass ends (at once when nothing was due). */
  async function tick() {
    if (scheduled) return scheduled;
    const own = settings();
    for (const [bank, entry] of Object.entries(readState(dir).banks)) {
      if (entry.owed && Date.parse(entry.owed) <= now() && !running.has(bank) && !gone(bank)) {
        const run = runOne(bank, "schedule").finally(() => running.delete(bank));
        running.set(bank, run);
        await run.catch(() => {});
      }
    }
    const state = readState(dir);
    if (own.schedule === "off") {
      // While off, the schedule keeps its place at now: turned on again, it waits for its next slot instead of running for one that passed.
      state.lastScheduled = new Date(now()).toISOString();
      writeState(dir, state);
      return;
    }
    const { due, slot } = isDue({ settings: own, now: now(), lastScheduled: state.lastScheduled ? Date.parse(state.lastScheduled) : null, since });
    if (!due) return;
    scheduled = (async () => {
      let banks;
      try {
        banks = await listBanks({ hindsightUrl, hindsightKey });
      } catch (err) {
        // The slot is not marked: the next tick tries again, instead of the run being lost until the next slot.
        log({ level: "warn", msg: "memory cleanup: Hindsight did not list its banks, the scheduled run will be tried again", error: err.message });
        return;
      }
      const marked = readState(dir);
      marked.lastScheduled = new Date(slot).toISOString();
      writeState(dir, marked);
      for (const bank of banks) {
        if (running.has(bank) || gone(bank)) continue;
        const run = runOne(bank, "schedule").finally(() => running.delete(bank));
        running.set(bank, run);
        await run.catch(() => {});
      }
    })().finally(() => {
      scheduled = null;
    });
    return scheduled;
  }

  return {
    start,
    status,
    themes,
    conflicts,
    library,
    tick,
    startTimer(intervalMs = TICK_MS) {
      timer = setInterval(() => tick().catch((err) => log({ level: "warn", msg: "memory cleanup: the scheduled pass failed", error: err.message })), intervalMs);
      timer.unref?.();
    },
    async close() {
      clearInterval(timer);
      await Promise.allSettled([...running.values()]);
    },
  };
}
