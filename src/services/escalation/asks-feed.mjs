// LOR-988: the head's open questions arrive over a stream, not at the next poll.
//
// A worker's question (`worker-ask --gate`) is a file in the gate store, written by the worker's own process, and a password
// request is an entry of this service's secret store. Nothing tells the head either was made, so its list refreshed every
// 10 s while nothing was pending (`useTenantAsks`). This is the "something changed" signal behind `GET /head/asks/stream`:
// it carries no question and no person, only that the set of gates or requests moved, and the head's card then refetches its
// own list, which the service scopes to the signed identity as before (so a stream cannot carry another person's question).
//
// A coding agent's plain question (`worker-ask` without a gate) is in its run record, not in the gate store: the signature carries the open
// ones too (`openQuestionsSignature` of dispatch, LOR-1145), so it reaches the head as fast as a gate and the head's runs refetch with the list.
//
// It watches the gate store's directory (inotify answers within milliseconds) and also compares a cheap signature on an
// interval, so a filesystem that does not report a change, or a request made inside this process, still shows within `pollMs`.
// Nothing runs while no stream is open.
import { readdirSync, watch } from "node:fs";

/**
 * @param {object} deps
 * @param {() => string|Promise<string>} deps.signature - what the gate store and the secret store hold now, as one string; a change of it is a change of the questions
 * @param {string|(() => string)} [deps.watchDir] - the gate store's directory, for the immediate signal
 * @param {number} [deps.pollMs]
 * @param {number} [deps.debounceMs]
 */
export function createAsksFeed({ signature, watchDir = null, pollMs = 500, debounceMs = 25 }) {
  // Each subscriber holds the signature it last saw, taken when it subscribed: a stream that opens while another is open is told only of what
  // changed after it opened, never of a change the feed saw before (its head fetched the questions as it opened).
  const subscribers = new Map();
  let interval = null;
  let pending = null;
  let watcher = null;

  let checking = false;
  async function check() {
    pending = null;
    if (checking) return;
    checking = true;
    let next;
    try {
      next = await signature();
    } catch {
      return;
    } finally {
      checking = false;
    }
    for (const [fn, seen] of [...subscribers]) {
      if (!subscribers.has(fn)) continue;
      if (seen === null) {
        subscribers.set(fn, next); // its first look is its baseline: not a change
        continue;
      }
      if (seen === next) continue;
      subscribers.set(fn, next);
      try {
        fn();
      } catch {
        // A subscriber that cannot be written to is its stream's to clean up.
      }
    }
  }

  function soon() {
    if (pending === null) {
      pending = setTimeout(check, debounceMs);
      pending.unref?.();
    }
  }

  function start() {
    interval = setInterval(check, pollMs);
    interval.unref?.();
    const dir = typeof watchDir === "function" ? watchDir() : watchDir;
    if (dir) {
      try {
        watcher = watch(dir, { persistent: false }, soon);
        watcher.on("error", () => {});
      } catch {
        watcher = null; // the interval still sees it
      }
    }
  }

  function stop() {
    clearInterval(interval);
    clearTimeout(pending);
    watcher?.close();
    interval = pending = watcher = null;
  }

  return {
    /** Calls `fn` (with nothing) each time the questions changed after it subscribed; returns how to stop. */
    subscribe(fn) {
      subscribers.set(fn, null);
      // The baseline is taken now, not at the next interval, so a change soon after it subscribed is still a change.
      Promise.resolve()
        .then(signature)
        .then(
          (now) => {
            if (subscribers.get(fn) === null) subscribers.set(fn, now);
          },
          () => {},
        );
      if (subscribers.size === 1) start();
      return () => {
        subscribers.delete(fn);
        if (subscribers.size === 0) stop();
      };
    },
    get subscribers() {
      return subscribers.size;
    },
  };
}

/** A name of the gate store that is a gate or its answer (`<id>.json`, `<id>.resolved.json`). The store writes each through a temp file it then links
 * (`<name>.tmp-<pid>-<rand>`); a listing taken while one exists must not count as a change, or every write nudges every stream twice. */
const GATE_FILE = /^[^.][^/]*?(\.resolved)?\.json$/;

/** The gate store's directory listing: a gate made or answered adds a file, so the names of gates and answers are the signature. */
export const dirSignature = (dir) => () => {
  try {
    return readdirSync(typeof dir === "function" ? dir() : dir).filter((name) => GATE_FILE.test(name)).sort().join("\n");
  } catch {
    return "";
  }
};
