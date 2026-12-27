// What was saved in a desktop and not copied back into the voice's folder (docs/develop/servers/desktop-container.md, "Drafts"): one for each person and voice of this tenant, the latest,
// kept `DRAFT_MS` from the moment it was saved and then deleted, whether or not anybody asks. It is in `drafts/u-<person>/<tenant>/<voice>/` of the workspace directory, outside every
// voice's folder: no file tool, Files page, run or desktop reaches it, a backup leaves it out, and erasing the person removes it. It does not count in the person's quota: it is bounded by
// its size (a document, 25 MiB), by there being one for each voice and by its age.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DRAFT_DIR } from "./desktop-shape.mjs";

export const DRAFT_MS = 24 * 3600_000;
const META = "draft.json";

export const digest = (buffer) => createHash("sha256").update(buffer).digest("hex");

const listDir = (dir) => readdir(dir).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));

/**
 * @typedef {{ name: string, sha256: string, savedAt: string, source: { path: string, sha256: string } | null, replace: boolean, as?: string,
 *   out: { made: [string, { path: string, sha256: string }][], last: string | null, lost: boolean } }} Draft
 *   `name` is the file's in the desktop; `source` the file of the voice's folder the desktop was opened on, with the digest it had when last read or written; `out` what the opening has
 *   copied back so far (`desktop-copy.mjs`).
 * @param {{ dir: string, tenantId: string, now?: () => number }} options `dir` is the workspace directory
 */
export function createDrafts({ dir, tenantId, now = Date.now }) {
  const base = join(dir, DRAFT_DIR);
  const slot = ({ userId, voice }) => join(base, `u-${userId}`, tenantId, voice);
  /** One change at a time: a deletion of an old draft never takes a new one being written. */
  let tail = Promise.resolve();
  const serial = (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };

  async function drop(at) {
    await rm(at, { recursive: true, force: true });
    for (let parent = dirname(at); parent !== base; parent = dirname(parent)) {
      if (await rmdir(parent).then(() => false, () => true)) break;
    }
  }

  /** The draft held in `at`, or null, and then nothing is left of it: too old, or half written by a process that died. */
  async function load(at) {
    // A description that could not be read for another reason (no file descriptor left) is no reason to delete the draft.
    const text = await readFile(join(at, META), "utf8").catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
    let meta = null;
    try {
      meta = JSON.parse(text);
    } catch {
      // half written
    }
    if (meta && now() - Date.parse(meta.savedAt) < DRAFT_MS) return meta;
    await drop(at);
    return null;
  }

  async function held(owner, draft) {
    const bytes = await readFile(join(slot(owner), `content-${draft.sha256}`)).catch(() => null);
    return bytes && digest(bytes) === draft.sha256 ? bytes : null;
  }

  /** Written whole: a finished temporary file renamed into place, the description last, so the one before stays until the new one is there. */
  async function place(at, name, data) {
    const temp = join(at, `.tmp-${randomBytes(6).toString("hex")}`);
    try {
      await writeFile(temp, data, { flag: "wx", mode: 0o600 });
      await rename(temp, join(at, name));
    } finally {
      await rm(temp, { force: true });
    }
  }

  return {
    /** Every draft of one person here, with its bytes, read at once: none is half written and none is being replaced. */
    owned: (userId) =>
      serial(async () => {
        const all = [];
        for (const voice of await listDir(join(base, `u-${userId}`, tenantId))) {
          const draft = await load(slot({ userId, voice }));
          const bytes = draft && (await held({ userId, voice }, draft));
          if (bytes) all.push({ voice, name: draft.name, bytes });
        }
        return all;
      }),

    /** @returns {Promise<Draft | null>} */
    read: (owner) => serial(() => load(slot(owner))),

    /** The bytes of a draft `read` answered; null when they are not those any more. */
    content: held,

    /** Replaces whatever draft the owner had. */
    write: (owner, { name, bytes, source, replace, as, out }) =>
      serial(async () => {
        const at = slot(owner);
        const sha256 = digest(bytes);
        await mkdir(at, { recursive: true, mode: 0o700 });
        try {
          await place(at, `content-${sha256}`, bytes);
          await place(at, META, JSON.stringify({ name, sha256, savedAt: new Date(now()).toISOString(), source, replace, out, ...(as ? { as } : {}) }));
        } catch (error) {
          // With no description there is no draft: nothing of this one is left behind.
          if (!(await readFile(join(at, META)).then(() => true, () => false))) await drop(at);
          else if ((await load(at))?.sha256 !== sha256) await rm(join(at, `content-${sha256}`), { force: true });
          throw error;
        }
        for (const file of await listDir(at)) if (file !== META && file !== `content-${sha256}`) await rm(join(at, file), { force: true });
      }),

    remove: (owner) => serial(() => drop(slot(owner))),

    /** Deletes every draft of this tenant that is too old, and answers how many are left. */
    expire: () =>
      serial(async () => {
        let left = 0;
        for (const person of await listDir(base)) {
          for (const voice of await listDir(join(base, person, tenantId))) {
            if (await load(join(base, person, tenantId, voice))) left += 1;
          }
        }
        return left;
      }),
  };
}
