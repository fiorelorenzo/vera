// LOR-634: a change to `tenant.yaml` as a list of operations on paths, applied to the YAML document itself so the
// comments and layout of everything the change does not touch survive (the file is read by people too).
//
//   { op: "set",    path: ["voices", 0, "label"], value: "Aria" }   replace or create a value
//   { op: "unset",  path: ["features", "watch"] }                    remove a key, or an array element
//   { op: "append", path: ["servers"], value: { ... } }              add to the end of a list
//
// A path is an array of keys (strings) and indexes (non-negative integers). Everything here is about the SHAPE of the
// request; whether the result is a valid tenant, and whether the caller may change that path, is decided elsewhere
// (`policy.mjs`, `parseTenantText`).
import { isDeepStrictEqual } from "node:util";
import { isMap, isSeq, parseDocument } from "yaml";

const MAX_PATH_DEPTH = 12;
const MAX_VALUE_DEPTH = 20;
const MAX_STRING = 64 * 1024;
const MAX_OPS = 200;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export class OpsError extends Error {
  constructor(message, { path } = {}) {
    super(message);
    this.name = "OpsError";
    this.path = path;
  }
}

/** The way a path is written in messages and in `tenant-fields.mjs`: `voices[0].label`, `brand.palette.ink.fg`. */
export function pathToString(path) {
  return path.map((seg, i) => (typeof seg === "number" ? `[${seg}]` : i === 0 ? seg : `.${seg}`)).join("");
}

function checkPath(path, where) {
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_PATH_DEPTH) throw new OpsError(`${where}: a path is a list of 1 to ${MAX_PATH_DEPTH} keys`);
  for (const seg of path) {
    const ok = (typeof seg === "string" && seg.length > 0 && seg.length <= 200 && !FORBIDDEN_KEYS.has(seg)) || (Number.isInteger(seg) && seg >= 0);
    if (!ok) throw new OpsError(`${where}: "${String(seg).slice(0, 40)}" is not a usable key`, { path });
  }
}

function checkValue(value, where, depth = 0) {
  if (depth > MAX_VALUE_DEPTH) throw new OpsError(`${where}: the value is nested too deeply`);
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new OpsError(`${where}: a number must be finite`);
    return;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING) throw new OpsError(`${where}: a text is at most ${MAX_STRING} characters`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkValue(item, where, depth + 1);
    return;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new OpsError(`${where}: "${key}" is not a usable key`);
      checkValue(item, where, depth + 1);
    }
    return;
  }
  throw new OpsError(`${where}: only JSON values are accepted`);
}

/** Checks the shape of a list of operations; returns it unchanged. Throws `OpsError`. */
export function validateOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) throw new OpsError("a change needs at least one operation");
  if (ops.length > MAX_OPS) throw new OpsError(`a change has at most ${MAX_OPS} operations`);
  ops.forEach((op, i) => {
    const where = `operation ${i + 1}`;
    if (!op || typeof op !== "object" || Array.isArray(op)) throw new OpsError(`${where}: not an operation`);
    if (!["set", "unset", "append"].includes(op.op)) throw new OpsError(`${where}: op must be set, unset or append`);
    checkPath(op.path, where);
    if (op.op === "unset") {
      if ("value" in op) throw new OpsError(`${where}: unset takes no value`);
    } else {
      if (!("value" in op)) throw new OpsError(`${where}: ${op.op} needs a value`);
      checkValue(op.value, where);
    }
  });
  return ops;
}

const keyIn = (container, seg) => (isMap(container) ? container.get(seg, true) : isSeq(container) ? container.items[seg] : undefined);

/** The yaml library throws a plain Error for a path through a scalar; say it as an `OpsError`. */
function guarded(where, path, fn) {
  try {
    fn();
  } catch (err) {
    throw new OpsError(`${where}: ${err.message}`, { path });
  }
}

/** Applies the operations to the YAML `text` and returns the new text. Throws `OpsError`. */
export function applyOps(text, ops) {
  validateOps(ops);
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new OpsError(`the current tenant.yaml is not valid YAML: ${doc.errors[0].message}`);
  for (const [i, op] of ops.entries()) {
    const where = `operation ${i + 1} (${pathToString(op.path)})`;
    // Walk the parents: a path through a scalar, or past the end of a list, is a mistake to name, not to repair.
    let node = doc.contents;
    for (const [depth, seg] of op.path.slice(0, -1).entries()) {
      if (node === null || node === undefined) {
        // An absent parent: `set` creates it below, but only as a mapping.
        if (op.path.slice(depth).some((s) => typeof s === "number")) throw new OpsError(`${where}: ${pathToString(op.path.slice(0, depth))} does not exist, so there is no element to reach`, { path: op.path });
        break;
      }
      if (isSeq(node)) {
        if (typeof seg !== "number" || seg >= node.items.length) throw new OpsError(`${where}: there is no element ${seg} at ${pathToString(op.path.slice(0, depth + 1))}`, { path: op.path });
      } else if (!isMap(node)) {
        throw new OpsError(`${where}: ${pathToString(op.path.slice(0, depth))} is not something that has "${seg}" inside`, { path: op.path });
      }
      node = keyIn(node, seg);
    }
    const last = op.path.at(-1);
    if (op.op === "append") {
      const list = doc.getIn(op.path, true);
      if (!isSeq(list)) throw new OpsError(`${where}: not a list`, { path: op.path });
      guarded(where, op.path, () => doc.addIn(op.path, doc.createNode(op.value)));
    } else if (op.op === "unset") {
      if (!doc.hasIn(op.path)) throw new OpsError(`${where}: there is nothing there to remove`, { path: op.path });
      guarded(where, op.path, () => doc.deleteIn(op.path));
    } else {
      const parent = op.path.length > 1 ? doc.getIn(op.path.slice(0, -1), true) : doc.contents;
      if (isSeq(parent) && (typeof last !== "number" || last >= parent.items.length)) throw new OpsError(`${where}: set replaces an existing element; use append to add one`, { path: op.path });
      if (isMap(parent) && typeof last !== "string") throw new OpsError(`${where}: a key of a mapping is a name, not an index`, { path: op.path });
      guarded(where, op.path, () => doc.setIn(op.path, doc.createNode(op.value)));
    }
  }
  // Padded flow collections (`{ id: x }`), the way the tenants are written, for what the change itself adds.
  return keepLayout(text, doc.toString({ lineWidth: 0, flowCollectionPadding: true }));
}

// What the library's serialiser changes in lines nobody touched: the padding of a flow collection, the indent of a sequence under its
// key, and the indent of a comment that follows a blank line (it is read as the end of the item above and written at that item's
// indent). None of it is a change, and each would show in the history as one.
const MAX_ALIGN_CELLS = 25_000_000;
/** A line as the library may rewrite it: indent and flow padding dropped. */
const shape = (line) => line.trim().replace(/([[{]) +/g, "$1").replace(/ +([\]}])/g, "$1");

/**
 * `produced` is the library's text for the new document. Every line that is only a re-layout of a line of `original` (same words,
 * other indent or flow padding) is given back as it was written; what the change really touched keeps the library's text. If
 * the result would not mean the same as `produced` (a changed structure moved a line to another indent), `produced` is used.
 */
export function keepLayout(original, produced) {
  const a = original.split("\n");
  const b = produced.split("\n");
  const ka = a.map(shape);
  const kb = b.map(shape);
  let head = 0;
  while (head < a.length && head < b.length && ka[head] === kb[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && ka[a.length - 1 - tail] === kb[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if ((n + 1) * (m + 1) > MAX_ALIGN_CELLS) return produced;

  // The longest common run of lines between the first and the last that differ, then walked forward.
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = ka[head + i] === kb[head + j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const out = a.slice(0, head);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ka[head + i] === kb[head + j]) {
      out.push(a[head + i]);
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else out.push(b[head + j++]);
  }
  while (j < m) out.push(b[head + j++]);
  for (let k = 0; k < tail; k++) out.push(a[a.length - tail + k]);
  const text = out.join("\n");
  try {
    return isDeepStrictEqual(parseDocument(text).toJS(), parseDocument(produced).toJS()) ? text : produced;
  } catch {
    return produced;
  }
}

/** The value at `path` in an already-parsed config object, or `undefined`. */
export function getAt(object, path) {
  let node = object;
  for (const seg of path) {
    if (node === null || typeof node !== "object") return undefined;
    node = node[seg];
  }
  return node;
}
