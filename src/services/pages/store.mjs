// The page set as one JSON file, replaced atomically (same-directory temp, fsync, rename) and
// kept 0600: the pages are the owner's drafts. A crash between the temp write and the rename
// leaves the previous file whole and a stray temp file, which the next start deletes.
//
// Every write goes through `update`, which runs under an in-process mutex: it hands the caller
// the current state, takes back the next state, persists it and only then makes it visible. So a
// check of a page's revision and the write that depends on it can never interleave with another
// call's, and a failed write leaves the in-memory state exactly as the file is.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";

const TMP_SUFFIX = /\.\d+\.\d+\.tmp$/;

export function createPageStore(path) {
  const dir = dirname(path);
  const base = basename(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    if (name.startsWith(`${base}.`) && TMP_SUFFIX.test(name)) unlinkSync(`${dir}/${name}`);
  }
  let pages = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed.pages)) throw new Error("no pages array");
    pages = parsed.pages;
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`cannot read the pages at ${path}: ${error.message}`);
  }

  let counter = 0;
  async function persist(next) {
    const tmp = `${path}.${process.pid}.${counter++}.tmp`;
    try {
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ version: 1, pages: next })}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, path);
    } catch (error) {
      // A failed write must not leave a full-size temp file behind until the next start.
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  let tail = Promise.resolve();
  return {
    /** The current pages. Never mutated in place: a write replaces the whole array. */
    all: () => pages,
    /**
     * `fn(pages)` returns `{ pages: next, result }` to persist `next`, or `{ result }` to write
     * nothing (a refused call). Calls run one at a time, in arrival order.
     */
    update(fn) {
      const run = tail.then(async () => {
        const outcome = fn(pages);
        if (outcome.pages) {
          await persist(outcome.pages);
          pages = outcome.pages;
        }
        return outcome.result;
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

export const newId = () => randomBytes(8).toString("hex");
