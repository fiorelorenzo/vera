// What a service answers `POST /export` with (`route.mjs`): for each file a line of JSON `{"f": <path>, "n": <bytes>}` followed by exactly those bytes, a line
// `{"s": <path>, "n": <bytes>}` for one the head has no room left for, and last `{"end": <results per store>}`. A stream without that last line is not an
// answer. A part that takes long sends its files in pieces (`{"a": <path>, "n": <bytes>}` adds them to a file already given) and says where it stands
// (`{"at": ...}`): a head that lost the answer keeps what it had up to there and asks to go on from it (`route.mjs`). The head checks every path before it writes anything under it (`apps/librechat/api/server/services/tenantExportBundle.js`).
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { walkTree } from "../shared/tree.mjs";

/** A file a service makes in memory is at most this: past it the part is refused, saying why, and the service goes on. A file on disk has no such bound. */
export const MAX_HELD_BYTES = 32 * 1024 * 1024;
/** The longest name a folder of a tree is gone into with: a deeper one no computer unpacks, and it is named as left out. */
const MAX_NAME = 2048;

export const BUNDLE_TYPE = "application/x-vera-export";

/** A title as one path segment of the export: nothing a file system refuses, and never empty. */
export const safeName = (text, fallback = "untitled") =>
  String(text ?? "")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 80)
    .trim() || fallback;

const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR";

/** @param {import("node:http").ServerResponse} res @param {{ budget?: number }} [options] `budget`: the bytes of files the head still takes */
export function createBundle(res, { budget = Infinity } = {}) {
  let left = budget;
  let broken = false;

  const write = (chunk) => new Promise((resolve, reject) => res.write(chunk, (error) => (error ? reject(error) : resolve())));
  const line = (value) => write(`${JSON.stringify(value)}\n`);
  /** Whether a file of `size` bytes still fits; one that does not is named to the head instead. */
  async function fits(path, size) {
    if (size <= left) {
      left -= size;
      return true;
    }
    await line({ s: path, n: size });
    return false;
  }

  /** The writer of one store's part, counting what it wrote. `from` is where an earlier answer stood in it, `mark` says where this one does. */
  function part({ from, count = 0, mark = async () => {} } = {}) {
    const out = {
      count,
      from,
      checkpoint: (cursor) => mark(cursor, out.count),
      /** Names something as left out. */
      skip: (path, size = 0) => line({ s: path, n: size }),
      /** Adds to a file already given in this export; nothing where that one did not fit. */
      async append(path, content) {
        const bytes = Buffer.from(String(content));
        if (bytes.length === 0 || !(await fits(path, bytes.length))) return;
        await line({ a: path, n: bytes.length });
        await write(bytes);
      },
      async file(path, content) {
        const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
        if (bytes.length > MAX_HELD_BYTES) throw new Error(`${path} is too large to hold`);
        if (!(await fits(path, bytes.length))) return;
        await line({ f: path, n: bytes.length });
        if (bytes.length > 0) await write(bytes);
        out.count += 1;
      },
      json: (path, value) => out.file(path, `${JSON.stringify(value, null, 2)}\n`),
      /**
       * A file as it is on disk; nothing where there is none, or it is no regular file. A folder a person's sandbox writes in may change under us, so the file
       * is opened without following a link, and given only when what was opened really lies under `root`: a link put in its place, or in a folder above
       * it, would otherwise hand them somebody else's file.
       */
      async copy(path, source, root = dirname(source)) {
        const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
          if (missing(error) || error.code === "ELOOP" || error.code === "ENXIO") return null;
          throw error;
        });
        if (!handle) return;
        try {
          const info = await handle.stat();
          if (!info.isFile()) return;
          const real = await realpath(`/proc/self/fd/${handle.fd}`).catch(() => realpath(source));
          if (!real.startsWith(`${await realpath(root)}${sep}`)) return;
          if (!(await fits(path, info.size))) return;
          await line({ f: path, n: info.size });
          let sent = 0;
          try {
            if (info.size > 0) {
              for await (const chunk of handle.createReadStream({ end: info.size - 1, autoClose: false })) {
                sent += chunk.length;
                await write(chunk);
              }
            }
            if (sent !== info.size) throw new Error(`${source} changed while it was read`);
          } catch (error) {
            // The head was promised a length: what follows could not be told apart, so the whole answer is given up and asked again.
            broken = true;
            res.destroy();
            throw error;
          }
          out.count += 1;
        } finally {
          await handle.close();
        }
      },
      /** Every regular file under `dir`, at `prefix/<path>`, a repository's own `.git` aside and what is nested past `MAX_NAME`; nothing when `dir` is a link or not a folder. */
      async tree(prefix, dir) {
        const info = await lstat(dir).catch((error) => {
          if (missing(error)) return null;
          throw error;
        });
        if (!info?.isDirectory()) return;
        const root = join(await realpath(dirname(dir)), basename(dir));
        const named = (names, name) => [prefix, ...names, name].join("/");
        await walkTree(root, {
          paths: true,
          failed: (error) => {
            if (!missing(error)) throw error;
          },
          folder: async ({ names, name }) => {
            const own = name.toString();
            if (own === ".git") return false;
            const path = named(names, own);
            if (path.length <= MAX_NAME) return true;
            await out.skip(`${path.slice(0, 200)}...`);
            return false;
          },
          file: async ({ path, names, name, entry }) => {
            if (entry.isFile()) await out.copy(named(names, name.toString()), path, root);
          },
        });
      },
    };
    return out;
  }

  return { part, say: (store) => line({ part: store }), at: (value) => line({ at: value }), end: (results) => line({ end: results }), broken: () => broken };
}
