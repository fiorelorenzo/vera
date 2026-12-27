// The accounts that are being or have been erased here, so that nothing writes a person back: every background pass asks before it starts and again
// before its last write. It holds each account id as its opaque id (`opaqueIdOf`), which names nobody, in one small file per service that survives a
// restart. An account id is never used again, so an entry is only removed when an erasure is cancelled.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../secrets/envelope.mjs";
import { opaqueIdOf } from "./forget.mjs";

/**
 * @param {{ file: string, key: () => string | null }} options `key` is the installation's identity key
 */
export function erasedSet({ file, key }) {
  let held = { stamp: null, ids: new Set() };
  const read = () => {
    let stamp;
    try {
      const stat = statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch (error) {
      if (error.code === "ENOENT") return new Set();
      throw error;
    }
    if (held.stamp !== stamp) held = { stamp, ids: new Set(JSON.parse(readFileSync(file, "utf8"))) };
    return held.ids;
  };
  const write = (ids) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, `${JSON.stringify([...ids])}\n`);
    held = { stamp: null, ids: new Set() };
  };
  const opaque = (userId) => {
    const secret = key();
    if (!secret) throw new Error("no identity key to name an erased account with");
    return opaqueIdOf(String(userId), secret);
  };

  return {
    add(userId) {
      const ids = new Set(read());
      ids.add(opaque(userId));
      write(ids);
    },
    remove(userId) {
      const ids = new Set(read());
      if (ids.delete(opaque(userId))) write(ids);
    },
    /** Whether this account id is one of them. An id that is no account's is never one. */
    has(userId) {
      const ids = read();
      return ids.size > 0 && typeof userId === "string" && userId !== "" && ids.has(opaque(userId));
    },
  };
}
