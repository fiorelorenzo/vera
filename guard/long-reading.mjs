// A page too long to hand over at once (docs/develop/servers/browser.md, "A long page"): its outline and what is likely needed
// first, every part left out named with what it holds and how to ask for it, and the ways to ask, `within`, `find` and `full`.
// Nothing is dropped without a line that says so: each element of the tree is either written or inside exactly one named part.
// Nothing is held between calls: each asking is a new `take_snapshot`, and the browser server gives an element that is still
// there the same uid.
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
// The characters a part's line costs a reading, roughly.
const PART_LINE = 180;
// A line longer than this is cut where a reading is not the whole page.
const LONGEST_LINE = 8_000;
// What an open dialog and the focused element may add to a reading, over its parts.
const EXTRA = 8_000;
const FOUND = 20;
const FOUND_CHARS = 15_000;
const FOUND_LINE = 300;

const HEADINGS_AND_LANDMARKS = ["heading", "banner", "navigation", "main", "complementary", "contentinfo", "region", "search", "form", "dialog", "alertdialog"];
// What the outline is made of, tried in order until the parts it leaves are few enough to be named.
const OUTLINES = [new Set([...HEADINGS_AND_LANDMARKS, "table", "grid", "list", "article", "tablist", "menu", "tree", "Iframe"]), new Set(HEADINGS_AND_LANDMARKS), new Set()];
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
  // A model fills in what it does not use with nothing: an empty string is an argument not given.
  const given = (value) => (typeof value === "string" && !value.trim() ? undefined : value);
  const within = given(args?.within);
  const find = given(args?.find);
  const full = args?.full;
  if (within !== undefined && !(typeof within === "string" && UID.test(within.trim()))) return { error: "`within` is the uid of an element or of a part, as a reading names it." };
  if (find !== undefined && !(typeof find === "string" && find.length <= 200)) return { error: "`find` is the words to look for, at most 200 characters." };
  if (full !== undefined && typeof full !== "boolean") return { error: "`full` is true or false." };
  return { within: within?.trim(), find: find?.trim(), full: full === true };
}

/** The schema and the two sentences `take_snapshot` gains. */
export const READING_PROPERTIES = {
  within: { type: "string", description: "A uid: only that element, or the part a reading named." },
  find: { type: "string", description: "Words: only the elements that hold them all, with what is around each." },
  full: { type: "boolean", description: "The whole page, however long." },
};
export const PARTS_HELP = "A reading that says it is not the whole page names its parts: then ask for one with `within`, or use `find` when you know the words; a whole reading needs neither.";
export const READING_HELP = `${PARTS_HELP} Ask for \`full\` only when you need all of it.`;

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
    // Where the keyboard is does not move a cut: the same part is named after a click as before it.
    before[i + 1] = before[i] + lines[i].length + 1 - (FOCUSED.test(items[i].tail ?? "") ? " focused".length : 0);
  }
  for (const i of open) end[i] = items.length;
  const uids = new Map();
  for (const item of items) uids.set(item.uid, (uids.get(item.uid) ?? 0) + 1);
  return { items, lines, parent, end, before, once: (i) => uids.get(items[i].uid) === 1 };
}

// A forest is a run of siblings with all that is under them: `[from, to)`.
const sizeOf = (tree, from, to) => tree.before[to] - tree.before[from];

// What of the forest is written, and the parts that are not: `{ shown, parts, extra }`, `shown` a mark for each item and `parts`
// runs of siblings in order, each `{ from, to, name }`. `name` is a uid that the whole tree has once, so that it says one part.
// What comes and goes with the person's or the model's doing, an open dialog and the focused element, is `extra`: written
// over the parts and left in them, so that opening one moves no cut.
function plan(tree, from, to, { upTo = from, forced = false } = {}) {
  if (sizeOf(tree, from, to) <= LONG_READING) {
    const shown = new Uint8Array(tree.items.length);
    shown.fill(1, from, to);
    return { shown, parts: [] };
  }
  let made;
  for (const outline of OUTLINES) {
    made = drawn(tree, from, to, outline, { upTo, forced });
    if (made.written + made.parts.length * PART_LINE <= LONG_READING - 5_000) break;
  }
  return made;
}

// One drawing of the forest with the elements of `outline` in it. `forced` writes its first element and `upTo`, whatever they
// cost: what was asked for by name shows at least that, and no part inside it is named by it again.
function drawn(tree, from, to, outline, { upTo, forced }) {
  const { items, parent, end, once } = tree;
  const shown = new Uint8Array(items.length);
  let used = 0;
  // An item is written with what it stands under, so that nothing written hangs from nowhere.
  const add = (i, room = SHOWN, always = false) => {
    const chain = [];
    for (let at = i; at >= from && !shown[at]; at = parent[at]) chain.push(at);
    const cost = chain.reduce((sum, at) => sum + Math.min(sizeOf(tree, at, at + 1), LONGEST_LINE), 0);
    if (!always && used + cost > room) return false;
    used += cost;
    for (const at of chain) shown[at] = 1;
    return true;
  };
  if (forced || from === 0) {
    add(from, SHOWN, true);
    add(upTo, SHOWN, true);
  }
  for (let i = from; i < to; i++) if (outline.has(items[i].role)) add(i, OUTLINE);
  let main = from;
  for (let i = from; i < to; i++) {
    if (items[i].role === "main") {
      main = i;
      break;
    }
  }
  for (let i = main; i < to && add(i); i++);
  // The parts: siblings left out one after another, cut where they would be too much to hand over at once, and only where
  // what is cut off has a uid of its own to be named by.
  const runs = [];
  // Set where some of it can only be written: no uid in it is its own.
  let undivided = false;
  const nameIn = (a, b) => {
    for (let i = a; i < b; i++) if (once(i)) return items[i].uid;
    return null;
  };
  for (let i = from; i < to; ) {
    if (shown[i]) {
      i++;
      continue;
    }
    let stop = end[i];
    let name = nameIn(i, stop);
    while (stop < to && !shown[stop] && parent[stop] === parent[i] && (name === null || sizeOf(tree, i, end[stop]) <= PART)) {
      name ??= nameIn(stop, end[stop]);
      stop = end[stop];
    }
    const run = { from: i, to: stop, name, size: sizeOf(tree, i, stop) };
    const last = runs.at(-1);
    // Nothing of its own to be named by: it goes with the part before it, or else it is written.
    if (name === null && last && last.to === i && parent[last.from] === parent[i]) {
      last.to = stop;
      last.size += run.size;
    } else if (name === null) {
      shown.fill(1, i, stop);
      undivided = true;
    } else runs.push(run);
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
  const extra = new Uint8Array(items.length);
  let more = 0;
  const also = (i) => {
    for (let at = i; at >= from && !shown[at] && !extra[at]; at = parent[at]) {
      more += Math.min(sizeOf(tree, at, at + 1), LONGEST_LINE);
      extra[at] = 1;
    }
    return more < EXTRA;
  };
  for (let i = from + 1; i < to; i++) if (FOCUSED.test(items[i].tail ?? "") && items[i].role !== "RootWebArea") also(i);
  // A dialog's controls before its words, so that no length of text leaves out what it asks to press.
  for (let i = from; i < to; i++) {
    if (!DIALOGS.has(items[i].role)) continue;
    also(i);
    for (let j = i + 1; j < end[i]; j++) if (CONTROLS.has(items[j].role) && !also(j)) break;
    for (let j = i + 1; j < end[i] && also(j); j++);
  }
  return { shown, parts: runs.filter((run) => !run.written), extra, written: used + SPARE - spare + more, undivided };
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
  return `${" ".repeat(first.level)}[left out: ${count(controls)} controls, ${count(texts)} texts, ${count(sizeOf(tree, part.from, part.to))} characters${what}${where}; within: "${part.name}"]`;
}

/** A line as a reading that is not the whole page writes it: whole, or cut with a mark that says how much. */
export const cut = (line, offersFull = true) => (line.length <= LONGEST_LINE ? line : `${line.slice(0, LONGEST_LINE)}… [cut: ${count(line.length - LONGEST_LINE)} more characters on this line${offersFull ? "; full: true gives them" : ""}]`);

// The forest `[from, to)` as it is written under a plan, its indent starting at `base`.
function write(tree, from, to, { shown, parts, extra }, line) {
  const out = [];
  let next = 0;
  for (let i = from; i < to; ) {
    if (parts[next]?.from === i) {
      out.push(partLine(tree, parts[next]));
      for (; i < parts[next].to; i++) if (extra?.[i]) out.push(line(tree.lines[i]));
      next++;
      continue;
    }
    if (shown[i]) out.push(line(tree.lines[i]));
    i++;
  }
  return out;
}

const notWhole = (tree, from, to, plan, offersFull) => {
  const left = plan.parts.reduce((sum, part) => sum + sizeOf(tree, part.from, part.to), 0);
  return `NOT THE WHOLE PAGE: ${count(left)} of its ${count(sizeOf(tree, from, to))} characters are left out, in the ${plan.parts.length} parts marked [left out …] below. `
    + `take_snapshot with within (a part's uid) reads one, find (words) looks through all of it${offersFull ? ", full: true gives everything" : ""}.`;
};

// The start of a reading that could not be cut into parts and is too long all the same: the lines of its parts, and of the
// elements as many as fit.
function start(lines) {
  let chars = 0;
  return lines.filter((line) => line.trimStart().startsWith("[left out") || (chars += line.length + 1) <= SHOWN);
}

// What a uid stands for: the part it names, however deep in other parts; else the element with all under it; else, for an
// element with nothing under it, that element and those after it. `{ from, to, forced, upTo }`, or null where no element has it.
function forestOf(tree, uid) {
  const { items, parent, end } = tree;
  let from = 0;
  let to = items.length;
  let options = {};
  for (;;) {
    const { parts } = plan(tree, from, to, options);
    const named = parts.find((part) => part.name === uid);
    if (named) return { from: named.from, to: named.to, forced: true, upTo: items.findIndex((item, i) => i >= named.from && item.uid === uid), part: true };
    const at = items.findIndex((item, i) => i >= from && i < to && item.uid === uid);
    if (at < 0) return null;
    const holder = parts.find((part) => at >= part.from && at < part.to);
    // A part that holds it is looked into, as asking for that part would.
    if (holder && !(holder.from === from && holder.to === to)) {
      [from, to, options] = [holder.from, holder.to, { forced: true, upTo: items.findIndex((item, i) => i >= holder.from && item.uid === holder.name) }];
      continue;
    }
    let stop = end[at];
    if (stop === at + 1) while (stop < items.length && parent[stop] === parent[at] && sizeOf(tree, at, end[stop]) <= PART) stop = end[stop];
    return { from: at, to: stop, forced: true, upTo: at, onward: stop > end[at] };
  }
}

const saidBy = (item) => `${item.name ?? item.line} ${(item.tail ?? "").replace(/(^| )url="[^"]*"/g, "")}`.toLowerCase();
const squeeze = (text) => text.replace(/\s+/g, " ").trim();

// A line of an answer to `find`: around the first of the words where it is too long.
function around(line, words) {
  if (line.length <= FOUND_LINE) return line;
  const at = Math.max(0, line.toLowerCase().indexOf(words[0] ?? ""));
  const from = Math.max(0, Math.min(at - FOUND_LINE / 3, line.length - FOUND_LINE));
  // The element's uid and role stay, whatever is cut.
  const head = from ? `${/^ *(?:uid=\S+(?: [A-Za-z]+)?)?/.exec(line)[0]} … ` : "";
  return `${head}${line.slice(from, from + FOUND_LINE)}… [cut: ${count(line.length - FOUND_LINE)} characters of this line are not shown]`;
}

// The elements that hold every word, and the runs of neighbouring elements that hold the words as one phrase while none of
// them does alone, as a sentence broken by a word in bold is: each `[first, after the last]`. The tree does not tell that from
// words in two boxes side by side, whose own wrappers the short form leaves out, so a run is never given as a phrase of the page.
function matches(tree, from, to, words) {
  const { items, parent, end } = tree;
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  const phrase = wanted.join(" ");
  const single = new Uint8Array(items.length);
  for (let i = from; i < to; i++) {
    const said = saidBy(items[i]);
    if (wanted.every((word) => said.includes(word))) {
      single[i] = 1;
      hits.push([i, i + 1]);
    }
  }
  // Neighbours with nothing under them, one after another under the same element.
  for (let i = from; i < to; ) {
    let stop = i;
    while (stop < to && end[stop] === stop + 1 && parent[stop] === parent[i]) stop++;
    if (stop - i > 1) {
      let joined = "";
      const starts = [];
      for (let k = i; k < stop; k++) {
        starts.push(joined.length);
        joined += items[k].name ?? "";
      }
      // White space runs count as one space, and each place found is taken back to the elements it spans.
      const flat = [];
      const back = [];
      for (let c = 0; c < joined.length; c++) {
        const space = /\s/.test(joined[c]);
        if (space && (!flat.length || flat.at(-1) === " ")) continue;
        flat.push(space ? " " : joined[c].toLowerCase());
        back.push(c);
      }
      const text = flat.join("");
      let k = 0;
      for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + phrase.length)) {
        const first = back[at];
        const last = back[Math.min(back.length - 1, at + phrase.length - 1)];
        while (k + 1 < starts.length && starts[k + 1] <= first) k++;
        let until = k;
        while (until + 1 < starts.length && starts[until + 1] <= last) until++;
        if (until > k && !single.subarray(i + k, i + until + 1).includes(1)) hits.push([i + k, i + until + 1, true]);
      }
    }
    i = stop > i ? stop : i + 1;
  }
  return { wanted, hits: hits.sort((a, b) => a[0] - b[0]) };
}

function found(tree, from, to, words) {
  const { items, parent } = tree;
  const { wanted, hits } = matches(tree, from, to, words);
  const where = from || to < items.length ? "that part" : "the whole page";
  if (!hits.length) return [`Nothing found: no element holds all of ${quoted(words)}, and no run of neighbouring elements has it as a phrase. ${where[0].toUpperCase()}${where.slice(1)} was searched.`];
  const { parts } = plan(tree, 0, items.length);
  // What is written, once each and in the page's order, with a line of the guard's before each match.
  const lines = new Set();
  const marks = new Map();
  let chars = 0;
  let given = 0;
  for (const [first, after, across] of hits) {
    if (given === FOUND || chars > FOUND_CHARS) break;
    given++;
    // With what it stands in, and two lines before and after it.
    const near = parent[first] >= 0 ? [parent[first]] : [];
    for (let i = Math.max(from, first - 2); i < Math.min(to, after + 2) && near.length < 12; i++) near.push(i);
    for (const i of near) {
      if (lines.has(i)) continue;
      lines.add(i);
      chars += Math.min(tree.lines[i].length, FOUND_LINE);
    }
    const part = parts.find((other) => first >= other.from && first < other.to);
    const heading = headingOf(tree, first);
    marks.set(first, `[match ${given}${across ? ", across neighbouring elements" : ""}${heading ? ` under heading ${quoted(heading)}` : ""}${part ? `, in the part within: "${part.name}"` : ""}]`);
  }
  const runs = hits.filter((hit) => hit[2]).length;
  const said = runs ? ` (${runs === hits.length ? "no single element holds them: " : ""}${count(runs)} across neighbouring elements, which may be separate things on the page)` : "";
  const out = [`${count(hits.length)} matches for ${quoted(words)}${said}${given < hits.length ? `; the first ${given} are below, ${count(hits.length - given)} more are not shown: add words to narrow them` : ""}.`];
  for (const i of [...lines].sort((a, b) => a - b)) {
    if (marks.has(i)) out.push(marks.get(i));
    out.push(around(tree.lines[i], wanted));
  }
  return out;
}

// A tree the guard does not take apart (too large, too slow, not in the server's form): never handed over whole in answer to
// `within` or `find`, nor where it is over the limit and `full` did not ask.
function untaken(text, { within, find, full }, limit, offersFull) {
  if (full || (!within && !find && text.length <= limit)) return text;
  const all = offersFull ? " full: true gives all of it." : "";
  const said = `This page could not be taken apart (${count(text.length)} characters)`;
  if (within) return `${said}, so \`within\` cannot be used on it. find looks through it line by line.${all}`;
  const lines = text.split("\n");
  if (find) {
    const wanted = find.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = lines.filter((line) => wanted.every((word) => line.toLowerCase().includes(word)));
    const given = hits.slice(0, FOUND).map((line) => around(line, wanted));
    return [`${said}, so it was searched line by line: ${count(hits.length)} lines hold ${quoted(find)}${hits.length > given.length ? `, the first ${given.length} are below` : ""}.${all}`, ...given].join("\n");
  }
  let chars = 0;
  let stop = 0;
  while (stop < lines.length && chars + lines[stop].length <= SHOWN) chars += lines[stop++].length + 1;
  return [`NOT THE WHOLE PAGE: ${said.slice(0, 1).toLowerCase()}${said.slice(1)}, so only its first ${count(chars)} characters are here. find looks through all of it.${all}`, ...lines.slice(0, stop)].join("\n");
}

/**
 * A tool result's text as the model is given it: the short tree where it is not long or `full` asks for it, else the long
 * reading of it, or what `within` and `find` ask of it. The very text where there is no tree to read and it is not long.
 * @param {string} text
 * @param {{ within?: string, find?: string, full?: boolean }} [request] as `requestOf` answers it
 */
export function reading(text, request = {}, { limitMs, limit = LONG_READING, offersFull = true } = {}) {
  const { within, find, full } = request;
  const short = shortTree(text, limitMs === undefined ? {} : { limitMs });
  if (!short) return untaken(text, request, limit, offersFull);
  const whole = () => assemble(short, [...short.note, ...short.items.map((item) => item.line)]);
  if (!within && !find && (full || short.items.reduce((sum, item) => sum + item.line.length + 1, 0) <= limit)) return whole();
  try {
    const tree = shape(short.items);
    let forest = { from: 0, to: tree.items.length };
    const head = [];
    if (within) {
      const asked = forestOf(tree, within);
      if (asked) {
        forest = asked;
        head.push(asked.onward
          ? `From element ${within} on, and no more of the page than what follows it here.`
          : `${asked.part ? "Part" : "Element"} ${within} of the page only; the rest of the page is not here.`);
      } else head.push(`That part is gone from the page: no element ${within} is on it now. This is the page as it is.`);
    }
    if (find) return assemble(short, [...(forest.forced ? [] : head), ...short.note, ...found(tree, forest.from, forest.to, find)]);
    if (full) return assemble(short, [...head, ...short.note, ...write(tree, forest.from, forest.to, { shown: new Uint8Array(tree.items.length).fill(1), parts: [] }, (line) => line)]);
    const planned = plan(tree, forest.from, forest.to, forest);
    let lines = write(tree, forest.from, forest.to, planned, (line) => cut(line, offersFull));
    // The first reading alone is held to the limit: a part asked for by name is given, so that all of it can be had.
    if (!forest.forced && planned.undivided && lines.reduce((sum, line) => sum + line.length + 1, 0) > LONG_READING) {
      lines = start(lines);
      head.push(`NOT THE WHOLE PAGE: it cannot be divided into parts that can be asked for, so only its start is here. find looks through all of it${offersFull ? "; full: true gives it" : ""}.`);
    } else if (planned.parts.length) head.push(notWhole(tree, forest.from, forest.to, planned, offersFull));
    return assemble(short, [...head, ...short.note, ...lines]);
  } catch (error) {
    console.error(`[browser-guard] the long reading was not made: ${error.message}`);
    return untaken(text, request, limit, offersFull);
  }
}
