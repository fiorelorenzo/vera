// What a sandbox run did to a voice's folder, and the undo for what it removed or rewrote (docs/develop/servers/workspace.md, "Running code").
//
// A run writes the live files directly, so a delete or an overwrite inside the container never passes through the workspace service. Before the run the folder is
// snapshotted into a directory of its own beside the trash: a file up to `COPY_LIMIT` is copied (a reflink where the filesystem has them), a larger one is hard-linked.
// After the run the folder is compared with the snapshot, and a file that is gone or different has its snapshot moved to the trash, where the person restores it from, exactly as
// a `workspace_delete` or an overwrite of `workspace_write` leaves it. A hard link keeps the old bytes only while the file was removed or replaced by a rename; a larger file
// rewritten in place has no earlier version, and the run's answer says so (`unprotected`). Symlinks and anything but plain files and folders are never followed or kept: a file is opened
// with O_NOFOLLOW and judged by its own handle (`fstat`), not by a path that could be swapped between the check and the read. The folder is walked with `walkTree`
// (`../../shared/tree.mjs`), and a name the disk holds in another encoding than UTF-8 is left alone, as a link is.
import { constants, createWriteStream } from "node:fs";
import { link, lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { walkTree } from "../../shared/tree.mjs";

/** The largest file the snapshot copies; a bigger one is linked. */
export const COPY_LIMIT = 32 * 1024 ** 2;
/** How many paths of each kind an answer lists. */
export const LIST_LIMIT = 100;
/** The longest path inside the folder a snapshot keeps (the snapshot's own path and a name still fit what the kernel takes), and the most entries: past either, no run starts. */
export const SNAPSHOT_PATH = 3072;
export const SNAPSHOT_ENTRIES = 500_000;

/** A folder no snapshot can be taken of; the message is for whoever asked for the run. */
export class SnapshotRefused extends Error {}

/** The path inside the walked folder of an entry `walkTree` found, or null for one a snapshot passes over: the service's own, or a name that is not UTF-8. */
function pathOf({ names, name }) {
  const own = name.toString();
  return own.startsWith(".ws-") || !Buffer.from(own).equals(name) ? null : [...names, own].join("/");
}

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
  const kept = (found) => {
    const path = pathOf(found);
    if (path === null) return null;
    if (manifest.size >= SNAPSHOT_ENTRIES) throw new SnapshotRefused(`your folder holds more than ${SNAPSHOT_ENTRIES} files and folders, more than a run can keep an earlier version of: move or delete some`);
    if (Buffer.byteLength(path) > SNAPSHOT_PATH) throw new SnapshotRefused(`folders in yours are nested too deep for a run to keep an earlier version of them: move or delete ${path.slice(0, path.indexOf("/"))}`);
    return path;
  };
  await walkTree(live, {
    paths: true,
    folder: async (found) => {
      const path = kept(found);
      if (path === null) return false;
      await mkdir(join(snap, path));
      manifest.set(path, { dir: true });
      return true;
    },
    file: async (found) => {
      const path = kept(found);
      if (path === null || !(await lstat(found.path).catch(() => null))?.isFile()) return;
      // The handle, not the path, is what is copied and recorded: a path swapped for a symlink since the lstat is refused by O_NOFOLLOW (or is not the file the handle says).
      let handle;
      try {
        handle = await open(found.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        // A file that went or became a symlink since the listing is not one to keep; one that cannot be read is a refusal of the run, never a file left without its backup.
        if (error.code === "ENOENT" || error.code === "ELOOP") return;
        throw error;
      }
      try {
        const own = await handle.stat();
        if (!own.isFile()) return;
        const copied = own.size <= COPY_LIMIT;
        if (copied) await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(join(snap, path), { flags: "wx", mode: own.mode & 0o777 }));
        else await link(found.path, join(snap, path));
        manifest.set(path, { size: own.size, mtimeMs: own.mtimeMs, ino: own.ino, copied });
      } finally {
        await handle.close();
      }
    },
  });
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

  // A folder that is not there any more cannot be compared: the walk would take it for an empty one, and all of it for deleted.
  if (!(await lstat(live)).isDirectory()) throw Object.assign(new Error("the folder is not a folder any more"), { code: "ENOTDIR" });
  await walkTree(live, {
    paths: true,
    folder: (found) => {
      const path = pathOf(found);
      if (path === null) return false;
      if (manifest.get(path)?.dir) seen.add(path);
      else note(created, "created", `${path}/`);
      // What is deeper than a snapshot keeps was not there before the run: nothing below it has an earlier version.
      return Buffer.byteLength(path) <= SNAPSHOT_PATH;
    },
    file: async (found) => {
      const path = pathOf(found);
      if (path === null) return;
      const st = await lstat(found.path).catch(() => null);
      if (!st?.isFile()) return;
      const before = manifest.get(path);
      if (!before || before.dir) {
        note(created, "created", path);
        return;
      }
      seen.add(path);
      if (st.ino === before.ino && st.size === before.size && st.mtimeMs === before.mtimeMs) return;
      // The same bytes written again (a new mtime only): nothing to keep.
      if (before.copied && st.size === before.size && (await sameBytes(found.path, join(snap, path)))) return;
      note(modified, "modified", path);
      if (st.ino === before.ino && !before.copied) unprotected.push(path);
      else await gone(path, "overwritten");
    },
  });

  // What was there and is not any more, or is another kind of thing now: a folder goes whole, once.
  const taken = [];
  for (const path of [...manifest.keys()].sort()) {
    if (seen.has(path) || taken.some((dir) => path.startsWith(`${dir}/`))) continue;
    const dir = manifest.get(path).dir === true;
    if (dir) taken.push(path);
    note(deleted, "deleted", dir ? `${path}/` : path);
    await gone(path, "deleted");
  }
  // The folder is walked in no order.
  for (const list of [created, modified, unprotected]) list.sort();
  return { created, modified, deleted, trashed, unprotected, counts };
}
