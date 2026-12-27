// The watch engine: owns the list, runs due checks one at a time, and delivers owed alerts.
// Page reading and alert delivery are injected (`fetchPage`, `alert`), so every path is
// exercised in tests with scripted pages and a recording sender.
import { randomUUID } from "node:crypto";
import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { ownerOf } from "../../tenant/scope.mjs";
import { applyFailure, applyObservation, isDue, markSent, newWatch, parseWatchInput, resume } from "./watch.mjs";

/** Same ceiling OpenBot gives a person's routines: standing work should stay countable. */
export const MAX_ACTIVE_WATCHES = 20;
/** Paused watches do not count as active, so a total ceiling stops create/pause cycles from
 * growing the file without bound. */
export const MAX_STORED_WATCHES = 100;
/** Two scheduled checks of the same host are at least this far apart, however many watches point
 * at it; a due watch simply waits for the next pass. */
export const HOST_GAP_MS = 5 * 60_000;
/** `watch_check_now` on one watch is allowed once per this long. */
export const CHECK_NOW_COOLDOWN_MS = 60_000;

/** `access` says whose a watch is. `owns(watch, caller)`: whether a watch is the caller's; `stamp(caller)`: what a new watch is stamped with. */
export function createEngine({ store, fetchPage, alert, now = () => new Date(), id = () => randomUUID(), log = () => {}, strings = chatStrings("en").watch, words = notificationsIn("en"), access, gone = () => false }) {
  const running = new Set();
  const flushing = new Set();
  const lastHostCheck = new Map(); // host -> ms
  const lastManual = new Map(); // watch id -> ms
  const hostOf = (url) => new URL(url).host;

  /** Sends what a watch owes, oldest first. One flush per watch at a time, so a tick and a
   * `watch_check_now` can never send the same alert twice, and a watch deleted while a send is
   * in flight stays deleted. */
  async function flush(watchId) {
    if (flushing.has(watchId)) return false;
    flushing.add(watchId);
    try {
      let watch = store.get(watchId);
      if (watch?.pending.length > 0 && !ownerOf(watch.userId)) {
        log({ level: "warn", msg: "alert not sent: the watch names no person", watch: watchId });
        return false;
      }
      while (watch && watch.pending.length > 0 && !gone(watch.userId)) {
        const next = watch.pending[0];
        try {
          await alert({ title: watch.title, body: next.body, notification: next.notification, userId: watch.userId });
        } catch (error) {
          log({ level: "warn", msg: "alert not delivered, will retry", watch: watchId, error: String(error?.message ?? error) });
          return false;
        }
        const fresh = store.get(watchId);
        if (!fresh) return true;
        watch = store.put(markSent(fresh, next.key));
      }
      return true;
    } finally {
      flushing.delete(watchId);
    }
  }

  const ownedBy = (watchId, caller) => {
    const watch = store.get(watchId);
    return watch && access.owns(watch, caller) ? watch : null;
  };

  async function check(watchId) {
    if (running.has(watchId)) return { skipped: "already running" };
    const watch = store.get(watchId);
    if (!watch || !ownerOf(watch.userId) || gone(watch.userId)) return { skipped: "unknown watch" };
    if (watch.status !== "active") return { skipped: "paused" };
    running.add(watchId);
    lastHostCheck.set(hostOf(watch.url), now().getTime());
    try {
      let page;
      let failure = null;
      try {
        page = await fetchPage(watch.url);
      } catch (error) {
        failure = error;
      }
      // Apply to the watch as it is NOW, not as it was before the fetch: a pause or delete
      // that arrived meanwhile wins, and alerts queued or delivered meanwhile are kept.
      const current = store.get(watchId);
      if (!current || current.status !== "active" || gone(current.userId)) return { skipped: "changed while checking" };
      store.put(failure ? applyFailure(current, failure, now(), strings, words) : applyObservation(current, page, now(), strings, words));
      await flush(watchId);
      return { checked: true, status: store.get(watchId)?.status ?? "deleted" };
    } finally {
      running.delete(watchId);
    }
  }

  return {
    create(raw, caller) {
      const parsed = parseWatchInput(raw);
      if (!parsed.ok) return parsed;
      const mine = store.all().filter((w) => access.owns(w, caller));
      if (mine.some((w) => w.url === parsed.value.url && w.status === "active" && w.condition === parsed.value.condition && w.value === parsed.value.value)) {
        return { ok: false, error: "an active watch already has this URL and rule" };
      }
      if (mine.length >= MAX_STORED_WATCHES) return { ok: false, error: `at most ${MAX_STORED_WATCHES} watches can exist; delete one first` };
      if (mine.filter((w) => w.status === "active").length >= MAX_ACTIVE_WATCHES) {
        return { ok: false, error: `at most ${MAX_ACTIVE_WATCHES} watches can be active; pause or delete one first` };
      }
      return { ok: true, watch: store.put({ ...newWatch(parsed.value, { id: id(), now: now() }), ...access.stamp(caller) }) };
    },
    /** The caller's watches. */
    list: (caller) => store.all().filter((w) => access.owns(w, caller)),
    /** A watch that is not the caller's answers exactly as one that does not exist. */
    get: (watchId, caller) => ownedBy(watchId, caller),
    pause(watchId, caller) {
      const watch = ownedBy(watchId, caller);
      return watch ? store.put({ ...watch, status: "paused" }) : null;
    },
    resume(watchId, caller) {
      const watch = ownedBy(watchId, caller);
      if (!watch) return { ok: false, error: "no such watch" };
      if (watch.status !== "active" && store.all().filter((w) => access.owns(w, caller) && w.status === "active").length >= MAX_ACTIVE_WATCHES) {
        return { ok: false, error: `at most ${MAX_ACTIVE_WATCHES} watches can be active` };
      }
      return { ok: true, watch: store.put(resume(watch, now())) };
    },
    remove: (watchId, caller) => (ownedBy(watchId, caller) ? store.remove(watchId) : false),
    check,
    /** Removes every watch stamped with exactly this account id (an unstamped watch is nobody's and never matches); how many there were. */
    erase(userId) {
      const theirs = store.all().filter((w) => w.userId === userId);
      for (const watch of theirs) store.remove(watch.id);
      return theirs.length;
    },
    /** How many watches are still stamped with this account id. */
    countOf: (userId) => store.all().filter((w) => w.userId === userId).length,
    /** The manual entry point: `check` behind a per-watch cooldown. */
    checkNow(watchId, caller) {
      if (store.get(watchId) && !ownedBy(watchId, caller)) return Promise.resolve({ skipped: "unknown watch" });
      const last = lastManual.get(watchId);
      const wait = last === undefined ? 0 : last + CHECK_NOW_COOLDOWN_MS - now().getTime();
      if (wait > 0) return Promise.resolve({ skipped: `checked by hand a moment ago; try again in ${Math.ceil(wait / 1000)} s` });
      lastManual.set(watchId, now().getTime());
      return check(watchId);
    },
    /** One scheduler pass: deliver alerts left over from a refused send, then every due watch. */
    async tick() {
      for (const w of store.all()) if (w.pending.length > 0) await flush(w.id);
      const t = now();
      let checked = 0;
      for (const w of store.all()) {
        if (isDue(store.get(w.id) ?? w, t)) {
          const last = lastHostCheck.get(hostOf(w.url));
          if (last !== undefined && t.getTime() - last < HOST_GAP_MS) continue;
          const result = await check(w.id);
          if (result.checked) checked += 1;
        }
      }
      return { checked };
    },
  };
}
