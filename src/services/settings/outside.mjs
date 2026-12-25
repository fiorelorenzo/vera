// The one rule of `outside` levels a schema cannot say, since it compares two files: a level once set is never unset. Unset means "as today"
// (`../../tenant/outside.mjs`): what each paired machine had before there were levels, which cannot be asked for again once it was replaced.
// A connector that is removed takes its level with it, and so does one given to a person, which takes none.
// An undo therefore leaves every level as it is now and puts back the rest, so a save that set a first level with something else can still be
// undone, the automatic put-back of a sign-in change included.
//
// Pure: no I/O.
import { parse as parseYaml } from "yaml";
import { OUTSIDE_FUNCTIONS } from "../../tenant/outside.mjs";
import { applyOps } from "./ops.mjs";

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

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What an undo writes: `restored`, the file as it would have been, with the `outside` levels of `current`, the file as it is now. A connector
 * or a voice the undo brings back, which `current` does not have or which takes no level there, keeps what it is restored with.
 * @param {string} current the text of `tenant.yaml` now
 * @param {string} restored the text the undo would write
 * @returns {string}
 */
export function keepOutside(current, restored) {
  const now = parseYaml(current) ?? {};
  const back = parseYaml(restored) ?? {};
  const ops = [];
  const keep = (path, is, was) => {
    if (same(is, was)) return;
    ops.push(is === undefined ? { op: "unset", path } : { op: "set", path, value: is });
  };
  keep(["outside"], now.outside, back.outside);
  for (const [list, key] of [["servers", "name"], ["voices", "id"]]) {
    const live = new Map(array(now[list]).map((entry) => [entry?.[key], entry]));
    array(back[list]).forEach((entry, index) => {
      const is = live.get(entry?.[key]);
      if (is !== undefined && is.owner === undefined && entry.owner === undefined) keep([list, index, "outside"], is.outside, entry.outside);
    });
  }
  return ops.length > 0 ? applyOps(restored, ops) : restored;
}
