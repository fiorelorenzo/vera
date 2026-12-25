// The one rule of `outside` levels a schema cannot say, since it compares two files: a level once set is never unset. Unset means "as today"
// (`../../tenant/outside.mjs`): what each paired machine had before there were levels, which cannot be asked for again once it was replaced.
// A connector that is removed takes its level with it, and so does one given to a person, which takes none.
//
// Pure: no I/O.
import { OUTSIDE_FUNCTIONS } from "../../tenant/outside.mjs";

const array = (value) => (Array.isArray(value) ? value : []);

/**
 * @param {object} before the tenant file as parsed YAML
 * @param {object} after what the change would write
 * @returns {Array<{ path: string, message: string }>}
 */
export function outsideProblems(before, after) {
  const unset = (path, name) => ({ path, message: `the level of ${name} cannot be unset: choose closed or another level` });
  const problems = OUTSIDE_FUNCTIONS.filter((key) => before.outside?.[key] !== undefined && after.outside?.[key] === undefined).map((key) => unset(`outside.${key}`, key));
  const kept = new Map(array(after.servers).map((server, index) => [server?.name, { server, index }]));
  for (const server of array(before.servers)) {
    const now = kept.get(server?.name);
    if (server?.outside !== undefined && now !== undefined && now.server.outside === undefined && now.server.owner === undefined) problems.push(unset(`servers[${now.index}].outside`, server.name));
  }
  return problems;
}
