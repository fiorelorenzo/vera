// One poll of the head's schedules: read what changed, decide, send, remember. The store and the
// sender are injected so the whole pass runs against scripted data in tests; `server.mjs` binds
// them to the loopback Mongo and to `librechat-say.mjs`.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { deliver, emptyState, planNotifications } from "./notify.mjs";

export function loadState(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`cannot read the notifier state at ${path}: ${error.message}`);
  }
  try {
    return { ...emptyState(), ...JSON.parse(raw) };
  } catch (error) {
    // Not a first start: treating it as one would reset the cursor to now and silently drop
    // everything that happened since. Fail loudly and leave the file for a person to look at.
    throw new Error(`the notifier state at ${path} is not valid JSON (${error.message}); fix or delete it to start over`);
  }
}

export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * The first line of the answer of each run that is about to be announced as a success. Null when it cannot be read (a store that cannot,
 * a Mongo that fails on `messages`): nothing says there was nothing to tell, so each success says it is done.
 */
async function readResultLines(store, runs, state, log) {
  if (typeof store.resultLines !== "function") return null;
  const seen = new Set(state.seen);
  const ids = runs
    .filter((run) => run.status === "success" && run.conversationId != null && !seen.has(`${run._id}:${run.status}`))
    .map((run) => run.conversationId);
  if (ids.length === 0) return {};
  try {
    return await store.resultLines([...new Set(ids)]);
  } catch (error) {
    log({ level: "warn", msg: "could not read the first line of a result", error: String(error?.message ?? error) });
    return null;
  }
}

/**
 * @param {object} args
 * @param {{ runsSince: (cursor: Date) => Promise<any[]>, disabledSchedules: () => Promise<any[]>, scheduleNames: (ids: string[]) => Promise<Record<string,string>> }} args.store
 * @param {(m: {text: string|null, conversationId?: string, notification?: {from: string, text: string}}) => Promise<unknown>} args.send
 * @param {string} args.statePath
 * @param {() => Date} [args.now]
 * @param {(event: object) => void} [args.log]
 * @param {object} [args.strings]
 * @param {object} [args.words] `notificationsIn(locale)`
 * @param {Date} [args.since] where a first start begins when it is not now: the service's own start, for a person whose first schedule appeared while it ran.
 * @param {{ unsaved?: object|null }} [args.memory] kept by the caller across polls. When a save
 *   fails after a message went out, the state that already includes it is held here and only the
 *   save is retried, so a full disk costs one duplicate at most, not one per poll.
 */
export async function tick({ store, send, statePath, now = () => new Date(), since, log = () => {}, strings, words, memory = {} }) {
  if (memory.unsaved) {
    saveState(statePath, memory.unsaved); // still failing: throws, and nothing is sent
    memory.unsaved = null;
  }
  const keep = async (state) => {
    try {
      saveState(statePath, state);
    } catch (error) {
      memory.unsaved = state;
      throw error;
    }
  };
  const loaded = loadState(statePath);
  const disabled = await store.disabledSchedules();
  if (loaded == null) {
    // First start: what already happened is not news. Remember where "now" is and which
    // schedules are already off, and say nothing.
    saveState(statePath, { ...emptyState(), cursor: (since ?? now()).toISOString(), disabled: disabled.map((s) => s.id) });
    log({ level: "info", msg: "first start, nothing replayed", disabled: disabled.length });
    return { sent: 0, failed: null };
  }
  const runs = await store.runsSince(new Date(loaded.cursor ?? now()));
  const ids = [...new Set([...runs.map((r) => r.scheduleId), ...disabled.map((s) => s.id)])];
  const names = ids.length > 0 ? await store.scheduleNames(ids) : {};
  const resultLines = await readResultLines(store, runs, loaded, log);
  const plan = planNotifications({ runs, disabled, names, state: loaded, resultLines, now: now(), ...(strings ? { strings } : {}), ...(words ? { words } : {}) });
  const result = await deliver({ plan, state: loaded, send, persist: keep, now: now() });
  await keep(result.state);
  if (result.failed) log({ level: "warn", msg: "delivery failed, will retry", error: result.failed });
  if (result.sent > 0) log({ level: "info", msg: "notified", sent: result.sent });
  return { sent: result.sent, failed: result.failed };
}
