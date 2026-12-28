// The workspace store: one private file area per person, one folder per voice inside it (docs/develop/servers/workspace.md).
//
//   <dir>/people/u-<user id>/files/<voice>/...     what the voice's tools, and the person on the Files page, see
//   <dir>/people/u-<user id>/trash/<voice>/<id>/   a deleted or overwritten item (`item`) and where it came from (`meta.json`)
//
// Who is calling comes only from the signed identity (`caller = { userId, voice? }`, `serviceAccess`): a call with a voice sees
// that voice's folder and paths are relative to it; a call with no voice is the person acting on the Files page, sees every
// voice folder, and a path starts with the voice's name. No path argument can name another person or, for a voice, another
// voice. A path that leaves the folder (`..`, an absolute path) or crosses a symlink is refused, and so is a write that
// would take the person's files past the quota. Every answer is `{ ok: true, ... }` or `{ ok: false, error }`.
import { DESKTOP_DIR, DRAFT_DIR } from "./desktop-shape.mjs";
import { SANDBOX_CHECK_MARK, SANDBOX_SCRATCH } from "./sandbox-shape.mjs";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsc } from "node:fs";
import { dirname, join } from "node:path";
import { readNoFollow, settleSnapshot, takeSnapshot } from "./run-snapshot.mjs";
import { SANDBOX_PERSON, SANDBOX_VOICE } from "./sandbox-shape.mjs";
import { imageTypeOf } from "./image.mjs";

export const DEFAULTS = {
  quotaBytes: 5 * 1024 ** 3,
  maxTextBytes: 1024 * 1024,
  maxBinaryBytes: 8 * 1024 * 1024,
  // The picture is shrunk before it leaves the service (`image.mjs`), so what the model receives does not grow with this cap: a phone photo is
  // often over 5 MiB, and 25 MiB is the cap every other file path of the workspace already has.
  maxImageBytes: 25 * 1024 * 1024,
  // A file saved by the browser guard (`save`): the bytes come over HTTP from a browser mount, never through a tool result, so they are not held to the MCP caps.
  maxSaveBytes: 25 * 1024 * 1024,
  trashDays: 30,
  // How long a voice's own write waits for its own run to end (see `ownRunEnded`): the run's remaining time plus `runSettleMs` for the kill, the log, the removal of the container and the settling of the
  // snapshot, and never more than `runWaitMs`. The cap is what a tool call is worth holding: a run may be allowed far longer, and the voice is told to come back rather than the call hanging past it.
  runWaitMs: 120_000,
  runSettleMs: 15_000,
  listLimit: 1000,
  searchLimit: 100,
  searchFiles: 5000,
};
const VOICE = new RegExp(`^${SANDBOX_VOICE}$`);
const PERSON = new RegExp(`^${SANDBOX_PERSON}$`);
const MAX_PATH = 1024;
const MAX_DEPTH = 32;

const fail = (error) => ({ ok: false, error });
const CHANGED = Object.freeze({ ok: false, changed: true, error: "that file changed, moved or went away since it was read" });
const FS_ERRORS = { ENOENT: "not found", ENOTDIR: "a parent of that path is not a folder", EISDIR: "that is a folder", EEXIST: "something is already there", ENOTEMPTY: "the target folder is not empty", EINVAL: "that move is not possible", ELOOP: "that path crosses a symlink", EXDEV: "that move crosses a filesystem", ENOSPC: "the disk is full" };
const fsFail = (error) => fail(FS_ERRORS[error?.code] ?? `the filesystem refused it (${error?.code ?? "error"})`);

/** What the caller sees of a stat. */
const describe = (path, st) => ({ path, type: st.isDirectory() ? "folder" : st.isFile() ? "file" : "other", size: st.isFile() ? st.size : 0, modifiedAt: st.mtime.toISOString() });

async function usedBytes(dir) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await usedBytes(path);
    else total += (await lstat(path).catch(() => null))?.size ?? 0;
  }
  return total;
}

const looksBinary = (buffer) => buffer.includes(0);
/**
 * A file with a second name on disk (a hard link). The service never makes one in a folder and a run cannot link across its two mounts, so one that is there was put there from outside the folder
 * and may share its bytes with a file of another person or voice: like a symlink, it is not read, listed or searched. (The temporary file of a write has two names for an instant, and is never resolved.)
 */
const hasTwoNames = (st) => st?.isFile() && st.nlink > 1;
const LINKED = "that file is hard-linked to another name: it is refused like a symlink";
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** How many entries the measure of a check's directory walks before it counts as over: an installed tree of dependencies is large. */
const CHECK_ENTRIES = 2_000_000;
/** The caps of an offline run's directory, in and out. */
export const SCRATCH = Object.freeze({ entries: 5000, files: 50, inputs: 10, depth: 2, fileBytes: 25 * 1024 ** 2, totalBytes: 50 * 1024 ** 2, runBytes: 500 * 1024 ** 2 });
/** What an offline run's files may be called to be copied back: documents, sheets, pages and pictures. */
const SCRATCH_TYPES = /\.(?:md|txt|csv|tsv|json|css|xml|ya?ml|docx|xlsx|pptx|odt|ods|odp|pdf|png|jpe?g|gif|webp|ics|eml)$/i;
/** Control characters and the ones that change how a name reads (bidirectional marks among them). Not the joiners (U+200C, U+200D), which spell an emoji or a word of some scripts. */
export const UNREADABLE_NAME = /(?![\u200C\u200D])[\p{Cc}\p{Cf}]/u;

/**
 * Walks what an offline run left. `bytes` is Infinity when something cannot be read or there are too many entries to count, so a
 * folder the run shut counts as over the cap. `reopen`, only once the container is gone, opens every folder to the service first
 * (the run's user is the service's own): while it runs, a folder could be swapped for a link between the listing and the change.
 */
async function walkTree(dir, { reopen = false, maxEntries = SCRATCH.entries } = {}, seen = { entries: 0, bytes: 0 }) {
  let entries;
  try {
    if (reopen) await chmod(dir, 0o777).catch(() => {});
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") seen.bytes = Infinity;
    return seen;
  }
  for (const entry of entries) {
    seen.entries += 1;
    if (seen.entries > maxEntries) seen.bytes = Infinity;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walkTree(path, { reopen, maxEntries }, seen);
    else {
      // A file that is listed and cannot be looked at (a folder that can be read and not entered) counts as over the cap too.
      seen.bytes += await lstat(path).then((st) => st.size, (error) => (error.code === "ENOENT" ? 0 : Infinity));
    }
  }
  return seen;
}

/** Removes a tree an offline run had its hands on. */
async function removeTree(dir) {
  await walkTree(dir, { reopen: true });
  await rm(dir, { recursive: true, force: true });
}

const SCRATCH_FOLDER = /^Vera\/[^/.\\][^/\\]{0,80}$/;

export function createWorkspace({ dir, quotaBytes = DEFAULTS.quotaBytes, maxTextBytes = DEFAULTS.maxTextBytes, maxBinaryBytes = DEFAULTS.maxBinaryBytes, maxImageBytes = DEFAULTS.maxImageBytes, maxSaveBytes = DEFAULTS.maxSaveBytes, trashDays = DEFAULTS.trashDays, runWaitMs = DEFAULTS.runWaitMs, runSettleMs = DEFAULTS.runSettleMs, now = Date.now, beforeMove = null }) {
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  // The voices (`<user id>/<voice>`) that have a sandbox run in progress: code in a container is writing their folder, and can swap a folder for a symlink between the service's check and its use of
  // a path. Every tool that names such a folder is refused (409) until the run is settled, so no check-then-use of a path races the run.
  // Each has the promise that settles when the run is settled (`ended`, resolved by `finish`) and when it must be over by (`endsBy`, `Infinity` when unknown).
  const running = new Map();
  const busy = (caller, voice) => running.has(`${caller.userId}/${voice}`);
  const leave = (key) => {
    const entry = running.get(key);
    running.delete(key);
    entry?.finish();
  };

  /**
   * Waits for a run (`{ ended, endsBy }`) to end, for its remaining time plus `runSettleMs`, never more than `runWaitMs`.
   * @returns {Promise<null | number>} null when it ended in time, else the seconds waited (at least 1)
   */
  async function waitForEnd(entry) {
    const waitMs = Math.max(0, Math.min(runWaitMs, entry.endsBy - Date.now() + runSettleMs));
    const started = Date.now();
    let timer;
    const ended = await Promise.race([entry.ended.then(() => true), new Promise((done) => (timer = setTimeout(done, waitMs, false)))]);
    clearTimeout(timer);
    return ended ? null : Math.max(1, Math.round((Date.now() - started) / 1000));
  }

  /**
   * A write a voice makes while its own run goes (the model sent `workspace_run` and `workspace_write` in one step) waits for that run to end instead of failing at once. The wait is for the run's
   * settling (`endRun`: its output synced back and the trash filled), so the write lands after the run's own changes and neither clobbers the other; the folder is never open to a tool while the container
   * may write it. Only a voice's own mutating calls wait: a read and the person on the Files page are still refused at once (the page must not hang, and a read has nothing to wait for).
   * @returns {Promise<null | { ok: false, status: 409, error: string }>} null when there is no run or it ended in time
   */
  async function ownRunEnded(caller) {
    if (typeof caller?.userId !== "string" || !caller.voice) return null;
    const entry = running.get(`${caller.userId}/${caller.voice}`);
    if (!entry) return null;
    const seconds = await waitForEnd(entry);
    if (seconds === null) return null;
    return { ok: false, status: 409, error: `409: this agent's own run is still in progress and its files are in use; waited about ${seconds} s for it to end: try again when it has ended` };
  }

  /**
   * Where `path` is for this caller, with every existing component checked not to be a symlink.
   * @returns {Promise<{ ok: true, voice: string|null, segs: string[], abs: string, person: string, st: import("node:fs").Stats|null } | { ok: false, error: string }>}
   */
  async function resolve(caller, path, { allowEmpty = true, duringRun = false } = {}) {
    if (typeof caller?.userId !== "string" || caller.userId === "") return fail("no person");
    if (path === undefined || path === null) path = "";
    if (typeof path !== "string") return fail("path must be a string");
    if (path.length > MAX_PATH || path.includes("\0")) return fail("that path is not allowed");
    if (path.startsWith("/") || path.startsWith("\\") || path.includes("\\")) return fail("path must be relative to your folder");
    const segs = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") return fail("path must stay inside your folder");
      segs.push(part);
    }
    if (segs.length > MAX_DEPTH) return fail("that path is too deep");
    let voice = caller.voice ?? null;
    if (voice !== null && !VOICE.test(voice)) return fail("no agent folder");
    if (voice === null && segs.length > 0) {
      voice = segs.shift();
      if (!VOICE.test(voice)) return fail("a path starts with an agent's name");
    }
    // `segs` is now relative to the voice's folder; for a person-level call with an empty path `voice` is null: the root of all folders.
    const person = join(root, "people", `u-${caller.userId}`);
    const chain = [person, join(person, "files"), ...(voice ? [join(person, "files", voice)] : [])];
    const base = chain[chain.length - 1];
    let abs = base;
    for (const seg of segs) {
      abs = join(abs, seg);
      chain.push(abs);
    }
    if (voice && !duringRun && busy(caller, voice)) return { ok: false, status: 409, error: "409: a run of this agent is in progress and its files are in use: try again when it has ended" };
    if (!allowEmpty && segs.length === 0) return fail("that names a whole folder");
    let st = null;
    for (let i = 0; i < chain.length; i++) {
      let here;
      try {
        here = await lstat(chain[i]);
      } catch (error) {
        if (error.code === "ENOENT") {
          st = null;
          break;
        }
        return fsFail(error);
      }
      if (here.isSymbolicLink()) return fail("that path crosses a symlink");
      if (i < chain.length - 1 && !here.isDirectory()) return fail("a parent of that path is not a folder");
      st = here;
    }
    return { ok: true, voice, segs, abs, person, st };
  }

  const shownPath = (caller, voice, segs) => (caller.voice ? segs.join("/") : [voice, ...segs].filter(Boolean).join("/"));

  /** Makes the parent folders of `abs` (they exist as real folders or are new). */
  const ensureParent = (abs) => mkdir(dirname(abs), { recursive: true });

  async function toTrash(person, voice, segs, abs) {
    const id = `${new Date(now()).toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
    const slot = join(person, "trash", voice, id);
    await mkdir(slot, { recursive: true });
    try {
      // Where it came from is written before it is moved: a full disk leaves the file where it was, never in a slot that does not say what it is.
      await writeFile(join(slot, "meta.json"), JSON.stringify({ path: segs.join("/"), deletedAt: new Date(now()).toISOString() }));
      await rename(abs, join(slot, "item"));
    } catch (error) {
      await rm(slot, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  async function purgeTrash(person) {
    const cutoff = now() - trashDays * 86_400_000;
    // The snapshot of a run the service did not live to settle: kept as long as the trash, since it may hold what that run deleted.
    for (const name of await readdir(join(person, "snap")).catch(() => [])) {
      const at = (await stat(join(person, "snap", name)).catch(() => null))?.mtimeMs;
      if (at !== undefined && at < cutoff) await rm(join(person, "snap", name), { recursive: true, force: true });
    }
    let voices;
    try {
      voices = await readdir(join(person, "trash"));
    } catch {
      return;
    }
    for (const voice of voices) {
      const slots = await readdir(join(person, "trash", voice)).catch(() => []);
      for (const slot of slots) {
        const at = Date.parse((await readFile(join(person, "trash", voice, slot, "meta.json"), "utf8").then(JSON.parse, () => null))?.deletedAt ?? "");
        if (!Number.isNaN(at) && at < cutoff) await rm(join(person, "trash", voice, slot), { recursive: true, force: true });
      }
    }
  }

  /**
   * Writes `buffer` at the resolved file path, the old file going to the trash; refuses past the quota.
   * `exclusive`: the name must be free at the moment the file lands (a hard link of the finished temporary file, which fails when anything is there), so two writers of one name cannot replace each other unseen.
   */
  async function put(caller, target, buffer, { exclusive = false, expect } = {}) {
    const { voice, segs, abs, person, st } = target;
    if (!voice || segs.length === 0) return fail("a file goes inside an agent's folder");
    if (st && !st.isFile()) return fail("that is a folder");
    const used = await usedBytes(join(person, "files"));
    if (used - (st?.size ?? 0) + buffer.length > quotaBytes) return fail(`that would take your files past the ${quotaBytes} byte quota (${used} used)`);
    const temp = join(dirname(abs), `.ws-${randomBytes(6).toString("hex")}.tmp`);
    try {
      await ensureParent(abs);
      await writeFile(temp, buffer, { flag: "wx", mode: 0o600 });
      let trashed = null;
      if (exclusive) {
        await link(temp, abs);
        await rm(temp, { force: true });
      } else {
        // Looked at last of all, just before the old file goes: the one replaced is the one the caller read.
        if (expect !== undefined) {
          const held = st ? await plainBytes(abs, maxSaveBytes) : null;
          if (!held || createHash("sha256").update(held).digest("hex") !== expect) {
            await rm(temp, { force: true });
            return CHANGED;
          }
        }
        if (st) trashed = await toTrash(person, voice, segs, abs);
        await rename(temp, abs);
      }
      purgeTrash(person).catch(() => {});
      return { ok: true, path: shownPath(caller, voice, segs), size: buffer.length, ...(trashed ? { previousVersion: trashed } : {}) };
    } catch (error) {
      await rm(temp, { force: true });
      return fsFail(error);
    }
  }

  /** Every regular file with one name under `base`, as paths relative to it: no link, no device, no hidden name, at most `SCRATCH.depth` deep. */
  async function plainFiles(base, rel = "", depth = 0, found = { files: [], skipped: [] }) {
    for (const entry of await readdir(join(base, rel), { withFileTypes: true }).catch(() => [])) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (found.files.length + found.skipped.length >= SCRATCH.entries) break;
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && depth < SCRATCH.depth) await plainFiles(base, path, depth + 1, found);
      else if (entry.isFile()) found.files.push(path);
      else found.skipped.push(path);
    }
    return found;
  }

  /** The bytes of `abs` when it is a regular file of one name and at most `max` bytes, opened without following a link; else null. */
  async function plainBytes(abs, max) {
    const handle = await open(abs, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK).catch(() => null);
    if (!handle) return null;
    try {
      const st = await handle.stat();
      return st.isFile() && !hasTwoNames(st) && st.size <= max ? await handle.readFile() : null;
    } finally {
      await handle.close();
    }
  }

  const scratchRoot = join(root, SANDBOX_SCRATCH);
  const personDirs = (userId) => [join(root, "people", `u-${userId}`), join(root, DESKTOP_DIR, `u-${userId}`), join(root, DRAFT_DIR, `u-${userId}`)];

  const decode = (content, encoding) => {
    if (typeof content !== "string") return fail("content must be a string");
    if (encoding === "base64") {
      if (!BASE64.test(content) || content.length % 4 !== 0) return fail("content is not valid base64");
      const buffer = Buffer.from(content, "base64");
      return buffer.length > maxBinaryBytes ? fail(`binary content is capped at ${maxBinaryBytes} bytes`) : { ok: true, buffer };
    }
    if (encoding !== undefined && encoding !== "utf8") return fail("encoding is utf8 or base64");
    const buffer = Buffer.from(content, "utf8");
    return buffer.length > maxTextBytes ? fail(`text content is capped at ${maxTextBytes} bytes; write it in parts or as base64 up to ${maxBinaryBytes}`) : { ok: true, buffer };
  };

  return {
    /** Removes everything a person has here (their folders, trash, sandbox home, snapshots, desktop drafts and what a desktop of theirs left), by account id; true when there was anything. */
    async erasePerson(userId) {
      if (typeof userId !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(userId) || userId === "." || userId === "..") throw new Error("erasing needs an account id");
      let found = false;
      for (const person of personDirs(userId)) {
        if (!(await lstat(person).then(() => true, () => false))) continue;
        await rm(person, { recursive: true, force: true });
        found = true;
      }
      return found;
    },

    /** Whether anything of this account is still here. */
    async holdsPerson(userId) {
      for (const person of personDirs(userId)) if (await lstat(person).then(() => true, () => false)) return true;
      return false;
    },

    /** Waits for a run `{ ended, endsBy }` to end within the same bound as a voice's own write: null when it did, else the seconds waited. */
    waitForEnd,

    /** `markEmpty` adds `empty` to each folder entry (the Files page's tree); it is the caller's in code, never a tool argument. */
    async list(caller, { path } = {}, { markEmpty = false } = {}) {
      const r = await resolve(caller, path);
      if (!r.ok) return r;
      if (!r.st) return r.segs.length === 0 ? { ok: true, path: shownPath(caller, r.voice, r.segs), entries: [], truncated: false } : fail("not found");
      if (!r.st.isDirectory()) return fail("that is a file, not a folder");
      const names = (await readdir(r.abs)).filter((n) => !n.startsWith(".ws-")).sort();
      const entries = [];
      for (const name of names.slice(0, DEFAULTS.listLimit)) {
        const st = await lstat(join(r.abs, name)).catch(() => null);
        if (!st || st.isSymbolicLink() || hasTwoNames(st)) continue;
        const { path: _p, ...rest } = describe(name, st);
        if (markEmpty && st.isDirectory()) rest.empty = !(await readdir(join(r.abs, name)).catch(() => [])).some((n) => !n.startsWith(".ws-"));
        entries.push({ name, ...rest });
      }
      return { ok: true, path: shownPath(caller, r.voice, r.segs), entries, truncated: names.length > DEFAULTS.listLimit };
    },

    async stat(caller, { path } = {}) {
      const r = await resolve(caller, path);
      if (!r.ok) return r;
      if (!r.st || hasTwoNames(r.st)) return fail("not found");
      return { ok: true, ...describe(shownPath(caller, r.voice, r.segs), r.st) };
    },

    async read(caller, { path, offset = 0, length, encoding } = {}) {
      const r = await resolve(caller, path, { allowEmpty: false });
      if (!r.ok) return r;
      if (!r.st) return fail("not found");
      if (!r.st.isFile()) return fail("that is a folder; use workspace_list");
      if (hasTwoNames(r.st)) return fail(LINKED);
      if (encoding !== undefined && encoding !== "utf8" && encoding !== "base64") return fail("encoding is utf8 or base64");
      if (!Number.isInteger(offset) || offset < 0) return fail("offset must be a non-negative integer");
      const cap = encoding === "base64" ? maxBinaryBytes : maxTextBytes;
      if (length !== undefined && (!Number.isInteger(length) || length < 1)) return fail("length must be a positive integer");
      const want = Math.min(length ?? cap, cap);
      const handle = await open(r.abs, fsc.O_RDONLY | fsc.O_NOFOLLOW).catch((e) => e);
      if (handle instanceof Error) return fsFail(handle);
      try {
        const buffer = Buffer.alloc(Math.min(want, Math.max(0, r.st.size - offset)));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        const chunk = buffer.subarray(0, bytesRead);
        const more = offset + bytesRead < r.st.size;
        if (encoding === "base64") return { ok: true, encoding, size: r.st.size, offset, bytes: bytesRead, truncated: more, content: chunk.toString("base64") };
        if (looksBinary(chunk)) return fail("that file is binary; read it with encoding base64");
        return { ok: true, encoding: "utf8", size: r.st.size, offset, bytes: bytesRead, truncated: more, content: chunk.toString("utf8") };
      } finally {
        await handle.close();
      }
    },

    /**
     * A whole file's bytes, for the HTTP route that hands it to another tool (`file-http.mjs`). Refused with 413 past `maxBytes`, checked on the size the
     * folder holds and again on the handle the bytes are read through (opened without following a symlink), so a file that grew is not read whole.
     */
    async readFile(caller, { path, maxBytes } = {}) {
      const r = await resolve(caller, path, { allowEmpty: false });
      if (!r.ok) return r;
      if (!r.st) return fail("not found");
      if (!r.st.isFile()) return fail("that is a folder, not a file");
      if (hasTwoNames(r.st)) return fail(LINKED);
      const tooBig = (size) => ({ ok: false, status: 413, error: `that file is ${size} bytes, over the ${maxBytes} bytes a file can be handed to another tool` });
      if (r.st.size > maxBytes) return tooBig(r.st.size);
      const handle = await open(r.abs, fsc.O_RDONLY | fsc.O_NOFOLLOW).catch((e) => e);
      if (handle instanceof Error) return fsFail(handle);
      try {
        const st = await handle.stat();
        if (!st.isFile()) return fail("that is a folder, not a file");
        if (hasTwoNames(st)) return fail(LINKED);
        if (st.size > maxBytes) return tooBig(st.size);
        const buffer = Buffer.alloc(st.size);
        let read = 0;
        while (read < buffer.length) {
          const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        return { ok: true, path: shownPath(caller, r.voice, r.segs), size: read, modifiedAt: st.mtime.toISOString(), buffer: buffer.subarray(0, read) };
      } finally {
        await handle.close();
      }
    },

    /**
     * An image of the voice's folder for the model to see: png, jpeg, webp or gif by its first bytes (never the name), up to `maxImageBytes`.
     * Read through `readFile`, so the path rules and the no-symlink open are the ones every file tool has.
     */
    async readImage(caller, { path } = {}) {
      const r = await this.readFile(caller, { path, maxBytes: maxImageBytes });
      if (!r.ok) return r.status === 413 ? fail(`that image is over ${maxImageBytes} bytes, too big to look at; make a smaller copy with workspace_run`) : r;
      const mimeType = imageTypeOf(r.buffer);
      if (!mimeType) return fail("that file is not a png, jpeg, webp or gif image; read text with workspace_read");
      return { ...r, mimeType };
    },

    async write(caller, { path, content, encoding } = {}) {
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const target = await resolve(caller, path, { allowEmpty: false });
      if (!target.ok) return target;
      const data = decode(content, encoding);
      if (!data.ok) return data;
      return put(caller, target, data.buffer);
    },

    /**
     * Saves bytes that came from a browser mount (`save.mjs`) as a new file of the caller's folder, up to `maxSaveBytes`. A name already taken is refused (409) unless
     * `overwrite` says to replace it, and then the old file goes to the trash like any overwrite. With `expect` (the SHA-256 of the file as the caller read it) it replaces that file and
     * nothing else: one that changed, moved or went away is left alone and the answer says `changed`. A name that is taken says `taken`.
     */
    async save(caller, { path, buffer, overwrite = false, expect } = {}) {
      if (!caller?.voice) return fail("a file is saved into an agent's folder");
      if (!Buffer.isBuffer(buffer)) return fail("no content");
      if (buffer.length > maxSaveBytes) return { ok: false, status: 413, error: `a saved file is capped at ${maxSaveBytes} bytes` };
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const target = await resolve(caller, path, { allowEmpty: false });
      if (!target.ok) return expect !== undefined && target.status !== 409 ? CHANGED : target;
      if (target.st && !overwrite) return { ok: false, status: 409, taken: true, error: `${shownPath(caller, target.voice, target.segs)} already exists: save under another name, or say overwrite to replace it (the old file goes to the trash)` };
      if (expect !== undefined && !target.st?.isFile()) return CHANGED;
      const saved = await put(caller, target, buffer, { exclusive: !overwrite, expect });
      return !saved.ok && !overwrite && /already there/.test(saved.error) ? { ...saved, status: 409, taken: true, error: `${shownPath(caller, target.voice, target.segs)} already exists: save under another name, or say overwrite to replace it` } : saved;
    },

    async edit(caller, { path, find, replace } = {}) {
      if (typeof find !== "string" || find === "" || typeof replace !== "string") return fail("find (not empty) and replace must be strings");
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const target = await resolve(caller, path, { allowEmpty: false });
      if (!target.ok) return target;
      if (!target.st) return fail("not found");
      if (!target.st.isFile()) return fail("that is a folder");
      if (hasTwoNames(target.st)) return fail(LINKED);
      if (target.st.size > maxTextBytes) return fail(`only files up to ${maxTextBytes} bytes can be edited`);
      const text = (await readNoFollow(target.abs))?.toString("utf8");
      if (text === undefined || text === null) return fail("not found");
      const at = text.indexOf(find);
      if (at === -1) return fail("find does not occur in the file");
      if (text.indexOf(find, at + find.length) !== -1) return fail("find occurs more than once; make it longer so it matches one place");
      const next = Buffer.from(text.slice(0, at) + replace + text.slice(at + find.length), "utf8");
      if (next.length > maxTextBytes) return fail(`the edited file would pass ${maxTextBytes} bytes`);
      return put(caller, target, next);
    },

    async move(caller, { from, to } = {}) {
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const a = await resolve(caller, from, { allowEmpty: false });
      if (!a.ok) return a;
      const b = await resolve(caller, to, { allowEmpty: false });
      if (!b.ok) return b;
      if (!a.st) return fail("not found");
      if (b.st) return fail("something is already at the destination");
      if (!b.voice || b.segs.length === 0) return fail("the destination goes inside an agent's folder");
      // Test seam: runs between the checks above and the move, where something else may take the destination (a second submit of the same move, a voice's write).
      await beforeMove?.({ from: a.abs, to: b.abs });
      try {
        await ensureParent(b.abs);
        // The last step takes the name or fails, never replaces: `rename` would silently overwrite what appeared at the destination since the check, with nothing in the trash.
        if (a.st.isDirectory()) {
          await mkdir(b.abs);
          try {
            await rename(a.abs, b.abs);
          } catch (error) {
            await rmdir(b.abs).catch(() => {});
            throw error;
          }
        } else {
          await link(a.abs, b.abs);
          await rm(a.abs);
        }
      } catch (error) {
        return error?.code === "EEXIST" ? fail("something is already at the destination") : fsFail(error);
      }
      return { ok: true, from: shownPath(caller, a.voice, a.segs), to: shownPath(caller, b.voice, b.segs) };
    },

    async delete(caller, { path } = {}) {
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const r = await resolve(caller, path, { allowEmpty: false });
      if (!r.ok) return r;
      if (!r.st) return fail("not found");
      try {
        const trashId = await toTrash(r.person, r.voice, r.segs, r.abs);
        purgeTrash(r.person).catch(() => {});
        return { ok: true, path: shownPath(caller, r.voice, r.segs), trashId };
      } catch (error) {
        return fsFail(error);
      }
    },

    async search(caller, { query, path } = {}) {
      if (typeof query !== "string" || query === "") return fail("query must be a non-empty string");
      const r = await resolve(caller, path);
      if (!r.ok) return r;
      if (!r.st) return r.segs.length === 0 ? { ok: true, matches: [], truncated: false } : fail("not found");
      const needle = query.toLowerCase();
      const matches = [];
      let visited = 0;
      let truncated = false;
      const walk = async (abs, voice, segs) => {
        if (matches.length >= DEFAULTS.searchLimit || visited >= DEFAULTS.searchFiles) {
          truncated = true;
          return;
        }
        const st = await lstat(abs).catch(() => null);
        if (!st || st.isSymbolicLink() || hasTwoNames(st)) return;
        if (st.isDirectory()) {
          for (const name of (await readdir(abs).catch(() => [])).sort()) {
            if (name.startsWith(".ws-")) continue;
            if (voice === null && busy(caller, name)) continue;
            await walk(join(abs, name), voice ?? name, voice === null ? [] : [...segs, name]);
          }
          return;
        }
        if (!st.isFile() || voice === null) return;
        visited++;
        const shown = shownPath(caller, voice, segs);
        if (segs[segs.length - 1].toLowerCase().includes(needle)) matches.push({ path: shown, match: "name" });
        if (st.size > maxTextBytes) return;
        const buffer = await readFile(abs).catch(() => null);
        if (!buffer || looksBinary(buffer)) return;
        const lines = buffer.toString("utf8").split("\n");
        for (let i = 0; i < lines.length && matches.length < DEFAULTS.searchLimit; i++) {
          if (lines[i].toLowerCase().includes(needle)) matches.push({ path: shown, line: i + 1, text: lines[i].slice(0, 200) });
        }
      };
      await walk(r.abs, r.voice, r.segs);
      return { ok: true, matches, truncated };
    },

    /** The trash of the caller's folder (a voice) or of every folder (the person): `{ id, voice, path, deletedAt }`, newest first. */
    async trash(caller) {
      const r = await resolve(caller, "");
      if (!r.ok) return r;
      const items = [];
      for (const voice of caller.voice ? [caller.voice] : await readdir(join(r.person, "trash")).catch(() => [])) {
        for (const id of await readdir(join(r.person, "trash", voice)).catch(() => [])) {
          const meta = await readFile(join(r.person, "trash", voice, id, "meta.json"), "utf8").then(JSON.parse, () => null);
          if (meta) items.push({ id, voice, path: meta.path, deletedAt: meta.deletedAt });
        }
      }
      return { ok: true, items: items.sort((x, y) => (x.deletedAt < y.deletedAt ? 1 : -1)) };
    },

    /** Puts a trashed item back where it was (a voice restores only from its own trash). The place must be free. */
    async restore(caller, { id, voice: named } = {}) {
      const waited = await ownRunEnded(caller);
      if (waited) return waited;
      const r = await resolve(caller, "");
      if (!r.ok) return r;
      const voice = caller.voice ?? named;
      if (typeof voice !== "string" || !VOICE.test(voice) || typeof id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(id)) return fail("name the trash item (and, as the person, its agent)");
      const slot = join(r.person, "trash", voice, id);
      const meta = await readFile(join(slot, "meta.json"), "utf8").then(JSON.parse, () => null);
      if (!meta) return fail("not found");
      const target = await resolve(caller.voice ? caller : { ...caller, voice: undefined }, caller.voice ? meta.path : `${voice}/${meta.path}`, { allowEmpty: false });
      if (!target.ok) return target;
      if (target.st) return fail("something is already at the original place");
      try {
        await ensureParent(target.abs);
        await rename(join(slot, "item"), target.abs);
        await rm(slot, { recursive: true, force: true });
      } catch (error) {
        return fsFail(error);
      }
      return { ok: true, path: shownPath(caller, voice, meta.path.split("/")) };
    },

    /**
     * Gets a voice's folder and home ready for one sandbox run and snapshots the folder, so what the run deletes or rewrites can go to the trash (`endRun`). Refused for a call with no voice (the
     * Files page runs nothing), for a person at their quota, and for a home still over `homeBytes` after its caches are cleared.
     * @returns {Promise<{ ok: true, run: { files: string, home: string, voice: string, person: string, snap: string, manifest: Map<string, object> } } | { ok: false, error: string }>}
     */
    async beginRun(caller, { homeBytes, seconds }) {
      if (!caller?.voice) return fail("a run belongs to an agent");
      if (typeof caller.userId !== "string" || !PERSON.test(caller.userId)) return fail("this person has no workspace a run can use");
      if (!VOICE.test(caller.voice)) return fail("no agent folder");
      const key = `${caller.userId}/${caller.voice}`;
      if (running.has(key)) return fail("a run of this agent is still going");
      let finish;
      const ended = new Promise((done) => (finish = done));
      running.set(key, { ended, finish, endsBy: seconds === undefined ? Infinity : Date.now() + seconds * 1000 });
      try {
        const r = await resolve(caller, "", { duringRun: true });
        if (!r.ok) throw r;
        const home = join(r.person, "home", caller.voice);
        for (const path of [join(r.person, "home"), home]) {
          const st = await lstat(path).catch(() => null);
          if (st && (st.isSymbolicLink() || !st.isDirectory())) throw fail("that path crosses a symlink");
        }
        await mkdir(r.abs, { recursive: true });
        await mkdir(home, { recursive: true });
        const used = await usedBytes(join(r.person, "files"));
        if (used >= quotaBytes) throw fail(`your files are at the ${quotaBytes} byte quota (${used} used): free some space before running code`);
        let homeUsed = await usedBytes(home);
        if (homeUsed > homeBytes) {
          // The caches are what a home grows with, and they come back on their own.
          await rm(join(home, ".cache"), { recursive: true, force: true });
          homeUsed = await usedBytes(home);
          if (homeUsed > homeBytes) throw fail(`this agent's sandbox home is ${homeUsed} bytes, over its ${homeBytes} byte limit, after its caches were cleared: delete files from it in a run`);
        }
        const snap = join(r.person, "snap", `${caller.voice}-${randomBytes(4).toString("hex")}`);
        try {
          const manifest = await takeSnapshot(r.abs, snap);
          return { ok: true, run: { key, files: r.abs, home, voice: caller.voice, person: r.person, snap, manifest } };
        } catch (error) {
          await rm(snap, { recursive: true, force: true });
          throw fsFail(error);
        }
      } catch (refusal) {
        leave(key);
        return refusal?.ok === false ? refusal : fsFail(refusal);
      }
    },

    /** What a run in progress holds of the disk right now: the person's files (every voice) and this voice's home, in bytes. */
    async measureRun(run) {
      return { filesBytes: await usedBytes(join(run.person, "files")), homeBytes: await usedBytes(run.home), quotaBytes };
    },

    /**
     * Settles a run begun with `beginRun`: what it created, changed and removed, the removed and rewritten files in the trash, and the person's use of the quota. The voice's files are open to the tools
     * again. The snapshot is removed once it has been settled; when settling fails it stays (the earlier versions are in it) and `snapshot` says where.
     * Only call it when the run's container is gone: while one may still be writing, the voice stays locked.
     */
    async endRun(run) {
      try {
        const settled = await settleSnapshot({ live: run.files, snap: run.snap, manifest: run.manifest, trash: (path, snapPath) => toTrash(run.person, run.voice, path.split("/"), snapPath) });
        await rm(run.snap, { recursive: true, force: true });
        purgeTrash(run.person).catch(() => {});
        return { ok: true, ...settled, usedBytes: await usedBytes(join(run.person, "files")), quotaBytes };
      } catch (error) {
        return { ...fsFail(error), snapshot: run.snap };
      } finally {
        leave(run.key);
      }
    },

    /**
     * The directory of an offline run: fresh, outside every voice's folder, holding a copy of the files of `folder` (one matter's, under `Vera/`) and, read-only under
     * `inputs/`, of the voice's files named in `inputs`. It is the only thing the run is given; nothing of it is a link into the workspace.
     */
    async beginScratch(caller, { folder, inputs = [] }) {
      if (!caller?.voice) return fail("a run belongs to an agent");
      if (typeof folder !== "string" || !SCRATCH_FOLDER.test(folder)) return fail("an offline run works for one folder under Vera/");
      if (!Array.isArray(inputs) || inputs.length > SCRATCH.inputs || inputs.some((path) => typeof path !== "string")) return fail(`inputs is a list of at most ${SCRATCH.inputs} paths of your folder`);
      const at = await resolve(caller, folder);
      if (!at.ok) return at;
      const name = randomBytes(16).toString("hex");
      const dir = join(scratchRoot, name);
      await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
      await mkdir(dir);
      // The container's user writes here; nothing but the service and that run reaches it.
      await chmod(dir, 0o777);
      const given = new Map();
      const missing = [];
      try {
        let bytes = 0;
        const copy = async (from, to, mode) => {
          const buffer = await plainBytes(from, Math.min(SCRATCH.fileBytes, SCRATCH.totalBytes - bytes));
          if (!buffer) return false;
          bytes += buffer.length;
          await mkdir(dirname(join(dir, to)), { recursive: true });
          // Each folder of a copy is open to the run's user as the directory itself is.
          for (let at = dirname(to); at !== "."; at = dirname(at)) await chmod(join(dir, at), 0o777);
          await writeFile(join(dir, to), buffer, { mode });
          await chmod(join(dir, to), mode);
          given.set(to, buffer);
          return true;
        };
        for (const path of (await plainFiles(at.abs)).files.slice(0, SCRATCH.files)) await copy(join(at.abs, path), path, 0o666);
        for (const path of inputs) {
          const from = await resolve(caller, path, { allowEmpty: false });
          // Two files of one name in different folders both arrive.
          let to = from.ok && from.st?.isFile() ? `inputs/${from.segs.at(-1)}` : null;
          for (let n = 2; to && given.has(to); n += 1) to = `inputs/${n}-${from.segs.at(-1)}`;
          if (!to || !(await copy(from.abs, to, 0o444))) missing.push(path);
        }
        return { ok: true, scratch: { name, dir, folder, given, missing } };
      } catch (error) {
        await removeTree(dir).catch(() => {});
        return fsFail(error);
      }
    },

    /** What an offline run's directory holds, in bytes. */
    measureScratch: async (scratch) => (await walkTree(scratch.dir)).bytes,

    /** The directory of a project's check (`check.mjs`): fresh, holding only the word its setup says it is done with, outside every person's folders, and removed with `endCheck`. */
    async beginCheck(mark) {
      const name = randomBytes(16).toString("hex");
      const dir = join(scratchRoot, name);
      await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
      await mkdir(dir);
      // The container's user writes here; nothing but the service and that run reaches it.
      await chmod(dir, 0o777);
      await writeFile(join(dir, SANDBOX_CHECK_MARK), `${mark}\n`, { mode: 0o644 });
      return { name, dir };
    },
    measureCheck: async (scratch) => (await walkTree(scratch.dir, { maxEntries: CHECK_ENTRIES })).bytes,
    /** Only call it when the run's container is gone. */
    endCheck: (scratch) => removeTree(scratch.dir),

    /**
     * Copies what an offline run made into its folder and removes its directory: regular files only, under the caps, each replaced file going to the trash. What `inputs/`
     * holds is never copied back.
     * Only call it when the run's container is gone.
     */
    async endScratch(caller, scratch) {
      const created = [];
      const modified = [];
      const skipped = [];
      try {
        await walkTree(scratch.dir, { reopen: true });
        const found = await plainFiles(scratch.dir);
        skipped.push(...found.skipped);
        let bytes = 0;
        for (const path of found.files) {
          if (path.startsWith("inputs/")) continue;
          if (created.length + modified.length >= SCRATCH.files || !SCRATCH_TYPES.test(path) || UNREADABLE_NAME.test(path)) {
            skipped.push(path);
            continue;
          }
          const buffer = await plainBytes(join(scratch.dir, path), Math.min(SCRATCH.fileBytes, SCRATCH.totalBytes - bytes));
          if (!buffer) {
            skipped.push(path);
            continue;
          }
          const before = scratch.given.get(path);
          if (before?.equals(buffer)) continue;
          bytes += buffer.length;
          const saved = await this.save(caller, { path: `${scratch.folder}/${path}`, buffer, overwrite: true });
          if (saved.ok) (before ? modified : created).push(saved.path);
          else skipped.push(path);
        }
        // The names are the run's: shown with what would change how they read taken out, and not all of thousands.
        return { ok: true, created, modified, skipped: skipped.slice(0, 100).map((path) => path.replace(new RegExp(UNREADABLE_NAME, "gu"), "?")) };
      } finally {
        await removeTree(scratch.dir).catch(() => {});
      }
    },

    /** The directories of offline runs that are there now, by name. */
    listScratch: () => readdir(scratchRoot).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error))),

    /** Removes these and no others: what a service that died left, listed before its containers went. */
    async sweepScratch(names) {
      for (const name of names) await removeTree(join(scratchRoot, name));
    },

    async usage(caller) {
      const r = await resolve(caller, "");
      if (!r.ok) return r;
      return { ok: true, usedBytes: await usedBytes(join(r.person, "files")), quotaBytes };
    },
  };
}
