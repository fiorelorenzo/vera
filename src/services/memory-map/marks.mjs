// "This bank was written to": one empty file per bank, its modification time the last time. The memory gate leaves it (it sees every write and every cleanup) and the map service
// looks only at the banks whose file is new, so that an idle installation asks Hindsight's database nothing between the hourly full looks.
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @param {string} dir
 * @returns {{ touch: (bank: string) => void, at: (bank: string) => number, banks: () => string[] }}
 */
export function createMarks(dir) {
  const file = (bank) => join(dir, encodeURIComponent(bank));
  return {
    /** Never fails: a mark that cannot be written costs a late update of the map, not a memory call. */
    touch(bank) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file(bank), "", { mode: 0o600 });
      } catch {
        // The hourly look covers it.
      }
    },
    /** When the bank was last marked, in milliseconds, or 0. */
    at(bank) {
      try {
        return statSync(file(bank)).mtimeMs;
      } catch {
        return 0;
      }
    },
    banks() {
      try {
        return readdirSync(dir).map(decodeURIComponent);
      } catch {
        return [];
      }
    },
  };
}
