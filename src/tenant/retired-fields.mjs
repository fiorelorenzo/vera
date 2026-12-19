// The tenant fields the product has stopped reading, and what the loader does with a file that still carries one: it drops the
// field before validation and says so, instead of refusing a file a person wrote when the field was valid
// (`parseTenantText`, `retiredPaths`). The schema is strict, so a key it no longer knows would otherwise fail the whole file.
//
// An entry is one of
//   { path: ["skillTrees", "workers"] }                      the key itself, wherever the path reaches it;
//   { path: ["roles", "*", "grants"], value: "dispatch.use" } one string inside the array the path reaches (the rest stays).
// `*` stands for every element of an array (or every value of an object) at that step. A path that is not there is skipped.
//
// A field belongs here only in the change that removes its schema entry AND every reader of it: while any live code reads the field,
// dropping it would silently turn a tenant's setting off. The mechanism, its tests
// and the doctor row (`retired-fields`) already work on whatever it names.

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

/** The loaded tenants' dropped paths, for `veractl doctor` (a tenant object has no room for a field the schema refuses). */
const DROPPED = new WeakMap();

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
 * Removes every retired field present in a parsed tenant document, in place.
 *
 * @param {unknown} doc - the parsed YAML.
 * @param {readonly RetiredField[]} [table]
 * @returns {Array<{ path: Array<string|number>, text: string }>} what was dropped, in the table's order.
 */
export function dropRetired(doc, table = RETIRED_FIELDS) {
  const dropped = [];
  for (const entry of table) {
    for (const hit of [...walk(doc, entry.path, [])]) {
      if (hit.parent === null) continue;
      if (entry.value === undefined) {
        if (Array.isArray(hit.parent)) continue;
        delete hit.parent[hit.key];
        dropped.push({ path: hit.at, text: retiredPathText(hit.at) });
      } else if (Array.isArray(hit.node) && hit.node.includes(entry.value)) {
        hit.parent[hit.key] = hit.node.filter((item) => item !== entry.value);
        dropped.push({ path: hit.at, text: `${retiredPathText(hit.at)} (${entry.value})` });
      }
    }
  }
  return dropped;
}

/** What `parseTenantText` dropped from the file this tenant came from (empty for one built another way). */
export function droppedRetired(tenant) {
  return DROPPED.get(tenant) ?? [];
}

export function rememberDropped(tenant, dropped) {
  DROPPED.set(tenant, dropped.map((d) => d.text));
}

export const retiredLine = (label, text) => `tenant.yaml: ${label} "${text}" is retired and ignored; remove it`;
