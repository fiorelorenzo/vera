// The tenant fields the product no longer reads, kept only as the source of a clear refusal: a tenant file that still names one fails to load
// with a message naming the key and saying to delete it, instead of the schema's generic "unrecognized key" (`parseTenantText`).
//
// An entry is one of
//   { path: ["skillTrees", "workers"] }                      the key itself, wherever the path reaches it;
//   { path: ["roles", "*", "grants"], value: "dispatch.use" } one string inside the array the path reaches.
// `*` stands for every element of an array (or every value of an object) at that step. A path that is not there is skipped.
//
// A field belongs here in the change that removes its schema entry AND every reader of it.

/** @typedef {{ path: string[], value?: string }} RetiredField */

/** @type {readonly RetiredField[]} */
export const RETIRED_FIELDS = Object.freeze([
  // Coding left Vera (LOR-1280): the delegation settings, the agents' environment, the role bounds on assignments' approval and the
  // two capabilities that only assignments used, and (LOR-1294) the switch of the dispatch service, which is deleted.
  { path: ["features", "dispatch"] },
  { path: ["dispatch"] },
  { path: ["containerHarness"] },
  { path: ["skillTrees", "workers"] },
  { path: ["skills", "machine"] },
  // The skills history stays in a local git repository and is never pushed (LOR-1417): the repository to push to and the credential that pushed.
  { path: ["skills", "repo"] },
  { path: ["skills", "tokenRef"] },
  { path: ["roles", "*", "approval"] },
  { path: ["access", "member", "approval"] },
  { path: ["roles", "*", "grants"], value: "dispatch.use" },
  { path: ["roles", "*", "grants"], value: "repositories.add" },
  { path: ["access", "member", "grants"], value: "dispatch.use" },
  { path: ["access", "member", "grants"], value: "repositories.add" },
]);

const isContainer = (value) => value !== null && typeof value === "object";

/** `roles[1].grants`: the dotted path with array steps in brackets. */
export function retiredPathText(segments) {
  return segments.reduce((text, segment) => (typeof segment === "number" ? `${text}[${segment}]` : text ? `${text}.${segment}` : String(segment)), "");
}

function* walk(node, rest, at) {
  if (rest.length === 0) {
    yield { parent: null, key: null, at, node };
    return;
  }
  if (!isContainer(node)) return;
  const [step, ...tail] = rest;
  const keys = step === "*" ? Object.keys(node) : Object.hasOwn(node, step) ? [step] : [];
  for (const key of keys) {
    const here = [...at, Array.isArray(node) ? Number(key) : key];
    if (tail.length === 0) yield { parent: node, key, at: here, node: node[key] };
    else yield* walk(node[key], tail, here);
  }
}

/**
 * The retired fields present in a parsed tenant document, in the table's order.
 *
 * @param {unknown} doc - the parsed YAML.
 * @param {readonly RetiredField[]} [table]
 * @returns {Array<{ path: Array<string|number>, text: string }>}
 */
export function findRetired(doc, table = RETIRED_FIELDS) {
  const found = [];
  for (const entry of table) {
    for (const hit of walk(doc, entry.path, [])) {
      if (hit.parent === null) continue;
      if (entry.value === undefined) {
        if (!Array.isArray(hit.parent)) found.push({ path: hit.at, text: retiredPathText(hit.at) });
      } else if (Array.isArray(hit.node) && hit.node.includes(entry.value)) {
        found.push({ path: hit.at, text: `${retiredPathText(hit.at)} (${entry.value})` });
      }
    }
  }
  return found;
}

/** The refusal for one retired field. */
export const retiredMessage = (text) => `"${text}" was removed and is no longer read; delete it from the file`;
