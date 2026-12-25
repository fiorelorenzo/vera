// The host's half of "clear a notification from every device once it is handled on one".
//
// Small file protocols in the push state directory (beside `subscriptions.json` and
// `presence.json`), because the container never holds the VAPID key and so never sends:
//
//   close-requests/*.json  written by the head (`api/server/routes/tenant.js` in the fork) when a
//                          device reports a notification handled or a conversation seen; the
//                          escalation service drains it every couple of seconds and sends the close
//                          (`closeNotifications` in `librechat-say.mjs`).
//   closed-tags.json       written here when a close goes out, read by the delayed second wave
//                          (`escalate`) so a notification that was handled before it was due is
//                          never sent at all. Capped, and a missed write only lets a wave go out.
//   sent-tags/<tag>.json   one file per tag pushed and not yet closed, with the endpoints that took
//                          it: a close is sent only for what is there, and only to those endpoints.
//
// Everything in a request file is untrusted: the api process runs third-party MCP servers, and it
// writes into the request directory. A request is only ever a shape (tags, a conversation id, an
// endpoint to leave out, a time), is bounded in count, size and age, never names a gate's or a
// browser question's tag (those are closed in-process by the escalation service), and the worst a
// forged one does is close a chat notification early. A request file is a regular file of at most
// `REQUEST_MAX_BYTES`; anything else in the directory (a FIFO, a symlink, a directory, a huge
// file) is removed without being read, because reading a FIFO would stall the service.
import fs from "node:fs";
import path from "node:path";
import { chatTag, cleanTags, isConversationId } from "../../shared/push-tags.mjs";

/** How long a closed tag is remembered for the delayed wave: longer than any delay it can race. */
export const CLOSED_KEEP_MS = 24 * 60 * 60 * 1000;
/** Entries kept in `closed-tags.json`: the oldest go first. A forged flood cannot grow it. */
export const CLOSED_MAX_ENTRIES = 500;
/** Tags kept in the pending ledger: the oldest go first. */
export const PENDING_MAX_ENTRIES = 500;
/** How long what was pushed is remembered, longer than a gate waits for its answer (48 hours by default): with no record no close is sent. */
export const PENDING_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A request older than this is dropped unsent: the service was down, and a close arriving
 * minutes late says nothing about the notification a newer message put there since. */
export const REQUEST_MAX_AGE_MS = 10 * 60 * 1000;
/** Requests taken per drain; the rest of a flood is deleted unread. */
export const DRAIN_MAX = 20;
/** A real request is a few hundred bytes. */
export const REQUEST_MAX_BYTES = 4096;
/** A half-written request that outlived this was abandoned by a crash. */
export const TMP_MAX_AGE_MS = 60_000;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** Same-directory temp plus rename, as the head does for the files this one reads. */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * A close request as the head wrote it, reduced to what the sender may act on, or null when
 * nothing usable is left. `now` bounds `at`: a clock that is wrong in either direction falls back
 * to the host's own.
 */
export function parseCloseRequest(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const conversationId = isConversationId(raw.conversationId) ? raw.conversationId : undefined;
  const tags = cleanTags(raw.tags);
  if (conversationId) tags.push(chatTag(conversationId));
  if (!tags.length && !conversationId) return null;
  const exceptEndpoint =
    typeof raw.exceptEndpoint === "string" && /^https:\/\//.test(raw.exceptEndpoint) && raw.exceptEndpoint.length <= 2048
      ? raw.exceptEndpoint
      : undefined;
  if (Number.isFinite(raw.at) && raw.at < now - REQUEST_MAX_AGE_MS) return null;
  const at = Number.isFinite(raw.at) && raw.at <= now + 60_000 ? raw.at : now;
  const userId = typeof raw.userId === "string" && /^[A-Za-z0-9._:@-]{1,128}$/.test(raw.userId) ? raw.userId : undefined;
  return { tags: [...new Set(tags)], ...(conversationId ? { conversationId } : {}), ...(exceptEndpoint ? { exceptEndpoint } : {}), ...(userId ? { userId } : {}), at };
}

/** Tags only the escalation service closes, in-process, when its question is answered. A file the
 * container wrote has no business naming them. */
const INTERNAL_TAG = /^(?:gate-|browser-ask-)/;

/** Removes a directory entry of any kind without following it. Best effort. */
function removeEntry(file) {
  try {
    fs.unlinkSync(file);
    return;
  } catch {
    /** A directory, or already gone. */
  }
  try {
    fs.rmdirSync(file);
  } catch {
    /** Not empty, or gone: left for the next pass, and never read. */
  }
}

/** The parsed request in `file`, or null; the file is removed either way. Reads only a regular
 * file (never a FIFO, a symlink or a directory: `lstat` does not follow) of a sane size. */
function takeRequestFile(file) {
  let raw = null;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= REQUEST_MAX_BYTES) raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    raw = null;
  }
  removeEntry(file);
  return raw;
}

/**
 * Takes the pending request files out of `dir` and hands each distinct request to `handle`. A file
 * is deleted before it is acted on, so a crash in `handle` loses one close and never repeats it.
 * Returns how many requests were handled. `handle` is awaited one at a time: a close is cheap, and
 * a burst of forged ones must not become a burst of parallel push fan-outs.
 *
 * Also cleans the directory: a `.tmp` older than `TMP_MAX_AGE_MS` (the head's half-written file)
 * and any entry that is neither a `.json` request nor a young `.tmp` is removed unread.
 */
export async function drainCloseRequests({ dir, handle, now = Date.now(), max = DRAIN_MAX, log = () => {} }) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const names = [];
  for (const name of entries) {
    const file = path.join(dir, name);
    if (name.endsWith(".json")) {
      names.push(name);
    } else if (name.endsWith(".tmp")) {
      try {
        if (now - fs.lstatSync(file).mtimeMs > TMP_MAX_AGE_MS) removeEntry(file);
      } catch {
        /** Gone already. */
      }
    } else {
      removeEntry(file);
    }
  }
  names.sort();
  const taken = new Set(names.slice(0, max));
  const requests = new Map();
  for (const name of names) {
    const file = path.join(dir, name);
    if (!taken.has(name)) {
      removeEntry(file);
      continue;
    }
    const parsed = parseCloseRequest(takeRequestFile(file), now);
    if (!parsed) continue;
    const request = { ...parsed, tags: parsed.tags.filter((tag) => !INTERNAL_TAG.test(tag)) };
    if (!request.tags.length) continue;
    /** Two reports of the same thing in one tick are one close. */
    requests.set(JSON.stringify([request.tags, request.exceptEndpoint ?? null, request.userId ?? null]), request);
  }
  if (names.length > max) log(`close requests: ${names.length - max} over the limit were dropped`);
  let handled = 0;
  for (const request of requests.values()) {
    try {
      await handle(request);
      handled += 1;
    } catch (error) {
      log(`close request failed: ${String(error?.message ?? error)}`);
    }
  }
  return handled;
}

/** `{ <tag | "conv:<id>">: closedAtMs }`, as `recordClosed` last wrote it. */
export function readClosed(file) {
  const closed = readJson(file, {});
  return closed && typeof closed === "object" && !Array.isArray(closed) ? closed : {};
}

/** Remembers that these tags (and this conversation) were closed at `at` (never later than `now`:
 * a future time would outlive its pruning); forgets what is older than `CLOSED_KEEP_MS`, and keeps
 * at most `CLOSED_MAX_ENTRIES`, newest first. Best effort: losing the record only means a delayed
 * wave goes out. */
export function recordClosed(file, { tags, conversationId }, at = Date.now(), now = Date.now()) {
  try {
    const closed = readClosed(file);
    for (const [key, when] of Object.entries(closed)) {
      if (!Number.isFinite(when) || now - when > CLOSED_KEEP_MS) delete closed[key];
    }
    const when = Math.min(at, now);
    for (const tag of tags ?? []) closed[tag] = when;
    if (conversationId) closed[`conv:${conversationId}`] = when;
    const keep = Object.entries(closed).sort((a, b) => b[1] - a[1]).slice(0, CLOSED_MAX_ENTRIES);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, Object.fromEntries(keep));
  } catch {
    /** See above. */
  }
}

/** True when this payload's tag, or its conversation, was closed at or after `since`: the delayed
 * wave scheduled at `since` has nothing left to say. A gate's decision link is never closed by
 * a conversation, only by its own tag. */
export function wasClosedSince(closed, payload, since) {
  const tag = typeof payload?.tag === "string" ? payload.tag : null;
  if (tag && closed[tag] >= since) return true;
  if (tag?.startsWith("gate-")) return false;
  const conversationId = payload?.conversationId;
  return typeof conversationId === "string" && closed[`conv:${conversationId}`] >= since;
}

// What has been pushed and not yet closed: one file per tag, `sent-tags/<tag>.json`, holding
// `{ at, conversationId?, endpoints }`.
//
// Why a close is not simply sent whenever a device says it looked: the page reports "this
// conversation is on screen" every time he focuses it, and a close push that finds nothing to close
// is not free. On Chromium a push that leaves no visible notification can make the browser draw its
// own "this site has been updated in the background" notice, so an idle close would put that on his
// phone every time he glanced at the desktop. A close goes out only when something it names was
// pushed after the last close, only to the devices that took that push, and clears the entry so a
// repeat is a no-op.
//
// One file per tag, not one file for all: the writers are the escalation service, dispatch's
// children, routine-notify, watch-mcp and the detached delayed waves, with no lock between them,
// and a read-modify-write of a shared file loses one writer's entry. Two processes now only touch
// the same file when they push the same tag, and claiming an entry is an `unlink`, which one of
// them wins.

const pendingFile = (dir, tag) => path.join(dir, `${tag}.json`);

/** Reads every entry of the ledger as `[tag, entry]`; unreadable files are skipped. */
function readPending(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const entry = readJson(path.join(dir, name), null);
    if (entry && typeof entry === "object") out.push([name.slice(0, -".json".length), entry]);
  }
  return out;
}

/**
 * Records that `payload` (a push with a tag) reached `endpoints`. A second push under a tag whose
 * entry is still there keeps the later `at` and the union of the endpoints (a delayed second wave
 * to the phone must neither overwrite the desktop's newer message nor forget the desktop). Entries
 * older than `PENDING_KEEP_MS`, and the oldest beyond `PENDING_MAX_ENTRIES`, are dropped.
 * Called for every push that reached a device.
 */
export function recordPending(dir, payload, endpoints = [], now = Date.now()) {
  const tag = typeof payload?.tag === "string" ? payload.tag : null;
  if (!tag || payload.type === "close" || !endpoints.length) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = pendingFile(dir, tag);
    const previous = readJson(file, null);
    const at = Number.isFinite(payload.at) ? payload.at : now;
    const union = new Set([...(Array.isArray(previous?.endpoints) ? previous.endpoints : []), ...endpoints]);
    const newer = !Number.isFinite(previous?.at) || at >= previous.at;
    const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : previous?.conversationId;
    writeJsonAtomic(file, {
      at: newer ? at : previous.at,
      ...(conversationId ? { conversationId } : {}),
      endpoints: [...union],
    });
    const all = readPending(dir);
    const dead = all.filter(([, entry]) => !Number.isFinite(entry.at) || now - entry.at > PENDING_KEEP_MS);
    const live = all.filter((e) => !dead.includes(e)).sort((a, b) => b[1].at - a[1].at);
    for (const [name] of [...dead, ...live.slice(PENDING_MAX_ENTRIES)]) {
      try {
        fs.unlinkSync(pendingFile(dir, name));
      } catch {
        /** Gone already. */
      }
    }
  } catch {
    /** A lost entry means one close is not sent: the notification stays where it was. */
  }
}

/**
 * Takes out of the ledger what a close request names and returns `[{ tag, endpoints }]`
 * (none for an entry that records none: nothing is sent for it). A request names tags and/or
 * a conversation (every pending tag of that conversation except a gate's); an entry pushed after
 * the request's `at` is a newer message the request knew nothing of and is left alone. An entry is
 * claimed by unlinking its file: if two closers race for it, one gets it.
 */
export function takePending(dir, { tags, conversationId, at }, { owns } = {}) {
  const wanted = new Set(tags ?? []);
  const taken = [];
  for (const [tag, entry] of readPending(dir)) {
    const named = wanted.has(tag) || (conversationId && entry.conversationId === conversationId && !tag.startsWith("gate-"));
    if (!named) continue;
    if (Number.isFinite(at) && Number.isFinite(entry.at) && entry.at > at) continue;
    /** A close that names its user leaves alone what was pushed to nobody of that user's. */
    if (owns && Array.isArray(entry.endpoints) && entry.endpoints.length && !entry.endpoints.some(owns)) continue;
    try {
      fs.unlinkSync(pendingFile(dir, tag));
    } catch {
      continue;
    }
    const endpoints = Array.isArray(entry.endpoints) ? entry.endpoints : [];
    taken.push({ tag, endpoints: owns ? endpoints.filter(owns) : endpoints });
  }
  return taken;
}
