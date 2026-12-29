// When `features.teams` may be true. An invitation into a team makes accounts that are in no role of the installation (`PERSON`), and a release that does not know them
// takes such an account for a member; and it rewrites an artifact's share without its teams, and deletes one shared only with a team when its owner is erased. So it
// needs a release that can be rolled back from safely: the one `veractl rollback` would go back to, as an update recorded it under `<state>/update/previous/`, has to
// know both too. A release says so in its compose file (`x-vera-knows`), which an update copies into that record, whichever
// release's updater ran. It also waits for people of a team to have a Vera of their own (LOR-2099): until then `OWN_VERA` refuses it everywhere.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { updatePaths } from "./state.mjs";

/** Whether a person of a team has a Vera of their own. LOR-2099 makes this true. */
const OWN_VERA = false;

export const TEAMS_REFUSAL = "features.teams cannot be true yet: a person of a team has no Vera of their own, and the release a rollback would go back to must know person accounts, an artifact shared with a team and a project a team owns";

/** What a release must say it knows before teams can be turned on over a rollback to it. */
const NEEDED = ["person-accounts", "team-shares", "team-projects"];

/** Whether the release whose product files are under `product` knows what teams write. */
export function knowsTeams(product) {
  try {
    const said = /^x-vera-knows:.*$/m.exec(readFileSync(join(product, "deploy/compose/compose.yml"), "utf8"))?.[0] ?? "";
    return NEEDED.every((word) => new RegExp(`\\b${word}\\b`).test(said));
  } catch {
    return false;
  }
}

/**
 * The sentence that refuses `features.teams` on the installation whose state is `state`, or null. An installation no update has touched has nothing to go back to.
 * @param {string} state
 * @param {{ ownVera?: boolean }} [product] what a spec replaces
 */
export function teamsRefusal(state, { ownVera = OWN_VERA } = {}) {
  const { previousDir, previousRelease } = updatePaths(state);
  const rollbackKnows = !existsSync(previousRelease) || knowsTeams(join(previousDir, "product"));
  return ownVera && rollbackKnows ? null : TEAMS_REFUSAL;
}

/** The sentence that refuses the parsed tenant file `tenant` on this installation, or null: what the loader and Settings ask. */
export const teamsRefusalOf = (tenant) => (tenant.features.teams ? teamsRefusal(process.env.VERA_STATE || defaultStateDir(tenant.id)) : null);
