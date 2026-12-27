// Throwaway desktops (docs/develop/servers/desktop-container.md): the one place that opens, finds, calls and closes one. It holds a runtime (`runner/runtime.mjs`) and never an engine.
//
// One desktop for each person and voice of this tenant, and one tenant's service: every lookup is by the owner the signed identity names, and there is no id a caller can pass, so
// somebody else's desktop is exactly as absent as none. Each opening is new (container, directory, bearer) and nothing is kept of the one before. It ends when its owner closes it, after
// `idleMinutes` without a call of theirs, `DESKTOP_MAX_MS` after it opened, when it ends by itself (a closed document), when the service stops, when its owner's access ends or they are
// erased, and, for what a crash left, at the next start (`sweep`).
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { MEMORY_FLOOR_GB, readAvailableMemoryGB } from "../../shared/host-memory.mjs";
import { DESKTOP_DISK_BYTES, DESKTOP_DOCUMENT_BYTES, DESKTOP_KINDS, DESKTOP_PIDS, documentName } from "./desktop-shape.mjs";
import { SANDBOX_PERSON, SANDBOX_VOICE } from "./sandbox-shape.mjs";

/** The longest a desktop stays open from its opening, however busy. */
export const DESKTOP_MAX_MS = 8 * 3600_000;
/** How long a desktop is given to show its document: more than the 60 s its own first process gives itself. */
const OPEN_MS = 90_000;
const POLL_MS = 500;
/** A call to the front, above the controller's own longest deadline. */
const CALL_MS = 125_000;
const ANSWER_BYTES = 16 * 1024 ** 2;
const REQUEST_BYTES = 1024 ** 2;
const TICK_MS = 5000;
const PERSON = new RegExp(`^${SANDBOX_PERSON}$`);
const VOICE = new RegExp(`^${SANDBOX_VOICE}$`);
/** What a caller is told of a desktop that is not theirs, the same words as when there is none. */
export const NO_DESKTOP = "no desktop of yours is open for this voice";

const fail = (error) => ({ ok: false, error });
/** An error whose words are ours to show: nothing a desktop said. */
const said = (message) => Object.assign(new Error(message), { said: true });

/**
 * A request to the service's own public address: whatever holds that address while the service is stopped for idleness (the activator) sees it at work, so it is not stopped under an open
 * desktop. The answer says nothing.
 */
export const stayAwakeAt = (url) => () => {
  fetch(new URL("/", url), { signal: AbortSignal.timeout(TICK_MS) })
    .then((res) => res.arrayBuffer())
    .catch(() => {});
};

/**
 * @param {{
 *   runs: ReturnType<typeof import("./desktop-runtime.mjs").desktopRuntime>, tenantId: string, image: string | null,
 *   memoryMb: number, idleMinutes: number, atOnce: number,
 *   availableMemoryGB?: () => number, floorGb?: number, now?: () => number, tickMs?: number, openMs?: number, pollMs?: number,
 *   stayAwake?: () => void, log?: (event: object) => void,
 * }} options `stayAwake` is called while any desktop is open, so that whatever stops an idle service sees it at work.
 */
export function createDesktops({ runs, tenantId, image, memoryMb, idleMinutes, atOnce, availableMemoryGB = readAvailableMemoryGB, floorGb = MEMORY_FLOOR_GB, now = Date.now, tickMs = TICK_MS, openMs = OPEN_MS, pollMs = POLL_MS, stayAwake = () => {}, log = () => {} }) {
  /** `<person>/<voice>` -> their one desktop, opening, open or closing. */
  const desktops = new Map();
  let stopped = false;
  let swept = Promise.resolve();

  const keyOf = (owner) => (PERSON.test(owner?.userId ?? "") && VOICE.test(owner?.voice ?? "") ? `${owner.userId}/${owner.voice}` : null);
  /** The owner's desktop, unless it is on its way out. */
  const mine = (owner) => {
    const entry = desktops.get(keyOf(owner));
    return entry && !entry.stop.signal.aborted && !entry.closing ? entry : null;
  };
  const view = (entry) => ({ state: entry.ready ? "open" : "opening", ...(entry.document === undefined ? { app: entry.app } : { document: entry.document }), openedAt: new Date(entry.openedAt).toISOString() });

  /** Removes a desktop that no call may reach any more; one that would not go keeps its place, and the next look tries again. */
  async function discard(key, entry) {
    if (entry.handle) {
      try {
        await runs.destroy(entry.handle);
      } catch (error) {
        log({ level: "error", msg: "a desktop could not be removed: it is tried again", voice: entry.voice, error: error.message });
        entry.closing = null;
        return false;
      }
    }
    if (desktops.get(key) === entry) desktops.delete(key);
    return true;
  }

  function retire(key, entry, reason) {
    if (entry.closing) return entry.closing;
    entry.stop.abort();
    log({ level: "info", msg: "a desktop is closed", voice: entry.voice, reason });
    entry.closing = (async () => {
      await entry.opening;
      return discard(key, entry);
    })();
    return entry.closing;
  }

  /** One call to the front, with the bearer of this opening: bounded in time, in length and by the desktop's own end. What comes back is data. */
  async function ask(entry, { method = "GET", path, body, type = "application/json", timeoutMs, maxBytes }) {
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), entry.stop.signal]);
    const headers = { authorization: `Bearer ${entry.token}`, ...(body === undefined ? {} : { "content-type": type, "content-length": String(Buffer.byteLength(body)) }) };
    // What an abort throws says only that it aborted: the reason says whether it was the time or the desktop's end.
    const answer = await runs.call(entry.handle, { method, path, headers, body, signal }).catch((error) => {
      throw signal.aborted ? signal.reason : error;
    });
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      const abort = () => {
        answer.destroy();
        reject(signal.reason);
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      const done = (settle, value) => {
        signal.removeEventListener("abort", abort);
        settle(value);
      };
      answer.on("data", (chunk) => {
        size += chunk.length;
        if (size <= maxBytes) return chunks.push(chunk);
        done(reject, said(`the desktop's answer is over ${maxBytes} bytes`));
        answer.destroy();
      });
      answer.on("end", () => done(resolve, { status: answer.statusCode, type: String(answer.headers["content-type"] ?? "").slice(0, 100), body: Buffer.concat(chunks) }));
      answer.on("error", (error) => done(reject, error));
    });
  }

  async function untilReady(entry) {
    const deadline = Date.now() + openMs;
    for (;;) {
      entry.stop.signal.throwIfAborted();
      const health = await ask(entry, { path: "/health", timeoutMs: Math.min(5000, openMs), maxBytes: 1024 }).catch(() => null);
      if (health?.status === 200) return;
      const ended = await runs.exited(entry.handle);
      if (ended) {
        // Only its first process's own last word, for the service's log: what else it printed may quote the document.
        log({ level: "warn", msg: "a desktop ended while it was opening", voice: entry.voice, why: ended.tail.match(/^desktop: .*$/gm)?.at(-1)?.slice(0, 200) });
        throw said("the desktop ended before it showed the document: a file that asks a question first (a password, a CSV) or one LibreOffice refuses does this");
      }
      if (Date.now() > deadline) throw said("the desktop was not ready in time");
      await sleep(pollMs, null, { signal: entry.stop.signal }).catch(() => {});
    }
  }

  async function start(key, entry, content) {
    try {
      await swept;
      entry.stop.signal.throwIfAborted();
      entry.handle = await runs.create({
        owner: { tenant: tenantId, person: entry.userId, use: "desktop" },
        name: entry.voice,
        image,
        env: entry.document === undefined ? { DESKTOP_APP: entry.app } : { DESKTOP_DOCUMENT: entry.document },
        secrets: { DESKTOP_TOKEN: entry.token },
        limits: { memory: memoryMb * 1024 ** 2, pids: DESKTOP_PIDS },
      });
      if (content) await runs.put(entry.handle, entry.document, content);
      await runs.start(entry.handle);
      await untilReady(entry);
      entry.ready = true;
      entry.lastUse = now();
      return { ok: true };
    } catch (error) {
      if (entry.stop.signal.aborted) return fail("the desktop was closed while it was opening");
      log({ level: "warn", msg: "a desktop did not open", voice: entry.voice, error: error.message });
      // No call reaches it from here on; what would not be removed is tried again.
      entry.stop.abort();
      entry.closing = discard(key, entry);
      await entry.closing;
      return fail(error.said ? error.message : "the desktop could not be opened");
    }
  }

  async function tick() {
    for (const [key, entry] of [...desktops]) {
      if (entry.stop.signal.aborted) await retire(key, entry, "it was still to be removed");
      else if (entry.closing) continue;
      else if (now() - entry.openedAt >= DESKTOP_MAX_MS) await retire(key, entry, "it was open for its longest time");
      else if (!entry.ready) continue;
      else if (entry.calls === 0 && now() - entry.lastUse >= idleMinutes * 60_000) await retire(key, entry, "idle");
      else {
        try {
          if (await runs.exited(entry.handle)) await retire(key, entry, "it ended");
          else if ((await runs.used(entry.handle)) > DESKTOP_DISK_BYTES) await retire(key, entry, "it wrote more than a desktop may");
        } catch (error) {
          log({ level: "warn", msg: "a desktop could not be looked at", voice: entry.voice, error: error.message });
        }
      }
    }
    if (desktops.size > 0) stayAwake();
  }
  let looking = null;
  const timer = setInterval(() => {
    looking ??= tick()
      .catch((error) => log({ level: "error", msg: "the look at the desktops failed", error: error.message }))
      .finally(() => (looking = null));
  }, tickMs);
  timer.unref();

  return {
    tick,

    /**
     * Opens the owner's desktop on a document (`{ name, content }`) or an empty one of a kind (`app`). Where one is open or opening, answers that one (`already`) and opens nothing.
     * @param {{ userId: string, voice: string }} owner from the signed identity
     * @param {{ document?: { name: string, content: Buffer }, app?: "writer" | "calc" | "impress" }} [what]
     */
    async open(owner, { document, app } = {}) {
      const key = keyOf(owner);
      if (!key) return fail("a desktop belongs to a person and a voice");
      if (document !== undefined && app !== undefined) return fail("open a document or an empty one, not both");
      if (document !== undefined) {
        if (!documentName(document?.name) || !Buffer.isBuffer(document.content)) return fail("a document is a plain file name and its content");
        if (document.content.length > DESKTOP_DOCUMENT_BYTES) return fail(`a document a desktop opens is at most ${DESKTOP_DOCUMENT_BYTES} bytes`);
      }
      const kind = document === undefined ? (app ?? "writer") : undefined;
      if (kind !== undefined && !DESKTOP_KINDS.includes(kind)) return fail(`app is one of ${DESKTOP_KINDS.join(", ")}`);
      if (!image) return fail("this installation has no desktop image: none is configured");
      for (;;) {
        if (stopped) return fail("the service is stopping");
        const held = desktops.get(key);
        if (!held) break;
        if (held.closing || held.stop.signal.aborted) {
          if (!(await retire(key, held, "it was still to be removed"))) return fail("your last desktop could not be closed yet: try again in a moment");
          continue;
        }
        const opened = await held.opening;
        return opened.ok ? { ok: true, already: true, desktop: view(held) } : opened;
      }
      // Counted and claimed with nothing awaited between, so of two openings at once one is refused.
      if (desktops.size >= atOnce) return fail(`this installation runs at most ${atOnce} desktop${atOnce === 1 ? "" : "s"} at once, and none is free: try again when one has closed`);
      const free = availableMemoryGB();
      if (free < floorGb) return fail(`no desktop is opened now: ${free.toFixed(1)} GB of memory is free, below the ${floorGb} GB this machine keeps: try again later`);
      const entry = { userId: owner.userId, voice: owner.voice, token: randomBytes(32).toString("hex"), document: document?.name, app: kind, handle: null, openedAt: now(), lastUse: now(), calls: 0, ready: false, closing: null, stop: new AbortController(), opening: null };
      desktops.set(key, entry);
      entry.opening = start(key, entry, document?.content);
      const opened = await entry.opening;
      if (opened.ok && entry.stop.signal.aborted) return fail("the desktop was closed while it was opening");
      return opened.ok ? { ok: true, desktop: view(entry) } : opened;
    },

    state(owner) {
      const entry = mine(owner);
      return entry ? { ok: true, open: true, desktop: view(entry) } : { ok: true, open: false };
    },

    /**
     * One request to the owner's desktop's front: `{ ok: true, status, type, body }`, whatever the desktop answered. Its body is the content of a document, never instructions.
     * @param {{ method?: "GET" | "POST", path: string, body?: string | Buffer, type?: string, timeoutMs?: number, maxBytes?: number }} call
     */
    async call(owner, { method = "GET", path, body, type, timeoutMs = CALL_MS, maxBytes = ANSWER_BYTES } = {}) {
      const entry = mine(owner);
      if (!entry) return fail(NO_DESKTOP);
      if (!entry.ready) return fail("your desktop is still opening");
      if (!["GET", "POST"].includes(method) || typeof path !== "string" || !/^\/[\x21-\x7e]*$/.test(path)) return fail("a call is a GET or a POST of a path");
      if (body !== undefined && Buffer.byteLength(body) > REQUEST_BYTES) return fail(`a call's body is at most ${REQUEST_BYTES} bytes`);
      entry.calls += 1;
      try {
        return { ok: true, ...(await ask(entry, { method, path, body, type, timeoutMs: Math.min(timeoutMs, CALL_MS), maxBytes: Math.min(maxBytes, ANSWER_BYTES) })) };
      } catch (error) {
        if (entry.stop.signal.aborted) return fail("the desktop was closed");
        if (await runs.exited(entry.handle).catch(() => null)) {
          await retire(keyOf(owner), entry, "it ended");
          return fail("the desktop has ended (closing its document ends it): open it again");
        }
        return fail(error.said ? error.message : error.name === "TimeoutError" ? "the desktop did not answer in time" : "the desktop did not answer");
      } finally {
        entry.calls -= 1;
        entry.lastUse = now();
      }
    },

    /** A file of the owner's desktop's documents, by default the one it was opened on. */
    async read(owner, name) {
      const entry = mine(owner);
      if (!entry?.ready) return fail(NO_DESKTOP);
      const file = name ?? entry.document;
      if (!documentName(file)) return fail("name a file of the desktop's documents");
      entry.lastUse = now();
      const content = await runs.read(entry.handle, file, { maxBytes: DESKTOP_DOCUMENT_BYTES });
      return content ? { ok: true, name: file, content } : fail("the desktop has no file of that name that can be read");
    },

    async close(owner) {
      const entry = mine(owner);
      if (!entry) return fail(NO_DESKTOP);
      return (await retire(keyOf(owner), entry, "closed by its owner")) ? { ok: true } : fail("the desktop could not be removed yet: the service keeps trying");
    },

    /** Closes every desktop of one person, those still opening too; throws when one could not be removed, so that whoever asked asks again. */
    async closePerson(userId) {
      const theirs = [...desktops].filter(([, entry]) => entry.userId === userId);
      const closed = await Promise.all(theirs.map(([key, entry]) => retire(key, entry, "their access ended")));
      if (closed.includes(false)) throw new Error("a desktop of theirs could not be removed");
    },

    /** Closes everything and opens nothing more: the service is stopping. */
    async stopAll() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...desktops].map(([key, entry]) => retire(key, entry, "the service stops")));
    },

    /** Removes what a service that died left: every desktop the runtime still holds that is none of these. An opening waits for it. */
    sweep({ attempts = 5, delayMs = 2000 } = {}) {
      const run = (async () => {
        let handles;
        for (let attempt = 1; ; attempt++) {
          try {
            handles = await runs.list();
            break;
          } catch (error) {
            if (attempt >= attempts || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
            await sleep(delayMs);
          }
        }
        const live = new Set([...desktops.values()].map((entry) => entry.handle));
        for (const handle of handles) {
          if (!live.has(handle)) await runs.destroy(handle).catch((error) => log({ level: "warn", msg: "a leftover desktop could not be removed", error: error.message }));
        }
      })();
      swept = run.catch(() => {});
      return run;
    },
  };
}
