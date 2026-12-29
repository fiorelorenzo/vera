// Whether the release `veractl rollback` would go back to is safe for agents of one's own (`VERA_OWN_AGENTS`). It has to skip the scheduled chats on them, which
// 1.0.0-rc.110 is the first to do: an older one fails each run and ends by switching the schedule off. Read where an update records what a rollback goes to
// (`<state>/update/previous/release.json`), at every render, so that it changes only when an update or a rollback does.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, isVersion } from "./release.mjs";
import { readJson, updatePaths } from "./state.mjs";

/** The first release that skips those schedules while they are off. */
export const SKIPS_OWN_SCHEDULES = "1.0.0-rc.110";

/** What an update's undo tells the render of the release it puts back: the record `previous/` returns to once it is done (`run.mjs`). */
export const KEPT_RECORD = "VERA_UPDATE_KEPT_RECORD";

/** The record of the release a rollback goes to once the run in progress, if any, is over. */
function goesBackTo(state, env) {
  if (env[KEPT_RECORD]) return env[KEPT_RECORD];
  const { previousRelease, rollbackSource } = updatePaths(state);
  // A rollback that failed renders the release it was leaving while `previous/` still names that release, and its updater, being the older one, says nothing of it.
  const setAside = join(rollbackSource, "release.json");
  return existsSync(setAside) && readJson(previousRelease)?.images?.services === env.VERA_SERVICES_IMAGE ? setAside : previousRelease;
}

/**
 * Null where agents of one's own may be on for the installation whose state is `state`; else the release a rollback would go back to, `version` null where its record
 * names none. An installation no update has touched has nothing to go back to.
 * @param {string} state
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ version: string | null } | null}
 */
export function rollbackHoldsOwnAgents(state, env = process.env) {
  const record = goesBackTo(state, env);
  if (!existsSync(record)) return null;
  const version = readJson(record)?.version;
  if (!isVersion(version)) return { version: null };
  return compareVersions(version, SKIPS_OWN_SCHEDULES) >= 0 ? null : { version };
}
