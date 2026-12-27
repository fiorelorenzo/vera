// A page too long to hand over at once (docs/develop/servers/browser.md, "A long page"): its outline and what is likely needed
// first, every part left out named with what it holds and how to ask for it, and the ways to ask, `within`, `find` and `full`.
// Nothing is dropped without a line that says so: each element of the tree is either written or inside exactly one named part.
//
// The guard's own lines are those that do not start with `uid=` after their indent. A page's lines all do: a record that ran
// over several lines is written on one here.
import { assemble, shortTree } from "./short-reading.mjs";

/** A reading of more characters than this is not handed over whole unless `full` asks. */
export const LONG_READING = 40_000;
// What a long reading writes of the tree, what of that the outline may take, the most one part holds where it can be cut, and
// the runs of elements too small to be worth a line and a call of their own, written as long as they add no more than `SPARE`.
const SHOWN = 20_000;
const OUTLINE = 10_000;
const PART = 30_000;
const SMALL = 1500;
const SPARE = 8000;
const FOUND = 20;
const FOUND_CHARS = 15_000;

const OUTLINE_ROLES = new Set([
  "heading", "banner", "navigation", "main", "complementary", "contentinfo", "region", "search", "form", "dialog", "alertdialog", "table", "grid", "list",
  "article", "tablist", "menu", "tree", "Iframe",
]);
const DIALOGS = new Set(["dialog", "alertdialog"]);
const CONTROLS = new Set([
  "link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "switch", "slider", "spinbutton",
  "DisclosureTriangle",
]);
const BREAKS = /[\r\n\u2028\u2029]+/g;
const UID = /^\d+_\d+$/;
const FOCUSED = /(?:^| )focused(?: |$)/;

const count = (n) => n.toLocaleString("en-US");
// A page's words inside a line of the guard's: cut, and quoted so that they cannot be taken for the guard's.
const quoted = (text) => {
  const plain = String(text).replace(/\s+/g, " ").trim();
  return JSON.stringify(plain.length > 60 ? `${plain.slice(0, 60)}…` : plain);
};

/** What is asked of a reading, out of a call's arguments, or the words that say why it cannot be. */
export function requestOf(args) {
  const { within, find, full } = args ?? {};
  if (within !== undefined && !(typeof within === "string" && UID.test(within.trim()))) return { error: "`within` is the uid of an element or of a part, as a reading names it." };
  if (find !== undefined && !(typeof find === "string" && find.trim() && find.length <= 200)) return { error: "`find` is the words to look for, at most 200 characters." };
  if (full !== undefined && typeof full !== "boolean") return { error: "`full` is true or false." };
  return { within: within?.trim(), find: find?.trim(), full: full === true };
}

/** The schema and the two sentences `take_snapshot` gains. */
export const READING_PROPERTIES = {
  within: { type: "string", description: "A uid: only that element, or the part a reading named." },
  find: { type: "string", description: "Words: only the elements that hold them all, with what is around each." },
  full: { type: "boolean", description: "The whole page, however long." },
};
export const READING_HELP = "A long page comes with its parts named: ask for one with `within`, or use `find` when you know the words. Ask for `full` only when you need all of it.";

// The tree as arrays: each item's parent, where what is under it ends, and the characters before it.
function shape(items) {
  const parent = new Int32Array(items.length);
  const end = new Int32Array(items.length);
  const before = new Array(items.length + 1).fill(0);
  const lines = items.map((item) => item.line.replace(BREAKS, "\\n"));
  const open = [];
  for (let i = 0; i < items.length; i++) {
    while (open.length && items[open.at(-1)].level >= items[i].level) end[open.pop()] = i;
    parent[i] = open.length ? open.at(-1) : -1;
    open.push(i);
    before[i + 1] = before[i] + lines[i].length + 1;
  }
  for (const i of open) end[i] = items.length;
  return { items, lines, parent, end, before };
}

// A forest is a run of siblings with all that is under them: `[from, to)`.
const sizeOf = (tree, from, to) => tree.before[to] - tree.before[from];

// What of the forest is written, and the parts that are not: `{ shown, parts }`, `shown` a mark for each item and `parts` runs of
// siblings in order, each `{ from, to }`.
function plan(tree, from, to, { asked = false } = {}) {
  const { items, parent, end } = tree;
  const shown = new Uint8Array(items.length);
  if (sizeOf(tree, from, to) <= LONG_READING) {
    shown.fill(1, from, to);
    return { shown, parts: [] };
  }
  let used = 0;
  // An item is written with what it stands under, so that nothing written hangs from nowhere.
  const add = (i, room = SHOWN, forced = false) => {
    const chain = [];
    for (let at = i; at >= from && !shown[at]; at = parent[at]) chain.push(at);
    const cost = chain.reduce((sum, at) => sum + sizeOf(tree, at, at + 1), 0);
    if (!forced && used + cost > room) return false;
    used += cost;
    for (const at of chain) shown[at] = 1;
    return true;
  };
  // What was asked for by name is written at least as far as its first line, so that asking again always gets further.
  if (from === 0 || asked) add(from, SHOWN, true);
  for (let i = from; i < to; i++) if (DIALOGS.has(items[i].role)) for (let j = i; j < end[i] && add(j); j++);
  for (let i = from + 1; i < to; i++) if (FOCUSED.test(items[i].tail ?? "") && items[i].role !== "RootWebArea") add(i);
  for (let i = from; i < to; i++) if (OUTLINE_ROLES.has(items[i].role)) add(i, OUTLINE);
  let main = from;
  for (let i = from; i < to; i++) {
    if (items[i].role === "main") {
      main = i;
      break;
    }
  }
  for (let i = main; i < to && add(i); i++);
  // The parts: siblings left out one after another, cut where they would be too much to hand over at once.
  const runs = [];
  for (let i = from; i < to; ) {
    if (shown[i]) {
      i++;
      continue;
    }
    let stop = end[i];
    while (stop < to && !shown[stop] && parent[stop] === parent[i] && sizeOf(tree, i, end[stop]) <= PART) stop = end[stop];
    runs.push({ from: i, to: stop, size: sizeOf(tree, i, stop) });
    i = stop;
  }
  // The smallest first: as many lines of parts as can be are spared.
  let spare = SPARE;
  for (const run of [...runs].sort((a, b) => a.size - b.size)) {
    if (run.size > SMALL || run.size > spare) break;
    spare -= run.size;
    shown.fill(1, run.from, run.to);
    run.written = true;
  }
  return { shown, parts: runs.filter((run) => !run.written) };
}

// The heading a part is found under: its own first line's, else the last one before it.
function headingOf(tree, at) {
  for (let i = at; i >= 0; i--) if (tree.items[i].role === "heading" && tree.items[i].name) return tree.items[i].name;
  return null;
}

function partLine(tree, part) {
  const { items } = tree;
  const first = items[part.from];
  let controls = 0;
  let texts = 0;
  for (let i = part.from; i < part.to; i++) {
    if (CONTROLS.has(items[i].role)) controls++;
    else if (items[i].role === "StaticText") texts++;
  }
  const heading = headingOf(tree, part.from);
  const what = first.role !== "StaticText" && first.name?.trim().length > 2 ? `, starts at ${first.role} ${quoted(first.name)}` : "";
  const where = heading && !(first.role === "heading" && first.name === heading) ? `, under heading ${quoted(heading)}` : "";
  return `${" ".repeat(first.level)}[left out: ${count(controls)} controls, ${count(texts)} texts, ${count(sizeOf(tree, part.from, part.to))} characters${what}${where}; within: "${first.uid}"]`;
}

// The forest `[from, to)` as it is written under a plan, its indent starting at `base`.
function write(tree, from, to, { shown, parts }) {
  const out = [];
  let next = 0;
  for (let i = from; i < to; ) {
    if (parts[next]?.from === i) {
      out.push(partLine(tree, parts[next]));
      i = parts[next++].to;
      continue;
    }
    if (shown[i]) out.push(tree.lines[i]);
    i++;
  }
  return out;
}

const notWhole = (tree, from, to, plan) => {
  const left = plan.parts.reduce((sum, part) => sum + sizeOf(tree, part.from, part.to), 0);
  return `NOT THE WHOLE PAGE: ${count(left)} of its ${count(sizeOf(tree, from, to))} characters are left out, in the ${plan.parts.length} parts marked [left out …] below. `
    + "take_snapshot with within (a part's uid) reads one, find (words) looks through all of it, full: true gives everything.";
};

// The forest a uid stands for: the part it names, however deep in other parts, or else the element with all under it.
function forestOf(tree, uid) {
  let from = 0;
  let to = tree.items.length;
  let asked = false;
  for (;;) {
    const { parts } = plan(tree, from, to, { asked });
    const named = parts.find((part) => tree.items[part.from].uid === uid);
    if (named) return [named.from, named.to];
    const at = tree.items.findIndex((item, i) => i >= from && i < to && item.uid === uid);
    if (at < 0) return null;
    const holder = parts.find((part) => at >= part.from && at < part.to);
    // The part that holds it is looked into, as asking for it would.
    if (!holder || (holder.from === from && holder.to === to)) return [at, tree.end[at]];
    [from, to, asked] = [holder.from, holder.to, true];
  }
}

const saidBy = (item) => `${item.name ?? item.line} ${(item.tail ?? "").replace(/(^| )url="[^"]*"/g, "")}`.toLowerCase();

function found(tree, from, to, words) {
  const { items, parent } = tree;
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  for (let i = from; i < to; i++) {
    const said = saidBy(items[i]);
    if (wanted.every((word) => said.includes(word))) hits.push(i);
  }
  if (!hits.length) return [`Nothing on this page holds ${quoted(words)}. The whole page was searched${from || to < items.length ? " within that part" : ""}.`];
  const { parts } = plan(tree, 0, items.length);
  const out = [];
  let written = -1;
  let chars = 0;
  let given = 0;
  for (const at of hits) {
    if (given === FOUND || chars > FOUND_CHARS) break;
    given++;
    // With what it stands in, and two lines before and after it.
    const near = new Set([at]);
    if (parent[at] >= 0) near.add(parent[at]);
    for (let i = Math.max(from, at - 2); i <= Math.min(to - 1, at + 2); i++) near.add(i);
    const part = parts.find((other) => at >= other.from && at < other.to);
    const heading = headingOf(tree, at);
    const where = `[match ${given}${heading ? ` under heading ${quoted(heading)}` : ""}${part ? `, in the part within: "${items[part.from].uid}"` : ""}]`;
    out.push(where);
    chars += where.length;
    for (const i of [...near].sort((a, b) => a - b)) {
      if (i <= written && i !== at) continue;
      out.push(tree.lines[i]);
      chars += tree.lines[i].length;
    }
    written = Math.max(written, ...near);
  }
  return [`${count(hits.length)} elements hold ${quoted(words)}${given < hits.length ? `; the first ${given} are below, ${count(hits.length - given)} more are not shown: add words to narrow them` : ""}.`, ...out];
}

/**
 * A tool result's text as the model is given it: the short tree where it is not long or `full` asks for it, else the long
 * reading of it, or what `within` and `find` ask of it. The very text where there is no tree to read.
 * @param {string} text
 * @param {{ within?: string, find?: string, full?: boolean }} [request] as `requestOf` answers it
 */
export function reading(text, request = {}, { limitMs, limit = LONG_READING } = {}) {
  const { within, find, full } = request;
  const short = shortTree(text, limitMs === undefined ? {} : { limitMs });
  if (!short) return within || find ? `within and find could not be used on this page; this is all of it.\n${text}` : text;
  const whole = () => assemble(short, [...short.note, ...short.items.map((item) => item.line)]);
  if (!within && !find && (full || short.items.reduce((sum, item) => sum + item.line.length + 1, 0) <= limit)) return whole();
  try {
    const tree = shape(short.items);
    let from = 0;
    let to = tree.items.length;
    if (within) {
      const forest = forestOf(tree, within);
      if (!forest) return `There is no element ${within} on this page now. Call take_snapshot without within to see what is there.`;
      [from, to] = forest;
    }
    if (find) return assemble(short, [...short.note, ...found(tree, from, to, find)]);
    const planned = full ? { shown: new Uint8Array(tree.items.length).fill(1), parts: [] } : plan(tree, from, to, { asked: Boolean(within) });
    const head = [];
    if (within) head.push(`Part ${within} of the page only; the rest of the page is not here.`);
    if (planned.parts.length) head.push(notWhole(tree, from, to, planned));
    return assemble(short, [...head, ...short.note, ...write(tree, from, to, planned)]);
  } catch (error) {
    console.error(`[browser-guard] the long reading was not made: ${error.message}`);
    return whole();
  }
}

/**
 * The trees the guard holds to answer `within` and `find` from, one for a tab, in memory and nowhere else.
 */
export function createKeptTrees({ max = 12, maxChars = 4_000_000, maxAgeMs = 60 * 60 * 1000, now = Date.now } = {}) {
  const kept = new Map(); // tab -> { text, at, ... }
  const sweep = () => {
    for (const [tab, entry] of kept) if (now() - entry.at > maxAgeMs) kept.delete(tab);
    let chars = 0;
    for (const entry of kept.values()) chars += entry.text.length;
    for (const [tab, entry] of kept) {
      if (kept.size <= max && chars <= maxChars) break;
      chars -= entry.text.length;
      kept.delete(tab);
    }
  };
  return {
    /** `entry.text` is the server's whole tree; a newer one of the same tab takes its place. */
    keep(tab, entry) {
      kept.delete(tab);
      kept.set(tab, { ...entry, at: now() });
      sweep();
    },
    get(tab) {
      sweep();
      return kept.get(tab);
    },
    drop: (tab) => kept.delete(tab),
    clear: () => kept.clear(),
    size: () => kept.size,
  };
}
