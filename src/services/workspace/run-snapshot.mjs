// What a sandbox run did to a voice's folder, and the undo for what it removed or rewrote (docs/develop/servers/workspace.md, "Running code").
//
// A run writes the live files directly, so a delete or an overwrite inside the container never passes through the workspace service. Before the run the folder is
// snapshotted into a directory of its own beside the trash: a file up to `COPY_LIMIT` is copied (a reflink where the filesystem has them), a larger one is hard-linked.
// After the run the folder is compared with the snapshot, and a file that is gone or different has its snapshot moved to the trash, where the person restores it from, exactly as
// a `workspace_delete` or an overwrite of `workspace_write` leaves it. A hard link keeps the old bytes only while the file was removed or replaced by a rename; a larger file
// rewritten in place has no earlier version, and the run's answer says so (`unprotected`). Symlinks and anything but plain files and folders are never followed or kept: a file is opened
// with O_NOFOLLOW and judged by its own handle (`fstat`), not by a path that could be swapped between the check and the read.
import { constants, createWriteStream } from "node:fs";
import { link, lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

/** The largest file the snapshot copies; a bigger one is linked. */
export const COPY_LIMIT = 32 * 1024 ** 2;
/** How many paths of each kind an answer lists. */
export const LIST_LIMIT = 100;

const skipped = (name) => name.startsWith(".ws-");

/** The bytes of a plain file, opened without following a symlink and judged by the handle; `null` for anything else or a failure. */
export async function readNoFollow(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return (await handle.stat()).isFile() ? await handle.readFile() : null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/**
 * Copies (or links) the plain files and folders of `live` into `snap`, and remembers each one as it was.
 * @returns {Promise<Map<string, { dir: true } | { size: number, mtimeMs: number, ino: number, copied: boolean }>>} by path relative to `live`
 */
export async function takeSnapshot(live, snap) {
  const manifest = new Map();
  await mkdir(snap, { recursive: true });
  const walk = async (rel) => {
    for (const entry of await readdir(join(live, rel), { withFileTypes: true })) {
      if (skipped(entry.name)) continue;
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const st = await lstat(join(live, path)).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) {
        await mkdir(join(snap, path));
        manifest.set(path, { dir: true });
        await walk(path);
      } else if (st.isFile()) {
        // The handle, not the path, is what is copied and recorded: a path swapped for a symlink since the lstat is refused by O_NOFOLLOW (or is not the file the handle says).
        let handle;
        try {
          handle = await open(join(live, path), constants.O_RDONLY | constants.O_NOFOLLOW);
        } catch (error) {
          // A file that went or became a symlink since the listing is not one to keep; one that cannot be read is a refusal of the run, never a file left without its backup.
          if (error.code === "ENOENT" || error.code === "ELOOP") continue;
          throw error;
        }
        try {
          const own = await handle.stat();
          if (!own.isFile()) continue;
          const copied = own.size <= COPY_LIMIT;
          if (copied) await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(join(snap, path), { flags: "wx", mode: own.mode & 0o777 }));
          else await link(join(live, path), join(snap, path));
          manifest.set(path, { size: own.size, mtimeMs: own.mtimeMs, ino: own.ino, copied });
        } finally {
          await handle.close();
        }
      }
    }
  };
  await walk("");
  return manifest;
}

/** Whether two files hold the same bytes (the live one read without following a symlink). */
async function sameBytes(live, snap) {
  const [x, y] = await Promise.all([readNoFollow(live), readNoFollow(snap)]);
  return x !== null && y !== null && x.equals(y);
}

/**
 * Compares `live` with what `takeSnapshot` recorded, moves the snapshot of every removed or rewritten item to the trash (`trash(path, snapshotPath)` returns its id) and lists what the run did.
 * @returns {Promise<{ created: string[], modified: string[], deleted: string[], trashed: { path: string, id: string, kind: "deleted" | "overwritten" }[], unprotected: string[], counts: { created: number, modified: number, deleted: number } }>}
 */
export async function settleSnapshot({ live, snap, manifest, trash }) {
  const created = [];
  const modified = [];
  const deleted = [];
  const trashed = [];
  const unprotected = [];
  const counts = { created: 0, modified: 0, deleted: 0 };
  const note = (list, key, path) => {
    counts[key]++;
    if (list.length < LIST_LIMIT) list.push(path);
  };
  const seen = new Set();
  const gone = async (path, kind) => {
    trashed.push({ path, id: await trash(path, join(snap, path)), kind });
  };

  const walk = async (rel) => {
    for (const entry of await readdir(join(live, rel), { withFileTypes: true })) {
      if (skipped(entry.name)) continue;
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const st = await lstat(join(live, path)).catch(() => null);
      if (!st || !(st.isDirectory() || st.isFile())) continue;
      const before = manifest.get(path);
      if (st.isDirectory()) {
        if (before?.dir) seen.add(path);
        else note(created, "created", `${path}/`);
        await walk(path);
        continue;
      }
      if (!before || before.dir) {
        note(created, "created", path);
        continue;
      }
      seen.add(path);
      if (st.ino === before.ino && st.size === before.size && st.mtimeMs === before.mtimeMs) continue;
      // The same bytes written again (a new mtime only): nothing to keep.
      if (before.copied && st.size === before.size && (await sameBytes(join(live, path), join(snap, path)))) continue;
      note(modified, "modified", path);
      if (st.ino === before.ino && !before.copied) unprotected.push(path);
      else await gone(path, "overwritten");
    }
  };
  await walk("");

  // What was there and is not any more, or is another kind of thing now: a folder goes whole, once.
  const taken = [];
  for (const path of [...manifest.keys()].sort()) {
    if (seen.has(path) || taken.some((dir) => path.startsWith(`${dir}/`))) continue;
    const dir = manifest.get(path).dir === true;
    if (dir) taken.push(path);
    note(deleted, "deleted", dir ? `${path}/` : path);
    await gone(path, "deleted");
  }
  return { created, modified, deleted, trashed, unprotected, counts };
}
