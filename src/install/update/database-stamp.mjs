// Where the memory is, written down so that no render can point Hindsight somewhere else by itself. A Hindsight started on another database does not fail: it migrates what it finds,
// an empty one too, and answers from it, so a changed `memory.database.url` (or one added to a live installation, or taken off) would leave the person with an empty or an old memory
// and nothing that says so. `<state>/update/hindsight-database.json` names the outside database the memory is in; the bundled one, every installation's until it names another, writes
// nothing. Every render goes through `settleDatabase` and refuses any other place than the one recorded.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATABASE_ENV, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { HINDSIGHT_NETWORK } from "../../services/memory-gate/hindsight-compose.mjs";
import { checkDatabase, markDatabaseArgs, standingArgs } from "../backup/outside-db.mjs";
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
/** The address the mark was last found at, when the database has been given another since. */
export const readDatabaseMoved = (state) => readJson(updatePaths(state).databaseStamp)?.moved ?? null;
export const readDatabaseClaim = (state) => readJson(updatePaths(state).databaseStamp)?.claim ?? null;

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
 * A move or a restore that has not finished: the memory is not to be served, copied or rendered until it has. Null when the memory stands as served.
 * @returns {{ by: "move" | "restore", from: string, to: string } | null}
 */
export function memoryUnsettled(state) {
  const stamp = readJson(updatePaths(state).databaseStamp);
  return stamp?.state === "loading" ? { by: stamp.by, from: stamp.from, to: stamp.to } : null;
}

export const unsettledWhy = ({ by, from, to }) =>
  by === "restore"
    ? "a restore did not finish loading the memory: run `veractl restore` again"
    : `a move of the memory from ${said(from)} to ${said(to)} did not finish: \`veractl memory move\` finishes it with memory.database set to the second, or undoes it with it set back to the first`;

/** Writes that the memory is being loaded, before anything of it is touched. `from` is where it is, `to` where it is going. One write holds the record as it was (`before`). */
export function beginLoading(state, { by, from, to }) {
  const file = updatePaths(state).databaseStamp;
  const stamp = readJson(file);
  // A load finished later keeps what the first one found.
  const before = stamp?.state === "loading" ? stamp.before : stamp;
  writeJson(file, { ...stamp, database: stamp?.database ?? from, claim: stamp?.claim ?? randomUUID(), state: "loading", by, from, to, before });
}

/** The memory is in `database` and whole. An installation that had no record and whose memory is bundled again keeps none. */
export function endLoading(state, database) {
  const file = updatePaths(state).databaseStamp;
  if (readJson(file)?.before === null && database === BUNDLED) rmSync(file, { force: true });
  else writeJson(file, { database, claim: claimOf(state), state: "serving" });
}

/** The record as `beginLoading` found it, keeping the claim it made: a target that was marked with it is still this installation's. */
export function putRecordBack(state) {
  const { before, claim } = readJson(updatePaths(state).databaseStamp) ?? {};
  writeJson(updatePaths(state).databaseStamp, { ...before, ...(claim ? { claim } : {}) });
}

/**
 * What an undone move or a restore into another place leaves behind is marked `retired`, so that pointing back at it is refused rather than served as the memory it no longer is.
 * Only a database that already carries this installation's mark: one that was never reached is left as it was.
 */
export async function retireOutside({ url, claim, tenant, project, exec }) {
  await checkDatabase({ url, claim, tenant, project, states: ["serving", "loading", "retired"], readOnly: true, exec });
  const env = databaseEnv(url);
  const asked = await exec(standingArgs(), { env });
  if (asked.code !== 0) throw new Error(`memory: the database did not say how it stands: ${asked.stderr.trim().slice(-300)}`);
  if (!asked.stdout.trim()) return;
  const marked = await exec(markDatabaseArgs({ claim, tenant, state: "retired" }), { env });
  if (marked.code !== 0) throw new Error(`memory: the database could not be marked: ${marked.stderr.trim().slice(-300)}`);
}

/**
 * For a restore, before the render that checks it: the memory is about to be replaced by the backup's, so it is where the backup's was (`database`, a location, or null for the bundled
 * one) and marked as it was (`claim`). Nothing is written for a bundled memory on an installation that has only ever had one.
 */
export function adoptDatabase(state, database, claim = null) {
  const file = join(state, "hindsight.env");
  const current = readDatabaseStamp(state) ?? databaseOf(existsSync(file) ? readFileSync(file, "utf8") : null) ?? BUNDLED;
  if (database === null && current === BUNDLED) return;
  writeJson(updatePaths(state).databaseStamp, { ...readJson(updatePaths(state).databaseStamp), database: database ?? BUNDLED, ...(claim ? { claim } : {}) });
}

/**
 * Called by every render before it writes `hindsight.env`. Where the memory is: what the stamp records, else what the file the last render left says, else, for an installation whose
 * Hindsight was rendered before (memory switched off since), the bundled one. An installation that has none of the three is new and may name either.
 *
 * Another address for a marked outside database is taken for a rename and written down with the address the mark was last found at (`moved`): whatever starts Hindsight finds the mark
 * there first (`checkRecordedDatabase`), so that an empty database is not served under the new name.
 * @param {{ state: string, previousEnv: string | null, nextEnv: string }} args - the text of `hindsight.env` before this render writes it, and the one it will write
 */
export function settleDatabase({ state, previousEnv, nextEnv }) {
  const to = databaseOf(nextEnv);
  const recorded = readDatabaseStamp(state);
  const from = recorded ?? databaseOf(previousEnv) ?? (readStamp(state) === null ? null : BUNDLED);
  if (from !== null && from !== to) {
    const stamp = readJson(updatePaths(state).databaseStamp);
    if (stamp?.claim && recorded !== null && recorded !== BUNDLED && to !== BUNDLED) {
      const found = stamp.moved ?? recorded;
      writeJson(updatePaths(state).databaseStamp, { database: to, claim: stamp.claim, ...(to === found ? {} : { moved: found }) });
      return;
    }
    const undo = recorded === null ? "" : ` If ${said(from)} never held a memory (a first install that named the wrong one), remove ${updatePaths(state).databaseStamp} and render again.`;
    throw new Error(
      `render: the memory of this installation is in ${said(from)} and tenant.yaml now puts it in ${said(to)}. A render does not move a memory: Hindsight started there would answer from whatever it holds, ` +
        `nothing at all if it is new. To move it there, run \`veractl memory move\`; else set memory.database back to what it was.${undo}`,
    );
  }
  if (recorded === null && to !== BUNDLED) {
    writeJson(updatePaths(state).databaseStamp, { database: to });
    claimOf(state);
  }
}

/**
 * `checkDatabase` as this installation's record asks for it: with its claim and, after its address changed, the mark already there; finding it settles the change. `readOnly` writes
 * nothing, neither there nor here.
 */
export async function checkRecordedDatabase({ state, url, tenant, project, alone = false, states, readOnly = false, requireMark = false, exec }) {
  const file = updatePaths(state).databaseStamp;
  const claim = readOnly ? readDatabaseClaim(state) ?? randomUUID() : claimOf(state);
  const moved = readDatabaseMoved(state);
  await checkDatabase({ url, claim, tenant, project, alone, requireMark: requireMark || moved !== null, states, readOnly, exec });
  if (moved !== null && !readOnly) {
    const { moved: _, ...stamp } = readJson(file);
    writeJson(file, stamp);
  }
}

/**
 * An outside memory database is checked, and marked as this installation's, before Hindsight starts on it, by `up` and by the installer. Throws what it refuses; says why when the
 * database could not be asked, and the caller then leaves Hindsight as it is. Null when it was accepted, and for the bundled one, which asks nothing.
 * @param {{ state: string, tenantId: string, composeArgs: string[], project: string, exec: (args: string[], options?: object) => Promise<{ code: number, stdout: string, stderr: string }>, log: (line: string) => void }} args - `composeArgs`: `compose` and the project's own arguments
 */
export async function claimOutsideDatabase({ state, tenantId, composeArgs, project, exec, log }) {
  const file = join(state, "hindsight.env");
  const url = databaseUrlOf(existsSync(file) ? readFileSync(file, "utf8") : null);
  if (!url) return null;
  // Hindsight's bridge is there once a container on it has been made, which the check's needs before the first `up`.
  if ((await exec(["network", "inspect", HINDSIGHT_NETWORK.name])).code !== 0) {
    const made = await exec([...composeArgs, "create", "hindsight"]);
    if (made.code !== 0) throw new Error(`memory: docker compose create hindsight failed (exit ${made.code}): ${made.stderr.trim().slice(-300)}`);
  }
  log("checking the memory's database ...");
  try {
    await checkRecordedDatabase({ state, url, tenant: tenantId, project, exec });
  } catch (err) {
    if (err.refused !== false) throw err;
    return err.message;
  }
  return null;
}
