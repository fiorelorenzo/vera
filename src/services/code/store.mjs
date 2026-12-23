// The code service's state as one JSON file, replaced atomically (same-directory temp, fsync, rename) and kept 0600. The queue, the claims
// and what is owed to the tracker live in the same file on purpose: a change that touches two of them is one rename, so no crash can leave a
// card claimed with its activity lost, or queued and claimed at once. The service is the file's only writer, and a write is synchronous, so
// two changes never interleave.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const empty = () => ({ version: 1, cards: {}, outbox: [], sent: {}, failures: [], trackers: {}, runners: {}, reports: {}, left: {}, intake: { seen: {}, inbox: [] } });

export function createStore(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // One temp name: a leftover of a crash is overwritten by the next write.
  const tmp = `${path}.tmp`;
  const load = () => {
    try {
      // A file an earlier version wrote has none of the parts added since.
      return { ...empty(), ...JSON.parse(readFileSync(path, "utf8")) };
    } catch (error) {
      if (error.code === "ENOENT") return empty();
      throw new Error(`cannot read the code service's state at ${path}: ${error.message}`);
    }
  };
  let state = load();
  return {
    /** The current state. Read it; change it through `update` only. */
    get state() {
      return state;
    },
    /** `change(state)` mutates the state, which is persisted before this returns. A change or a write that throws leaves the state as the file has it. */
    update(change) {
      try {
        const result = change(state);
        const fd = openSync(tmp, "w", 0o600);
        try {
          // Writes it all or throws: a short write on a full disk must never be renamed over the state.
          writeFileSync(fd, `${JSON.stringify(state)}\n`);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, path);
        return result;
      } catch (error) {
        state = load();
        throw error;
      }
    },
  };
}
