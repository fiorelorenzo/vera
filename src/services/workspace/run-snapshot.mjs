// What a sandbox run did to a voice's folder, and the undo for what it removed or rewrote (docs/servers/workspace.md, "Running code").
//
// A run writes the live files directly, so a delete or an overwrite inside the container never passes through the workspace service. Before the run the folder is
// snapshotted into a directory of its own beside the trash: a file up to `COPY_LIMIT` is copied (a reflink where the filesystem has them), a larger one is hard-linked.
// After the run the folder is compared with the snapshot, and a file that is gone or different has its snapshot moved to the trash, where the person restores it from, exactly as
// a `workspace_delete` or an overwrite of `workspace_write` leaves it. A hard link keeps the old bytes only while the file was removed or replaced by a rename; a larger file
// rewritten in place has no earlier version, and the run's answer says so (`unprotected`). Symlinks and anything but plain files and folders are never followed or kept.
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** The largest file the snapshot copies; a bigger one is linked. */
export const COPY_LIMIT = 32 * 1024 ** 2;
/** How many paths of each kind an answer lists. */
export const LIST_LIMIT = 100;

const skipped = (name) => name.startsWith(".ws-");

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
        const copied = st.size <= COPY_LIMIT;
        if (copied) await copyFile(join(live, path), join(snap, path), constants.COPYFILE_FICLONE);
        else await link(join(live, path), join(snap, path));
        manifest.set(path, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, copied });
      }
    }
  };
  await walk("");
  return manifest;
}

/** Whether two files hold the same bytes. */
async function sameBytes(a, b) {
  const [x, y] = await Promise.all([readFile(a).catch(() => null), readFile(b).catch(() => null)]);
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
