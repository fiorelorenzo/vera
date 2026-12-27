// Where the memory is, written down so that no render can point Hindsight somewhere else by itself. A Hindsight started on another database does not fail: it migrates what it finds,
// an empty one too, and answers from it, so a changed `memory.database.url` (or one added to a live installation, or taken off) would leave the person with an empty or an old memory
// and nothing that says so. `<state>/update/hindsight-database.json` names the outside database the memory is in; the bundled one, every installation's until it names another, writes
// nothing. Every render goes through `settleDatabase` and refuses any other place than the one recorded.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE_ENV, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { readStamp } from "./reembed.mjs";
import { readJson, updatePaths, writeJson } from "./state.mjs";

/** The Postgres of Hindsight's image, in the data volume. */
export const BUNDLED = "bundled";

/** Where the text of a rendered `hindsight.env` puts the memory, or null for no text. */
export function databaseOf(envText) {
  if (typeof envText !== "string") return null;
  const url = databaseUrlOf(envText);
  return url === null ? BUNDLED : locationOf(parseDatabaseUrl(url, DATABASE_ENV));
}

export const readDatabaseStamp = (state) => readJson(updatePaths(state).databaseStamp)?.database ?? null;

/** The outside database this installation's memory is in, or null: what the stamp records, else what the last render wrote. */
export function outsideMemory(state) {
  const file = join(state, "hindsight.env");
  const where = readDatabaseStamp(state) ?? databaseOf(existsSync(file) ? readFileSync(file, "utf8") : null);
  return where === null || where === BUNDLED ? null : where;
}

/** The token that marks this installation's outside database (`databaseCheckSql`): made once, kept beside where the database is. */
export function claimOf(state) {
  const file = updatePaths(state).databaseStamp;
  const stamp = readJson(file);
  if (stamp?.claim) return stamp.claim;
  const claim = randomUUID();
  writeJson(file, { ...stamp, claim });
  return claim;
}

/**
 * The dump of an outside database that an update emptied the database to load and did not finish loading, or null. Until it is in, nothing but the updater may render, start or back
 * up: Hindsight would migrate what is left and serve it, and what it wrote meanwhile would be dropped by the load that finishes.
 */
export const halfRestoredDump = (state) => readJson(updatePaths(state).data)?.copies?.find((c) => c.dump && c.phase === "restoring")?.copy ?? null;

/** In the environment of the renders the updater makes, which it makes while the database is being put back. */
export const UPDATER_RENDER = "VERA_UPDATER_RENDER";

export const halfRestoredWhy = (copy) => `the memory's database is half put back from ${copy}: \`veractl update\` finishes that, and anything started or copied now would read or change what is left of it`;

const said = (where) => (where === BUNDLED ? "the bundled Postgres (the data volume)" : `the database ${where}`);

/**
 * Called by every render before it writes `hindsight.env`. Where the memory is: what the stamp records, else what the file the last render left says, else, for an installation whose
 * Hindsight was rendered before (memory switched off since), the bundled one. An installation that has none of the three is new and may name either.
 * @param {{ state: string, previousEnv: string | null, nextEnv: string }} args - the text of `hindsight.env` before this render writes it, and the one it will write
 */
export function settleDatabase({ state, previousEnv, nextEnv }) {
  const to = databaseOf(nextEnv);
  const recorded = readDatabaseStamp(state);
  const from = recorded ?? databaseOf(previousEnv) ?? (readStamp(state) === null ? null : BUNDLED);
  if (from !== null && from !== to) {
    const undo = recorded === null ? "" : ` If ${said(from)} never held a memory (a first install that named the wrong one), remove ${updatePaths(state).databaseStamp} and render again.`;
    throw new Error(
      `render: the memory of this installation is in ${said(from)} and tenant.yaml now puts it in ${said(to)}. A render does not move a memory: Hindsight started there would answer from whatever it holds, ` +
        `nothing at all if it is new. Set memory.database back to what it was.${undo}`,
    );
  }
  if (recorded === null && to !== BUNDLED) {
    writeJson(updatePaths(state).databaseStamp, { database: to });
    claimOf(state);
  }
}
