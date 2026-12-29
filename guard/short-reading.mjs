// The tree of a page as the model is given it: the browser server's own lines, without what it says twice
// (docs/develop/servers/browser.md, "The reading the model gets"). Nothing but the model's copy is made here: the guard reads
// labels, bot walls and a held password from the whole tree.
//
// The server writes one record per element, `<2 spaces per level>uid=<s>_<n> <role> "<name>" <attribute or attribute="value">...`,
// and escapes nothing, so a name or a value with a line break runs over several lines: a line that does not begin like a record
// goes on the one before. A record whose quotes cannot be told apart from its attributes is left exactly as the server wrote it.

import { rootAddress } from "./gate-rules.mjs";

const HEADING = "## Latest page snapshot";
// What a shortened reading says of itself, above the tree.
const TEXT_LINES = "A line with no role is text.";
const ADDRESSES = "An address starting with / or # is on this page's own site; … marks a part left out. take_snapshot with verbose: true gives every address whole.";
// Nothing follows the tree: under the flags Vera runs the browser server with, a result that carries one ends with it
// (the sections the server can append belong to tools of their own or to categories that are off). So no line of a page, a
// `## Extensions` in a README among them, ends it.
// The server indents by two spaces a level; the reading by one, which says the same.
// Every pattern here is run over text a page wrote: none may go back over what it has read (short-reading.test.mjs times them).
const RECORD = /^((?: {2})*)uid=(\d+)_(\d+) ([^\s"]+)(?: ([\s\S]*))?$/;
const SELECTED = " [selected in the DevTools Elements panel]";
const KEY = /[\w-]/;
const LETTER = /[A-Za-z]/;
const SPACES = /\s+/g;
const BREAK = /[\r\n\u2028\u2029]/;
// Roles whose name is made of what is inside them, so that the text inside repeats it. A dialog's or a table's name is a
// label of its own and takes nothing from inside.
const NAMED_BY_CONTENT = new Set([
  "link", "button", "heading", "cell", "gridcell", "columnheader", "rowheader", "row", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
  "option", "checkbox", "radio", "switch", "treeitem", "listitem", "term", "tooltip", "LabelText", "DisclosureTriangle",
]);
// Boxes that say nothing when they have no name and no state: their content stands where they stood.
const WRAPPERS = new Set(["generic", "ignored", "none", "presentation", "rowgroup", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "LabelText", "strong", "emphasis", "Section", "superscript", "subscript", "sectionheader", "sectionfooter"]);
const LONGEST_ADDRESS = 200;
const HIERARCHY = /^[a-z][a-z0-9+.-]*:(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const TRACKING = /^(?:utm_[\w-]*|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|mc_cid|mc_eid|igshid|_ga|_gl)(?:=|$)/i;
// A tree longer than this, or one that is not done in this time, is passed on as it is: the shim answers every call of its
// browser on one thread.
const LONGEST_TREE = 1_000_000;
const LONGEST_PASS_MS = 500;

// An address as the model needs it to choose a link. What says where it leads (scheme, user, host and port) is never cut.
// Anything left out is marked with `…`, which a browser never writes in an address, but for the page's own site, which a `/`
// or `#` at the start stands for.
function shortAddress(url, site) {
  if (url.startsWith("data:") || url.startsWith("javascript:")) return url.length > 60 ? `${url.slice(0, 40)}…` : url;
  const scheme = HIERARCHY.exec(url)?.[0];
  if (!scheme) return url;
  let host = scheme.length;
  while (host < url.length && url[host] !== "/" && url[host] !== "?" && url[host] !== "#") host++;
  let short = url;
  if (site && url.startsWith(site.origin) && url[site.origin.length] === "/") {
    const hash = url.indexOf("#");
    // A path that starts with `//`, written alone, would name another host.
    if (hash >= 0 && url.slice(0, hash) === site.page) short = url.slice(hash);
    else if (url[site.origin.length + 1] !== "/") short = url.slice(site.origin.length);
    if (short !== url) host = 0;
  }
  const query = short.indexOf("?");
  const hash = short.indexOf("#");
  if (query >= 0 && (hash < 0 || hash > query)) {
    const end = hash < 0 ? short.length : hash;
    const parts = short.slice(query + 1, end).split("&");
    const kept = parts.filter((part) => !TRACKING.test(part));
    if (kept.length < parts.length) short = `${short.slice(0, query)}${kept.length ? `?${kept.join("&")}&…` : "?…"}${short.slice(end)}`;
  }
  const keep = Math.max(LONGEST_ADDRESS, host);
  return short.length > keep ? `${short.slice(0, keep)}…` : short;
}

// Where the attributes that end `text` can start: walks back over ` name` and ` name="value"` for as long as there are
// any, telling `at` each place it gets to.
function walkAttributes(text, at) {
  let end = text.endsWith(SELECTED) ? text.length - SELECTED.length : text.length;
  for (;;) {
    at(end);
    let from = end;
    if (text[end - 1] === '"') {
      const open = text.lastIndexOf('"', end - 2);
      if (open < 1 || text[open - 1] !== "=") return;
      from = open - 1;
    }
    let key = from;
    while (key > 0 && KEY.test(text[key - 1])) key--;
    if (key === from || !LETTER.test(text[key]) || text[key - 1] !== " ") return;
    end = key - 1;
  }
}

// One record into what is known of it. `name` is null where the quotes cannot be told apart from the attributes.
function read(record) {
  const rest = record.rest;
  if (rest.startsWith('"')) {
    let close = -1;
    walkAttributes(rest, (end) => {
      if (end >= 2 && rest[end - 1] === '"') close = end - 1;
    });
    const name = close > 0 ? rest.slice(1, close) : null;
    // A name that holds what looks like an attribute may be a name and a value with quotes in it.
    if (name !== null && !/" [A-Za-z][\w-]*="/.test(name)) Object.assign(record, { name, tail: rest.slice(close + 2) });
  } else {
    let start = 0;
    if (rest) walkAttributes(` ${rest}`, (end) => (start = end));
    if (start === 0) Object.assign(record, { name: "", tail: rest });
  }
  return record;
}

// The records of the tree in the server's order, or null where the text is not one.
function records(lines, inTime) {
  const out = [];
  for (const line of lines) {
    inTime();
    const m = line.includes("uid=") ? RECORD.exec(line) : null;
    if (m) out.push({ depth: m[1].length / 2, written: `${m[2]}_${m[3]}`, snapshot: Number(m[2]), node: Number(m[3]), role: m[4], rest: m[5] ?? "", name: null, tail: "", parent: null, end: 0, kids: 0, kept: true, level: 0 });
    else if (out.length) out.at(-1).rest += `\n${line}`;
    else return null;
  }
  if (!out.length) return null;
  // The blank line the server's text ends with.
  const last = out.at(-1);
  let length = last.rest.length;
  while (last.rest[length - 1] === "\n") length--;
  last.rest = last.rest.slice(0, length);
  for (const record of out) {
    inTime();
    read(record);
  }
  // Each one's parent, and where what is under it ends.
  const open = [];
  for (let i = 0; i < out.length; i++) {
    while (open.length && open.at(-1).depth >= out[i].depth) open.pop().end = i;
    out[i].parent = open.at(-1) ?? null;
    open.push(out[i]);
  }
  for (const record of open) record.end = out.length;
  return out;
}

const uid = (record) => `${record.snapshot}_${record.node}`;
const later = (a, b) => a.snapshot > b.snapshot || (a.snapshot === b.snapshot && a.node > b.node);

// Leaves out the texts and pictures under an element that only spell its name: all of them together, where joined in their
// order they are exactly the name, white space aside, and otherwise none. The server escapes nothing, so a page can write a
// line that looks like a record: it takes nothing with it unless it has the whole of what follows as its name, and a
// uid that stands before theirs, as the server's own numbering has it, and nothing is taken where its uid or one of
// theirs is written twice. Chrome itself writes one uid for several texts it generates (a bullet, a required field's
// asterisk), so that holds back that element alone, never the page.
function dropRepeats(list, inTime) {
  // What says something, in order, and how much of it, and how much that cannot be checked, comes before each record.
  const said = [];
  const before = new Uint32Array(list.length + 1);
  const length = new Uint32Array(list.length + 1);
  const unknown = new Uint32Array(list.length + 1);
  const uids = new Map();
  for (let i = 0; i < list.length; i++) {
    inTime();
    const record = list[i];
    uids.set(uid(record), (uids.get(uid(record)) ?? 0) + 1);
    let text = "";
    let doubt = 0;
    let drop = false;
    if (record.role === "StaticText" || record.role === "image") {
      drop = true;
      if (record.end > i + 1 || !stateless(record)) doubt = 1;
      else text = record.name.replace(SPACES, "");
    } else if (record.end === i + 1 && record.name) {
      // An element with nothing under it, such as a heading the server writes without its text: its name is a part of
      // the spelling, and it stays.
      text = record.name.replace(SPACES, "");
    }
    if (text) said.push({ record, text, drop });
    before[i + 1] = said.length;
    length[i + 1] = length[i] + text.length;
    unknown[i + 1] = unknown[i] + doubt;
  }
  const once = (record) => uids.get(uid(record)) === 1;
  let done = 0;
  for (let i = 0; i < list.length; i++) {
    inTime();
    const holder = list[i];
    // The server numbers its snapshots from 1.
    if (i < done || !holder.snapshot || !holder.name || !NAMED_BY_CONTENT.has(holder.role) || !once(holder)) continue;
    const name = holder.name.replace(SPACES, "");
    if (unknown[holder.end] !== unknown[i + 1] || length[holder.end] - length[i + 1] !== name.length) continue;
    let at = 0;
    let next = before[i + 1];
    for (; next < before[holder.end]; next++) {
      const { record, text } = said[next];
      if (!name.startsWith(text, at) || !later(record, holder) || !once(record)) break;
      at += text.length;
    }
    if (next < before[holder.end]) continue;
    for (let k = before[i + 1]; k < next; k++) if (said[k].drop) said[k].record.kept = false;
    done = holder.end;
  }
}

// Whether a record has no state. A picture's address is not one, nor a description that only says its name again.
function stateless(record) {
  if (record.name === null) return false;
  if (record.role !== "image") return record.tail === "";
  const description = ` description="${record.name}"`;
  const tail = ` ${record.tail}`;
  return /^(?: url="[^"]*")?$/.test(tail.startsWith(description) ? tail.slice(description.length) : tail);
}

function shorten(list, inTime) {
  const first = list[0];
  let site = null;
  if (first.role === "RootWebArea") {
    const url = rootAddress(first.rest);
    try {
      const at = url && new URL(url);
      if (at && at.protocol.startsWith("http")) site = { origin: at.origin, page: url.split("#")[0] };
    } catch {
      // Every address stays whole.
    }
  }
  dropRepeats(list, inTime);
  // From the end, so that a box knows how many stay under it.
  for (let i = list.length - 1; i >= 0; i--) {
    inTime();
    const record = list[i];
    if (record.kept && stateless(record)) {
      const blank = !record.name.trim();
      if (record.end === i + 1 && blank && (record.role === "StaticText" || record.role === "LineBreak" || record.role === "image")) record.kept = false;
      else if (!record.name && (WRAPPERS.has(record.role) || (record.role === "paragraph" && record.kids < 2))) record.kept = false;
    }
    if (record.parent) record.parent.kids += record.kept ? 1 : record.kids;
  }
  let cut = false;
  let textLines = false;
  const items = [];
  for (const record of list) {
    inTime();
    record.level = record.parent ? record.parent.level + (record.parent.kept ? 1 : 0) : 0;
    if (!record.kept) {
      // A picture's address goes with it.
      cut ||= record.role === "image" && record.tail !== "";
      continue;
    }
    let rest = record.rest;
    if (record.name !== null) {
      let tail = record.tail;
      if (record !== first && tail.includes('url="')) {
        // The last one: a description, written raw before it, can spell another.
        tail = tail.replace(/(^| )url="([^"]*)"(?![\s\S]* url=")/, (whole, space, url) => {
          const short = shortAddress(url, site);
          if (short === url) return whole;
          cut = true;
          return `${space}url="${short}"`;
        });
      }
      const name = record.rest.startsWith('"') ? `"${record.name.replace(SPACES, (run) => (BREAK.test(run) ? " " : run))}"` : "";
      // A value's lines are part of what was typed: they are written as `\n`.
      rest = [name, tail.replace(/\r\n|[\r\n\u2028\u2029]/g, "\\n")].filter(Boolean).join(" ");
    }
    // A line with nothing but its words is text. It keeps its uid: text is often what a page makes clickable.
    const text = record.role === "StaticText" && Boolean(record.name) && !record.tail;
    textLines ||= text;
    // As it was written: a page's own `uid=01_05` must not come out as another element's `uid=1_5`.
    items.push({
      uid: record.written,
      role: record.role,
      name: record.name,
      tail: record.tail,
      level: record.level,
      line: `${" ".repeat(record.level)}uid=${record.written}${text ? "" : ` ${record.role}`}${rest ? ` ${rest}` : ""}`,
    });
  }
  return { items, textLines, cut };
}

/**
 * A tool result's text taken apart, its tree shortened: `{ before, note, items, after, trailing }`, where `items` are the lines of
 * the short tree in order with what is known of each. Null where there is no tree in the text, the tree cannot be read, is too
 * long or takes too long, or anything fails: a page is never lost to this.
 */
export function shortTree(text, { limitMs = LONGEST_PASS_MS } = {}) {
  try {
    const source = String(text);
    if (source.length > LONGEST_TREE) return null;
    const until = performance.now() + limitMs;
    let steps = 0;
    const inTime = () => {
      if ((steps++ & 255) === 0 && performance.now() > until) throw new Error(`it took more than ${limitMs} ms`);
    };
    const lines = source.split("\n");
    // A tree with no heading begins the text, and a heading further down is a page's own words.
    const heading = RECORD.test(lines[0]) ? -1 : lines.indexOf(HEADING);
    const start = heading >= 0 ? heading + 1 : lines.findIndex((line) => RECORD.test(line));
    if (start < 0 || !RECORD.test(lines[start] ?? "")) return null;
    const list = records(lines.slice(start), inTime);
    if (!list) return null;
    const short = shorten(list, inTime);
    const said = [short.textLines && TEXT_LINES, short.cut && ADDRESSES].filter(Boolean).join(" ");
    return { before: lines.slice(0, start), note: said ? [said] : [], items: short.items, trailing: source.endsWith("\n") };
  } catch (error) {
    console.error(`[browser-guard] the reading was not shortened: ${error.message}`);
    return null;
  }
}

/** The text of a tool result from its parts, `body` standing where the tree was. */
export const assemble = (tree, body) => [...tree.before, ...body].join("\n") + (tree.trailing ? "\n" : "");

/** A tool result's text with its tree shortened, or the very text where that cannot be done. */
export function shortReading(text, options) {
  const tree = shortTree(text, options);
  return tree ? assemble(tree, [...tree.note, ...tree.items.map((item) => item.line)]) : text;
}
