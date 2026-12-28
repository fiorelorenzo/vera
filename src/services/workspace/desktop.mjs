// Throwaway desktops (docs/develop/servers/desktop-container.md): the one place that opens, finds, calls and closes one. It holds a runtime (`runner/runtime.mjs`) and never an engine.
//
// One desktop for each person and voice of this tenant, and one tenant's service: every lookup is by the owner the signed identity names, and there is no id a caller can pass, so
// somebody else's desktop is exactly as absent as none. Each opening is new (container, directory, bearer) and nothing is kept of the one before. It ends when its owner closes it, after
// `idleMinutes` without a call of theirs, `DESKTOP_MAX_MS` after it opened, when it ends by itself (a closed document), when the service stops, when its owner's access ends or they are
// erased, and, for what a crash left, at the next start (`sweep`). One that will not be removed keeps counting against the limit until it is.
//
// A desktop writes nothing on the host: its document goes in once, from the voice's folder, and comes back through its front, over the runtime's way in. What is saved in it reaches the
// folder only when it is copied back (`desktop-copy.mjs`); until then it is looked for every few seconds and kept as a draft (`desktop-drafts.mjs`), so that it outlives the desktop.
import { randomBytes } from "node:crypto";
import { extname, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MEMORY_FLOOR_GB, readAvailableMemoryGB } from "../../shared/host-memory.mjs";
import { copyInto, plainName, putIn, said, shownName, unsaved } from "./desktop-copy.mjs";
import { DRAFT_MS, digest } from "./desktop-drafts.mjs";
import { DESKTOP_DOCUMENT_BYTES, DESKTOP_KINDS, DESKTOP_PIDS, documentName } from "./desktop-shape.mjs";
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
export const NO_DESKTOP = "no desktop of yours is open for this agent";

const fail = (error) => ({ ok: false, error });
/** What a caller is told of a draft of theirs. */
const draftView = (draft) => ({
  file: draft.source && posix.basename(draft.source.path) === draft.name ? draft.source.path : shownName(draft.name),
  savedAt: draft.savedAt,
  until: new Date(Date.parse(draft.savedAt) + DRAFT_MS).toISOString(),
  replaces: draft.replace ? draft.source.path : null,
});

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
 *   workspace: ReturnType<typeof import("./workspace.mjs").createWorkspace>, drafts: ReturnType<typeof import("./desktop-drafts.mjs").createDrafts>,
 *   memoryMb: number, idleMinutes: number, atOnce: number,
 *   availableMemoryGB?: () => number, floorGb?: number, now?: () => number, tickMs?: number, openMs?: number, pollMs?: number,
 *   mayUse?: (email: string | undefined) => boolean, stayAwake?: () => void, log?: (event: object) => void,
 * }} options `stayAwake` is called while any desktop is open, so that whatever stops an idle service sees it at work. `mayUse` is asked at every look whether the person who
 *   opened a desktop (`email`, of their identity) still may have one: a role taken from them closes it, and its saved work is kept as a draft of theirs.
 */
export function createDesktops({ runs, workspace, drafts, tenantId, image, memoryMb, idleMinutes, atOnce, availableMemoryGB = readAvailableMemoryGB, floorGb = MEMORY_FLOOR_GB, now = Date.now, tickMs = TICK_MS, openMs = OPEN_MS, pollMs = POLL_MS, mayUse = () => true, stayAwake = () => {}, log = () => {} }) {
  /** `<person>/<voice>` -> their one desktop, opening, open or closing. */
  const desktops = new Map();
  /** Handles of desktops of before this process, or of a person's being erased, that would not be removed. */
  const leftovers = new Set();
  /** Whether the start-up sweep could not even list what there is: the next look tries again. */
  let unswept = false;
  let stopped = false;
  let swept = Promise.resolve();

  const keyOf = (owner) => (PERSON.test(owner?.userId ?? "") && VOICE.test(owner?.voice ?? "") ? `${owner.userId}/${owner.voice}` : null);
  /** The owner's desktop, unless it is on its way out. */
  const mine = (owner) => {
    const entry = desktops.get(keyOf(owner));
    return entry && !entry.stop.signal.aborted && !entry.closing ? entry : null;
  };
  const view = (entry) => ({ state: entry.ready ? "open" : "opening", ...(entry.document === undefined ? { app: entry.app } : { document: entry.document }), openedAt: new Date(entry.openedAt).toISOString(), replaces: entry.replace ? entry.source.path : null });

  /** One look at a desktop's files or one copy at a time: each works from what the one before recorded. */
  const serial = (entry, fn) => {
    const run = entry.queue.then(fn);
    entry.queue = run.catch(() => {});
    return run;
  };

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
    // A desktop that showed its document is asked for its saved work before anything of it is stopped; one still opening has none.
    const last = entry.ready && !entry.stop.signal.aborted;
    if (!last) entry.stop.abort();
    log({ level: "info", msg: "a desktop is closed", voice: entry.voice, reason });
    entry.closing = (async () => {
      if (last) {
        await serial(entry, () => keep(entry));
        entry.stop.abort();
      }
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

  /** The front's answer to `GET /health`, once `done` takes it; a desktop that ends or is late throws. */
  async function healthy(entry, deadline, done) {
    for (;;) {
      entry.stop.signal.throwIfAborted();
      const health = await ask(entry, { path: "/health", timeoutMs: Math.min(5000, openMs), maxBytes: 1024 }).catch(() => null);
      if (health && done(health)) return;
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

  const waits = ({ status, body }) => status === 200 || body.toString("utf8").includes('"waiting":true');

  /**
   * Keeps what was saved in a desktop and is not in the folder as the owner's draft. Never throws: a desktop that cannot be asked, or a disk that is full, leaves the draft of before.
   * @returns {Promise<boolean>} whether the desktop says its document was closed
   */
  async function keep(entry) {
    const owner = { userId: entry.userId, voice: entry.voice };
    try {
      // One that ended holds nothing any more, and a request to it would only wait.
      if (await runs.exited(entry.handle)) return false;
      // Throws where the file that should be kept cannot be had: the draft of before stays.
      const { found, files, ended } = await unsaved(entry, (request) => ask(entry, request));
      entry.unkept = null;
      if (entry.temporary) return ended;
      if (found?.bytes?.length && (entry.drafted?.name !== found.name || entry.drafted.sha256 !== found.sha256)) {
        await drafts.write(owner, { name: found.name, bytes: found.bytes, source: entry.source, replace: entry.replace, as: entry.as, out: { ...entry.out, made: [...entry.out.made] } });
        entry.drafted = { name: found.name, sha256: found.sha256 };
      } else if (!found && entry.drafted && files.some((file) => file.name === entry.drafted.name)) {
        // Saved back to what the folder holds.
        await drafts.remove(owner);
        entry.drafted = null;
      }
      return ended;
    } catch (error) {
      log({ level: "warn", msg: "what was saved in a desktop could not be kept", voice: entry.voice, error: error.message });
      entry.unkept = error.said ? `: ${error.message}` : "";
      return false;
    }
  }

  /**
   * What an opening puts in, from the caller's own folder or their draft, and how it is saved; sets on `entry` all that a later copy goes by.
   * @returns {Promise<Buffer | undefined>} the document's bytes, or nothing for an empty one
   */
  async function prepare(owner, entry, { path, app, replace, as, draft }) {
    const kept = entry.temporary ? null : await drafts.read(owner);
    if (draft === "resume") {
      if (!kept) throw said("there is no draft of yours to take up: it may have passed its day");
      const content = await drafts.content(owner, kept);
      if (!content) throw said("that draft cannot be read any more");
      Object.assign(entry, { document: kept.name, source: kept.source, replace: kept.replace, as: kept.as, out: { ...kept.out, made: new Map(kept.out.made) }, drafted: { name: kept.name, sha256: kept.sha256 } });
      if (kept.source) entry.safe.set(posix.basename(kept.source.path), kept.source.sha256);
      return content;
    }
    if (kept && draft !== "discard") {
      const told = draftView(kept);
      throw said(`you have a draft of ${told.file}, saved ${told.savedAt} and kept until ${told.until}: take it up (draft "resume") or leave it (draft "discard")`, { draft: told });
    }
    if (path === undefined) {
      Object.assign(entry, { app: app ?? "writer", as });
      return undefined;
    }
    const file = await workspace.readFile(owner, { path, maxBytes: DESKTOP_DOCUMENT_BYTES });
    if (!file.ok) throw said(file.status === 413 ? `a document a desktop opens is at most ${DESKTOP_DOCUMENT_BYTES} bytes` : file.error);
    const name = posix.basename(file.path);
    if (!documentName(name)) throw said("a file of that name cannot be opened in a desktop");
    const sha256 = digest(file.buffer);
    Object.assign(entry, { document: name, source: { path: file.path, sha256 }, replace: replace === true, as });
    entry.safe.set(name, sha256);
    return file.buffer;
  }

  async function start(key, entry, what) {
    const owner = { userId: entry.userId, voice: entry.voice };
    try {
      await swept;
      const content = await prepare(owner, entry, what);
      entry.stop.signal.throwIfAborted();
      entry.handle = await runs.create({
        owner: { tenant: tenantId, person: entry.userId, use: "desktop" },
        name: entry.voice,
        image,
        secrets: { DESKTOP_TOKEN: entry.token },
        limits: { memory: memoryMb * 1024 ** 2, pids: DESKTOP_PIDS },
      });
      await runs.start(entry.handle);
      const deadline = Date.now() + openMs;
      await healthy(entry, deadline, waits);
      const query = new URLSearchParams(entry.document === undefined ? { app: entry.app } : { name: entry.document });
      const taken = await ask(entry, { method: "PUT", path: `/document?${query}`, body: content, type: "application/octet-stream", timeoutMs: openMs, maxBytes: 1024 });
      if (taken.status !== 200) throw said("the desktop did not take the document");
      await healthy(entry, deadline, ({ status }) => status === 200);
      // Spares one fetch of a file nobody touched; a desktop that does not say is asked again at every look anyway.
      if (content !== undefined) await putIn(entry, (request) => ask(entry, request), entry.document, digest(content)).catch(() => {});
      // Left only now that the desktop asked for instead is there: an opening that failed loses nothing.
      if (what.draft === "discard" && !entry.temporary) await drafts.remove(owner);
      entry.ready = true;
      entry.lastUse = now();
      return { ok: true };
    } catch (error) {
      if (entry.stop.signal.aborted) return fail("the desktop was closed while it was opening");
      // A waiting draft is no failure, and its words name a file, which stays out of the log.
      if (!error.draft) log({ level: "warn", msg: "a desktop did not open", voice: entry.voice, error: error.message });
      // No call reaches it from here on; what would not be removed is tried again.
      entry.stop.abort();
      entry.closing = discard(key, entry);
      await entry.closing;
      return { ...fail(error.said ? error.message : "the desktop could not be opened"), ...(error.draft ? { draft: error.draft } : {}) };
    }
  }

  /** Removes a desktop no entry answers for; one that will not go is kept to be tried again. */
  async function remove(handle) {
    try {
      await runs.destroy(handle);
      leftovers.delete(handle);
      return true;
    } catch (error) {
      leftovers.add(handle);
      log({ level: "error", msg: "a leftover desktop could not be removed: it is tried again", error: error.message });
      return false;
    }
  }

  /** The desktops the runtime holds that no entry of this process answers for. */
  const unheld = async () => {
    const handles = await runs.list();
    return handles.filter((handle) => {
      // An owner's opening may have made its directory and not yet said its handle.
      const entry = desktops.get(`${handle.slice(2).split("/")[0]}/${handle.split("/")[1]}`);
      return !entry || (entry.handle !== null && entry.handle !== handle);
    });
  };

  function sweep({ attempts = 5, delayMs = 2000 } = {}) {
    const run = (async () => {
      let handles;
      for (let attempt = 1; ; attempt++) {
        try {
          handles = await unheld();
          break;
        } catch (error) {
          if (attempt >= attempts || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          await sleep(delayMs);
        }
      }
      for (const handle of handles) await remove(handle);
      unswept = false;
    })();
    swept = run.catch(() => {
      unswept = true;
    });
    return run;
  }

  /** What a call of the owner's gets from the front: counted as use, and a desktop found ended is closed. */
  async function asked(key, entry, request) {
    entry.calls += 1;
    try {
      return { ok: true, ...(await ask(entry, request)) };
    } catch (error) {
      if (entry.stop.signal.aborted) return fail("the desktop was closed");
      if (await runs.exited(entry.handle).catch(() => null)) {
        await retire(key, entry, "it ended");
        return fail("the desktop has ended (closing its document ends it): open it again");
      }
      return fail(error.said ? error.message : error.name === "TimeoutError" ? "the desktop did not answer in time" : "the desktop did not answer");
    } finally {
      entry.calls -= 1;
      entry.lastUse = now();
    }
  }

  /** What is wrong with what an opening asks, before anything is read or made. */
  function refusal({ path, app, replace, as, draft, temporary }) {
    if (draft !== undefined && draft !== "resume" && draft !== "discard") return "draft is resume or discard";
    if (temporary && draft !== undefined) return "a temporary chat keeps no draft, and takes none up";
    if (draft === "resume" && [path, app, replace, as].some((value) => value !== undefined)) return "a draft is taken up as it was first opened: say nothing but draft";
    if (path !== undefined && app !== undefined) return "open a document or an empty one, not both";
    if (path !== undefined && typeof path !== "string") return "path is a file of your folder";
    if (app !== undefined && !DESKTOP_KINDS.includes(app)) return `app is one of ${DESKTOP_KINDS.join(", ")}`;
    if (replace !== undefined && typeof replace !== "boolean") return "replace is true or false";
    if (replace && path === undefined) return "an empty document is always a new file";
    if (as !== undefined && !plainName(as)) return "a new file's name is a plain file name, with no folder";
    if (as !== undefined && path !== undefined && extname(as).toLowerCase() !== extname(path).toLowerCase()) return `a new name keeps the kind of the file: end it with ${extname(path) || "no extension"}`;
    return null;
  }

  /** What a look started and has not finished: a desktop slow to answer holds nothing but its own. */
  const jobs = new Set();
  function job(promise) {
    const run = promise.catch((error) => log({ level: "error", msg: "the look at a desktop failed", error: error.message })).finally(() => jobs.delete(run));
    jobs.add(run);
  }

  /** One desktop's own look: ended, or saved work to keep. */
  async function visit(key, entry) {
    try {
      if (await runs.exited(entry.handle)) return await retire(key, entry, "it ended");
    } catch (error) {
      log({ level: "warn", msg: "a desktop could not be looked at", voice: entry.voice, error: error.message });
      return;
    }
    if (!entry.closing && (await serial(entry, () => keep(entry)))) await retire(key, entry, "its document was closed");
  }

  /** Starts what each desktop is due and waits for none of it: no closing, draft or deletion waits for another desktop. */
  async function tick() {
    for (const [key, entry] of desktops) {
      if (entry.stop.signal.aborted) job(retire(key, entry, "it was still to be removed"));
      else if (entry.closing) continue;
      else if (!mayUse(entry.email)) job(retire(key, entry, "their role no longer gives them a desktop"));
      else if (now() - entry.openedAt >= DESKTOP_MAX_MS) job(retire(key, entry, "it was open for its longest time"));
      else if (!entry.ready) continue;
      else if (entry.calls === 0 && now() - entry.lastUse >= idleMinutes * 60_000) job(retire(key, entry, "idle"));
      else if (!entry.looking) {
        entry.looking = true;
        job(visit(key, entry).finally(() => (entry.looking = false)));
      }
    }
    if (unswept) await sweep({ attempts: 1 }).catch((error) => log({ level: "warn", msg: "the leftover desktops could not be listed", error: error.message }));
    else for (const handle of [...leftovers]) await remove(handle);
    // An idle service that is stopped deletes no draft: it stays up while one is kept.
    const kept = await drafts.expire().catch((error) => (log({ level: "warn", msg: "the old drafts could not be deleted", error: error.message }), 0));
    if (desktops.size > 0 || kept > 0) stayAwake();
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

    /** Resolves when what the looks so far started is over. */
    settled: () => Promise.all(jobs),

    /**
     * Opens the owner's desktop on a file of their voice's folder (`path`), on an empty document (`app`) or on their draft (`draft: "resume"`). Where one is open or opening, answers that
     * one (`already`) and opens nothing. With a draft kept, an opening says nothing else until it is taken up or left, and answers it as `draft`.
     * `replace` is the saving rule, held until the desktop closes: true only when the person asked to change that file, else what is saved is a new file, named `as` or after the original.
     * @param {{ userId: string, voice: string }} owner from the signed identity
     * @param {{ path?: string, app?: "writer" | "calc" | "impress", replace?: boolean, as?: string, draft?: "resume" | "discard", temporary?: boolean, email?: string }} [what]
     *   `temporary` is the head's word that the chat keeps nothing: no draft is written, offered or removed. `email` is the person's, for `mayUse`.
     */
    async open(owner, what = {}) {
      const key = keyOf(owner);
      if (!key) return fail("a desktop belongs to a person and an agent");
      const wrong = refusal(what);
      if (wrong) return fail(wrong);
      if (!image) return fail("this installation has no desktop image: none is configured");
      for (;;) {
        if (stopped) return fail("the service is stopping");
        const held = desktops.get(key);
        if (!held) break;
        if (held.closing || held.stop.signal.aborted) {
          if (!(await retire(key, held, "it was still to be removed"))) return fail("your last desktop could not be closed yet: try again in a moment");
          continue;
        }
        // One chat keeps what it does and the other does not: they never share a desktop.
        if (held.temporary !== (what.temporary === true)) {
          return fail(held.temporary ? "a temporary chat's desktop is open for this agent: close it before opening one here" : "a desktop of a normal chat is open for this agent, and a temporary chat does not share it: close it there first");
        }
        const opened = await held.opening;
        return opened.ok ? { ok: true, already: true, desktop: view(held) } : opened;
      }
      // Counted and claimed with nothing awaited between, so of two openings at once one is refused.
      if (desktops.size + leftovers.size >= atOnce) return fail(`this installation runs at most ${atOnce} desktop${atOnce === 1 ? "" : "s"} at once, and none is free: try again when one has closed`);
      const free = availableMemoryGB();
      if (free < floorGb) return fail(`no desktop is opened now: ${free.toFixed(1)} GB of memory is free, below the ${floorGb} GB this machine keeps: try again later`);
      const entry = {
        userId: owner.userId, voice: owner.voice, email: what.email, token: randomBytes(32).toString("hex"), handle: null, openedAt: now(), lastUse: now(), calls: 0, ready: false, closing: null, stop: new AbortController(), opening: null,
        document: undefined, app: undefined, source: null, replace: false, as: undefined, out: { made: new Map(), last: null, lost: false }, temporary: what.temporary === true,
        /** Name -> the digest of bytes that are in the folder, and name -> what was last read of each file of the desktop. */
        safe: new Map(), seen: new Map(), drafted: null, queue: Promise.resolve(), looking: false, unkept: null,
        /** What the tools keep of this opening (`desktop-tools.mjs`): it goes with the desktop. */
        notes: {},
      };
      desktops.set(key, entry);
      entry.opening = start(key, entry, what);
      const opened = await entry.opening;
      if (opened.ok && entry.stop.signal.aborted) return fail("the desktop was closed while it was opening");
      return opened.ok ? { ok: true, desktop: view(entry) } : opened;
    },

    state(owner) {
      const entry = mine(owner);
      return entry ? { ok: true, open: true, desktop: view(entry) } : { ok: true, open: false };
    },

    /** An object of this opening's own, for whoever acts on it to keep what it last saw: gone with the desktop, and null where the owner has none. */
    notes: (owner) => mine(owner)?.notes ?? null,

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
      return asked(keyOf(owner), entry, { method, path, body, type, timeoutMs: Math.min(timeoutMs, CALL_MS), maxBytes: Math.min(maxBytes, ANSWER_BYTES) });
    },

    /** A file of the owner's desktop's documents, by default the one it was opened on, as the desktop gives it: its content, never trusted. */
    async read(owner, name) {
      const entry = mine(owner);
      if (!entry?.ready) return fail(NO_DESKTOP);
      const file = name ?? entry.document;
      if (!documentName(file)) return fail("name a file of the desktop's documents");
      const answer = await asked(keyOf(owner), entry, { path: `/document?${new URLSearchParams({ name: file })}`, timeoutMs: CALL_MS, maxBytes: DESKTOP_DOCUMENT_BYTES });
      if (!answer.ok) return answer;
      return answer.status === 200 ? { ok: true, name: file, content: answer.body } : fail("the desktop has no file of that name that can be read");
    },

    /**
     * Copies what was saved in the app into the voice's folder, by the saving rule the desktop was opened with: `{ ok: true, path, size, replaced }`, `updated` where the file an earlier copy
     * made was written again, `why` where the result is not the file one would expect, and `notCopied` naming other saved files of the desktop.
     * @param {{ userId: string, voice: string }} owner
     * @param {{ file?: string }} [options] `file` names one of the desktop's files; else the newest one saved
     */
    async copyBack(owner, { file } = {}) {
      if (desktops.get(keyOf(owner))?.closing) return fail("your desktop is closing: what was not copied back is kept as a draft");
      const entry = mine(owner);
      if (!entry) return fail(NO_DESKTOP);
      if (!entry.ready) return fail("your desktop is still opening");
      if (file !== undefined && !documentName(file)) return fail("name a file of the desktop's documents");
      entry.calls += 1;
      try {
        return await serial(entry, async () => {
          const { found, others } = await unsaved(entry, (request) => ask(entry, request), { only: file, fresh: true });
          if (!found) return fail("nothing to copy: nothing was saved in the app since the file was opened or last copied back (save it there first)");
          if (found.bytes.length === 0) return fail("the saved file is empty: nothing was copied");
          const answer = await copyInto(workspace, owner, entry, found);
          if (!answer.ok) return answer;
          entry.safe.set(found.name, found.sha256);
          entry.drafted = null;
          if (!entry.temporary) await drafts.remove(owner);
          return others.length ? { ...answer, notCopied: others.map(shownName) } : answer;
        });
      } catch (error) {
        if (entry.stop.signal.aborted) return fail("the desktop was closed");
        log({ level: "warn", msg: "a file could not be copied out of a desktop", voice: entry.voice, error: error.message });
        return fail(error.said ? error.message : error.name === "TimeoutError" ? "the desktop did not answer in time" : "the file could not be copied out of the desktop");
      } finally {
        entry.calls -= 1;
        entry.lastUse = now();
      }
    },

    /** Closes the owner's desktop; `draft` says what of its saved work is kept and was not copied back, `warning` that some could not be kept. */
    async close(owner) {
      const entry = mine(owner);
      if (!entry) return fail(NO_DESKTOP);
      if (!(await retire(keyOf(owner), entry, "closed by its owner"))) return fail("the desktop could not be removed yet: the service keeps trying");
      const kept = entry.temporary ? null : await drafts.read(owner);
      const lost = entry.unkept !== null && !entry.temporary ? { warning: `what was saved in the app last could not be kept as a draft${entry.unkept}` } : {};
      return { ok: true, ...(kept ? { draft: draftView(kept) } : {}), ...lost };
    },

    /**
     * Closes every desktop of one person: those still opening, and whatever the runtime still holds of theirs from before. Answers how many there were; throws when one could not be
     * removed, so that whoever asked asks again.
     */
    async closePerson(userId) {
      await swept;
      const theirs = [...desktops].filter(([, entry]) => entry.userId === userId);
      const closed = await Promise.all(theirs.map(([key, entry]) => retire(key, entry, "their access ended")));
      for (const handle of await unheld()) {
        if (handle.startsWith(`u-${userId}/`)) closed.push(await remove(handle));
      }
      if (closed.includes(false)) throw new Error("a desktop of theirs could not be removed");
      return closed.length;
    },

    /** Closes everything and opens nothing more: the service is stopping, and leaves no desktop of this tenant behind. */
    async stopAll() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...desktops].map(([key, entry]) => retire(key, entry, "the service stops")));
      await sweep({ attempts: 1 }).catch((error) => log({ level: "warn", msg: "the leftover desktops could not be listed", error: error.message }));
    },

    /** Removes what a service that died left: every desktop the runtime still holds that is none of these. An opening waits for it. */
    sweep,
  };
}
