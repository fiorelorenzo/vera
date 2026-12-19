// A person's memory switch: while an archive is paused, the gate answers every call that reaches it with a clear "memory is paused" result (`gate.mjs`)
// and forwards nothing, for the head's voices and for the person's memory keys alike, because the gate is the one place every path passes. The person turns it on
// and off from the head's memory page (`/api/memory-browser/pause`, the head's key only, the bank the head fills from the signed-in person), with no restart and
// no admin page. It is the person's own: the installation's `features.memory` switch is the administrator's and stays as it is.
//
// A paused bank is one file `<dir>/<bank>.json` (`{ at, by }`, 0600); no file is a bank that is not paused. The gate is the only process that writes it, so the
// answer to "is it paused" is read from memory after the first look, and a change writes the file first.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** `~/.local/state/vera/<tenant id>/memory-pause`, beside the keys and the cleanup's state. */
export const defaultPauseDir = (tenantId, home = homedir()) => join(home, ".local", "state", "vera", tenantId, "memory-pause");

/** What a paused call answers, in the words the voice relays to the person. */
export const PAUSED_MESSAGE = "Memory is paused: the person turned it off on the Memory page. Nothing was read and nothing was saved. Say so if it matters to the answer, do not retry and do not work around it.";

const fileOf = (dir, bank) => join(dir, `${encodeURIComponent(bank)}.json`);

/**
 * @param {string} dir
 * @param {() => number} [now]
 */
export function createPauseStore(dir, now = Date.now) {
  /** bank -> `{ at, by }` or null, once read. */
  const known = new Map();
  const load = (bank) => {
    if (known.has(bank)) return known.get(bank);
    let state = null;
    if (existsSync(fileOf(dir, bank))) {
      try {
        const parsed = JSON.parse(readFileSync(fileOf(dir, bank), "utf8"));
        state = { at: typeof parsed?.at === "string" ? parsed.at : null, by: typeof parsed?.by === "string" ? parsed.by : null };
      } catch {
        // A file that does not parse is still a pause somebody wrote: failing closed keeps the person's choice.
        state = { at: null, by: null };
      }
    }
    known.set(bank, state);
    return state;
  };
  return {
    isPaused: (bank) => load(bank) !== null,
    /** `{ paused, at, by }` of a bank. */
    status(bank) {
      const state = load(bank);
      return { bank, paused: state !== null, at: state?.at ?? null, by: state?.by ?? null };
    },
    /** Pauses or resumes a bank; setting what already is changes nothing, `at` keeps the first time. */
    set(bank, paused, by = null) {
      const current = load(bank);
      if (paused && current === null) {
        const state = { at: new Date(now()).toISOString(), by };
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${fileOf(dir, bank)}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
        renameSync(tmp, fileOf(dir, bank));
        known.set(bank, state);
      } else if (!paused && current !== null) {
        rmSync(fileOf(dir, bank), { force: true });
        known.set(bank, null);
      }
      return this.status(bank);
    },
  };
}
