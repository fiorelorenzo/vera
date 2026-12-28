// Walking, measuring and removing a tree somebody's script had its hands on: any depth and any number of entries cost time, never a failure to remove (a folder is
// listed as it goes), no link is followed and no mount is crossed.
//
// Node has no `openat`. A folder is opened with O_PATH|O_NOFOLLOW and all that is in it is named through that handle (`/proc/self/fd/<n>/<name>`), which the kernel
// resolves from the folder itself: a folder swapped for a link, or moved, while this goes changes nothing of where a step leads.
//
// That is not enough to remove a tree of any depth. In a container AppArmor names every file it is asked about by its whole path, so past 8192 bytes nothing can be
// looked at, listed or unlinked, through a handle or not. A removal therefore renames what is two folders down up to the top before it goes into it, and never
// meets a long path. A measure and an export may not change what they go through: they walk, and what lies past that length is told to them as a failure.
//
// What is at and below the root is hostile; the folders above the root are the service's own.
//
// The calls on the file system are the synchronous ones: hundreds of thousands of entries are one short call each, several times quicker than a round trip through
// the thread pool each, and the event loop, and the pool, are everybody else's again every `SLICE` entries.
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

/** Node names no O_PATH; this is its value on x86-64 and arm64, the two the product runs on. */
const O_PATH = 0o10000000;
const AT = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/** How many folders above the one being walked are kept open; deeper, the way back is `..`, checked to lead where the walk came from. */
const HELD = 64;
const PARENT = Buffer.from("..");
/** How many entries are walked between two turns given to the rest of the process. */
const SLICE = 64;

/** A callback's answer that ends the walk. */
export const STOP = Symbol("stop the walk");
/** A folder deeper than the ones held open moved while it was walked, so there is no way back to its parent. */
export class TreeChanged extends Error {}

const failure = (code, message) => Object.assign(new Error(message), { code });
const mountOf = ({ fd }) => /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))[1];

/** Every step here is taken through `/proc/self/fd`: without it (a system other than Linux, a /proc that is not mounted) nothing is walked or removed. */
function needsProc() {
  if (!existsSync("/proc/self/fdinfo")) throw failure("ENOSYS", "walking or removing a folder needs Linux with /proc mounted: /proc/self/fd is not there");
}

/** False only when the entry itself is not there: an ENOENT from anything else (a /proc that cannot be read) is no proof of that. */
function present(at) {
  try {
    lstatSync(at);
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

function openFolder(path) {
  const fd = openSync(path, AT);
  const self = `/proc/self/fd/${fd}`;
  const prefix = Buffer.from(`${self}/`);
  return { fd, self, at: (name) => Buffer.concat([prefix, name]) };
}

// One folder still to walk (or to come back from), as the temporary file holds it: kind, the name's length, the name, and the parent to find behind `..`.
const RECORD = 1 + 1 + 255 + 8 + 8;

/** The folders still to walk, last in first out: past `2 * keep` the older ones go to a temporary file that has no name, so memory does not grow with their number. */
function createStack(keep) {
  const top = [];
  let fd = null;
  let below = 0;
  const whole = (io, buffer, position) => {
    for (let done = 0; done < buffer.length; ) {
      const moved = io(fd, buffer, done, buffer.length - done, position + done);
      if (moved === 0) throw new Error("the list of folders still to walk was cut short");
      done += moved;
    }
  };
  return {
    push(record) {
      if (record.name.length > 255) throw failure("ENAMETOOLONG", "a folder's name is longer than any file system makes");
      top.push(record);
      if (top.length < 2 * keep) return;
      if (fd === null) {
        mkdirSync(tmpdir(), { recursive: true });
        const path = join(tmpdir(), `vera-tree-${randomBytes(8).toString("hex")}`);
        fd = openSync(path, "wx+", 0o600);
        unlinkSync(path);
      }
      const out = Buffer.alloc(keep * RECORD);
      top.splice(0, keep).forEach(({ name, up, back }, i) => {
        const at = i * RECORD;
        out[at] = up ? (back ? 3 : 2) : 1;
        out[at + 1] = name.length;
        name.copy(out, at + 2);
        if (back) {
          out.writeBigUInt64LE(back.dev, at + 257);
          out.writeBigUInt64LE(back.ino, at + 265);
        }
      });
      whole(writeSync, out, below * RECORD);
      below += keep;
    },
    pop() {
      if (top.length === 0 && below > 0) {
        below -= keep;
        const held = Buffer.alloc(keep * RECORD);
        whole(readSync, held, below * RECORD);
        for (let at = 0; at < held.length; at += RECORD) {
          const kind = held[at];
          const name = Buffer.from(held.subarray(at + 2, at + 2 + held[at + 1]));
          top.push({ name, up: kind > 1, ...(kind === 3 ? { back: { dev: held.readBigUInt64LE(at + 257), ino: held.readBigUInt64LE(at + 265) } } : {}) });
        }
      }
      return top.pop();
    },
    close() {
      if (fd !== null) closeSync(fd);
    },
  };
}

/** A folder is used only with its owner's rights to list it and to reach what is in it, given back where `reopen` allows: a script may have taken them. */
function usable(folder, reopen) {
  const { mode } = fstatSync(folder.fd);
  if ((mode & 0o700) === 0o700) return;
  if (reopen) chmodSync(folder.self, (mode & 0o7777) | 0o700);
  else if (!(mode & 0o100)) throw failure("EACCES", "a folder cannot be entered");
}

/** The folder behind `path`, ready to be listed; never a link's, never on another mount than `mount`. */
function enterFolder(path, mount, reopen) {
  const folder = openFolder(path);
  try {
    if (mountOf(folder) !== mount) throw failure("EXDEV", "a folder of the tree is a mount");
    usable(folder, reopen);
  } catch (error) {
    closeSync(folder.fd);
    throw error;
  }
  return folder;
}

/** Each entry of an open folder, as it is listed, in no order; `each` answering `STOP` ends it. `failed` gets a listing that could not be had. */
async function eachEntry(folder, turn, failed, each) {
  let dir;
  try {
    dir = opendirSync(folder.self, { encoding: "buffer", bufferSize: 128 });
  } catch (error) {
    // Through an open handle, "not there" is a folder removed meanwhile: nothing is left in it to list.
    return error.code === "ENOENT" ? undefined : failed(error);
  }
  try {
    for (;;) {
      let entry;
      try {
        entry = dir.readSync();
      } catch (error) {
        return error.code === "ENOENT" ? undefined : await failed(error);
      }
      if (!entry) return undefined;
      const wait = turn();
      if (wait) await wait;
      if ((await each(entry)) === STOP) return STOP;
    }
  } finally {
    dir.closeSync();
  }
}

/** A counter of entries that gives the rest of the process a turn every `SLICE` of them. */
function turns() {
  let steps = 0;
  return () => (++steps % SLICE === 0 ? setImmediate() : null);
}

/**
 * Goes through every entry under `root`, one folder at a time, in no order. Names are Buffers, as the disk holds them; an entry's `path` is good only inside the call
 * that got it. A root that is not there, or is not a folder, has nothing to walk.
 * @param {string} root
 * @param {{
 *   file?: (found: { path: Buffer, name: Buffer, names: string[], entry: import("node:fs").Dirent }) => unknown,
 *   folder?: (found: { path: Buffer, name: Buffer, names: string[] }) => unknown,
 *   failed?: (error: Error) => unknown,
 *   reopen?: boolean, paths?: boolean, memory?: number,
 * }} [options] `file` gets every entry that is not a folder, a link among them; `folder` is asked before one is entered (`false` leaves it out); `failed` gets a
 *   folder that could not be entered or listed (by default the walk throws). Any of them may answer `STOP`. `reopen` gives the owner back the rights of each folder entered, which a script may have taken. `paths` fills `names`, the folders from the root to
 *   here (memory grows with the depth). `memory` is how many folders still to walk are held before they go to a file.
 */
export async function walkTree(root, { file = () => {}, folder = () => true, failed = (error) => { throw error; }, reopen = false, paths = false, memory = 4096 } = {}) {
  needsProc();
  const pending = createStack(memory);
  const held = [];
  const names = [];
  const turn = turns();
  let here = null;
  let stop = null;

  const list = () =>
    eachEntry(here, turn, failed, async (entry) => {
      const found = { path: here.at(entry.name), name: entry.name, names, entry };
      if (!entry.isDirectory()) return file(found);
      const go = await folder(found);
      if (go === STOP) return STOP;
      if (go !== false) pending.push({ name: entry.name });
      return undefined;
    });

  try {
    try {
      here = openFolder(root);
      usable(here, reopen);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "ELOOP") await failed(error);
      return;
    }
    const mount = mountOf(here);
    stop = await list();
    while (stop !== STOP) {
      const next = pending.pop();
      if (!next) return;
      if (!next.up) {
        let child;
        try {
          child = enterFolder(here.at(next.name), mount, reopen);
        } catch (error) {
          // Gone, or a file or a link now: nothing to go into.
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "ELOOP") stop = await failed(error);
          continue;
        }
        if (held.length < HELD) {
          held.push(here);
          pending.push({ name: next.name, up: true });
        } else {
          const { dev, ino } = fstatSync(here.fd, { bigint: true });
          closeSync(here.fd);
          pending.push({ name: next.name, up: true, back: { dev, ino } });
        }
        here = child;
        if (paths) names.push(next.name.toString());
        stop = await list();
        continue;
      }
      let parent;
      if (next.back) {
        parent = null;
        try {
          parent = openFolder(here.at(PARENT));
        } catch {
          // Not found behind `..` any more: the same as another folder there.
        }
        const st = parent && fstatSync(parent.fd, { bigint: true });
        if (st?.dev !== next.back.dev || st.ino !== next.back.ino) {
          if (parent) closeSync(parent.fd);
          throw new TreeChanged("a folder moved while it was walked");
        }
      } else parent = held.pop();
      closeSync(here.fd);
      here = parent;
      if (paths) names.pop();
    }
  } finally {
    if (here) closeSync(here.fd);
    for (const at of held) closeSync(at.fd);
    pending.close();
  }
}

/**
 * The bytes of every entry under `dir` that is not a folder, a link counted as itself. What cannot be read counts for nothing, or with `strict` for Infinity, as do
 * more than `maxEntries` entries. With `deep`, what lies past any path the kernel names (`ENAMETOOLONG`) is Infinity too. A walk that lost its way (`TreeChanged`)
 * is Infinity: what was not counted is never room to spare.
 * @param {string} dir
 * @param {{ strict?: boolean, deep?: boolean, maxEntries?: number }} [options]
 */
export async function measureTree(dir, { strict = false, deep = false, maxEntries = Infinity } = {}) {
  let bytes = 0;
  let entries = 0;
  let over = false;
  const tooMuch = () => {
    over = true;
    return STOP;
  };
  const counted = () => (entries += 1) <= maxEntries;
  const unread = (error) => ((strict && error.code !== "ENOENT") || (deep && error.code === "ENAMETOOLONG") ? tooMuch() : undefined);
  const size = ({ path }) => {
    if (!counted()) return tooMuch();
    try {
      bytes += lstatSync(path).size;
    } catch (error) {
      return unread(error);
    }
    return undefined;
  };
  try {
    await walkTree(dir, {
      failed: unread,
      folder: () => (counted() ? true : tooMuch()),
      file: size,
    });
  } catch (error) {
    if (error instanceof TreeChanged) return Infinity;
    throw error;
  }
  return over ? Infinity : bytes;
}

/**
 * Removes `path` and all under it, whatever it is: a link goes and what it points at stays; nothing there is no error. A folder the owner was shut out of is opened
 * again. What cannot be removed (a mount, another user's file) does not keep the rest: all else goes, then the first refusal is thrown. What is made while it goes is
 * removed too, for a bounded number of passes. No path it uses is longer than `path` and two names, and what it holds in memory does not grow with the tree. It
 * returns only when `path` is not there any more.
 * @param {string} path
 */
export async function removeTree(path) {
  needsProc();
  let refusal = null;
  let passes = 100;
  /** Keeps the first refusal. "Not there" is one too, unless `at`, what was being worked on, is itself gone. */
  const refused = (error, at) => {
    if (error.code !== "ENOENT" || at === undefined || present(at)) refusal ??= error;
  };
  /** False when `at` is a folder; else it is gone, or refused. */
  const unlinked = (at) => {
    try {
      unlinkSync(at);
    } catch (error) {
      if (error.code === "EISDIR") return false;
      refused(error, at);
    }
    return true;
  };
  /** True when `at`, a folder, is gone; false when it holds something. */
  const dropped = (at) => {
    try {
      rmdirSync(at);
    } catch (error) {
      if (error.code === "ENOTEMPTY") return false;
      if (error.code === "ENOTDIR") return unlinked(at);
      refused(error, at);
    }
    return true;
  };

  while (!unlinked(path)) {
    let top;
    try {
      top = openFolder(path);
    } catch (error) {
      // A file or a link now: the next turn unlinks it.
      if ((error.code === "ENOTDIR" || error.code === "ELOOP") && passes-- > 0) continue;
      refused(error, path);
      break;
    }
    try {
      const mount = mountOf(top);
      usable(top, true);
      const turn = turns();
      // What is lifted to the top is named by number, so the list of what is left to do is two numbers and the tree itself, however much there is.
      const lifted = `.vera-rm-${randomBytes(8).toString("hex")}-`;
      let next = 0;
      let count = 0;
      /** Takes out of `from` all that is one step down: files go, empty folders go, a folder with something in it moves up to the top. */
      const emptied = (from) =>
        eachEntry(from, turn, refused, (entry) => {
          const at = from.at(entry.name);
          if (!entry.isDirectory()) return void unlinked(at);
          if (dropped(at)) return undefined;
          try {
            // Moving a folder to another one asks to write in it.
            const folder = enterFolder(at, mount, true);
            closeSync(folder.fd);
            renameSync(at, top.at(Buffer.from(`${lifted}${count}`)));
            count += 1;
          } catch (error) {
            refused(error, at);
          }
          return undefined;
        });
      const gone = async (name) => {
        const at = top.at(name);
        if (unlinked(at) || dropped(at)) return;
        let folder;
        try {
          folder = enterFolder(at, mount, true);
        } catch (error) {
          return refused(error, at);
        }
        try {
          await emptied(folder);
        } finally {
          closeSync(folder.fd);
        }
        // Still holding something: made meanwhile, or refused. The next pass over the top sees it.
        dropped(at);
      };
      await eachEntry(top, turn, refused, (entry) => gone(entry.name));
      for (; next < count; next += 1) {
        const wait = turn();
        if (wait) await wait;
        await gone(Buffer.from(`${lifted}${next}`));
      }
    } catch (error) {
      refused(error, path);
      break;
    } finally {
      closeSync(top.fd);
    }
    if (dropped(path)) break;
    // Something is left: what was made or missed while it went, or what was refused and stays.
    if (refusal || passes-- <= 0) {
      refused(failure("ENOTEMPTY", "something is made in the folder as fast as it is removed"));
      break;
    }
  }
  // The last word is the disk's: whatever was said on the way, a root that is still there was not removed.
  if (!refusal && present(path)) refusal = failure("ENOTEMPTY", "the folder is still there after it was removed");
  if (refusal) throw refusal;
}
