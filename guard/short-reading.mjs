// The tree of a page as the model is given it: the browser server's own lines, without what it says twice
// (docs/develop/servers/browser.md, "The reading the model gets"). Nothing but the model's copy is made here: the guard reads
// labels, bot walls and a held password from the whole tree.
//
// The server writes one record per element, `<2 spaces per level>uid=<s>_<n> <role> "<name>" <attribute or attribute="value">...`,
// and escapes nothing, so a name or a value with a line break runs over several lines: a line that does not begin like a record
// goes on the one before. A record whose quotes cannot be told apart from its attributes is left exactly as the server wrote it.

const HEADING = "## Latest page snapshot";
// What a shortened reading says of itself, above the tree.
const TEXT_LINES = "A line with no role is text.";
const ADDRESSES = "An address starting with / or # is on this page's own site; … marks a part left out. take_snapshot with verbose: true gives every address whole.";
// What the server may write after the tree, each on a line of its own. From there on the text is left alone.
const AFTER = new Set([
  "## Third-party developer tools", "## WebMCP tools", "## Network requests", "## Console messages", "## Heap Snapshot Data", "## Extensions",
]);
// The server indents by two spaces a level; the reading by one, which says the same.
const RECORD = /^((?: {2})*)uid=(\d+_\d+) ([^\s"]+)(?: ([\s\S]*))?$/;
const NAMED = /^"([\s\S]*?)"((?: [A-Za-z][\w-]*(?:="[^"]*")?)*(?: \[selected in the DevTools Elements panel\])?)$/;
const ATTRIBUTES = /^(?:[A-Za-z][\w-]*(?:="[^"]*")?(?: |$))*(?:\[selected in the DevTools Elements panel\])?$/;
const BREAKS = /[^\S\r\n\u2028\u2029]*[\r\n\u2028\u2029]+\s*/g;
// Roles whose name is made of what is inside them, so that the text inside repeats it. A dialog's or a table's name is a
// label of its own and takes nothing from inside.
const NAMED_BY_CONTENT = new Set([
  "link", "button", "heading", "cell", "gridcell", "columnheader", "rowheader", "row", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
  "option", "checkbox", "radio", "switch", "treeitem", "listitem", "term", "tooltip", "LabelText", "DisclosureTriangle", "paragraph", "generic", "ignored",
]);
// Boxes that say nothing when they have no name and no state: their content stands where they stood.
const WRAPPERS = new Set(["generic", "ignored", "none", "presentation", "rowgroup", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "LabelText", "strong", "emphasis", "Section", "superscript", "subscript", "sectionheader", "sectionfooter"]);
const TEXT = new Set(["StaticText", "LineBreak", "InlineTextBox"]);
// A name longer than this past where the search begins is not looked through: the text is then kept.
const WINDOW = 1000;
const LONGEST_ADDRESS = 200;
const TRACKING = /^(?:utm_[\w-]*|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|mc_cid|mc_eid|igshid|_ga|_gl)(?:=|$)/i;

const norm = (text) => text.replace(/\s+/g, " ").trim();
const ALNUM = /[\p{L}\p{N}]/u;
// Where `text` stands as whole words in `name` at or after `from`, or -1.
function wordAt(name, text, from) {
  const window = name.length > from + text.length + WINDOW ? name.slice(0, from + text.length + WINDOW) : name;
  for (let at = window.indexOf(text, from); at >= 0; at = window.indexOf(text, at + 1)) {
    const end = at + text.length;
    if ((at === 0 || !ALNUM.test(name[at - 1]) || !ALNUM.test(text[0])) && (end === name.length || !ALNUM.test(name[end]) || !ALNUM.test(text.at(-1)))) return at;
  }
  return -1;
}
// Takes `text` out of the nearest name around it that still holds it after what was already taken: what is said again is
// left out only where the order of it is the order of the name.
function consume(around, text) {
  for (let i = around.length - 1; i >= 0; i--) {
    const holder = around[i];
    const at = wordAt(holder.name, text, holder.from);
    if (at >= 0) {
      holder.from = at + text.length;
      return true;
    }
  }
  return false;
}

// An address as the model needs it to choose a link. Anything left out is marked with `…`, which a browser never writes in
// an address, but for the page's own site, which a `/` or `#` at the start stands for.
function shortAddress(url, site) {
  if (!url.startsWith("http:") && !url.startsWith("https:")) return url.length > 60 ? `${url.slice(0, 40)}…` : url;
  let short = url;
  if (site && url.startsWith(site.origin) && url[site.origin.length] === "/") {
    const hash = url.indexOf("#");
    short = hash >= 0 && url.slice(0, hash) === site.page ? url.slice(hash) : url.slice(site.origin.length);
  }
  const query = short.indexOf("?");
  if (query >= 0 && short.indexOf("#") !== 0) {
    const hash = short.indexOf("#", query);
    const end = hash < 0 ? short.length : hash;
    const parts = short.slice(query + 1, end).split("&");
    const kept = parts.filter((part) => !TRACKING.test(part));
    if (kept.length < parts.length) short = `${short.slice(0, query)}${kept.length ? `?${kept.join("&")}&…` : "?…"}${short.slice(end)}`;
  }
  return short.length > LONGEST_ADDRESS ? `${short.slice(0, LONGEST_ADDRESS)}…` : short;
}

// One record into what is known of it. `name` is null where the quotes cannot be told apart from the attributes.
function read(record) {
  const rest = record.rest;
  if (rest.startsWith('"')) {
    const m = NAMED.exec(rest);
    // A name that holds what looks like an attribute may be a name and a value with quotes in it.
    if (m && !/" [A-Za-z][\w-]*="/.test(m[1])) Object.assign(record, { name: m[1], tail: m[2].slice(1) });
  } else if (ATTRIBUTES.test(rest)) {
    Object.assign(record, { name: "", tail: rest });
  }
  return record;
}

// The records of the tree, or null where the text is not one.
function records(lines) {
  const out = [];
  for (const line of lines) {
    const m = line.includes("uid=") ? RECORD.exec(line) : null;
    if (m) out.push({ depth: m[1].length / 2, uid: m[2], role: m[3], rest: m[4] ?? "", name: null, tail: "", kids: [] });
    else if (out.length) out.at(-1).rest += `\n${line}`;
    else return null;
  }
  // The blank line the server's text ends with.
  if (out.length) out.at(-1).rest = out.at(-1).rest.replace(/\n+$/, "");
  return out.length ? out.map(read) : null;
}

function tree(list) {
  const root = { depth: -1, kids: [] };
  const stack = [root];
  for (const node of list) {
    while (stack.at(-1).depth >= node.depth) stack.pop();
    stack.at(-1).kids.push(node);
    stack.push(node);
  }
  return root.kids;
}

function shorten(list) {
  const first = list[0];
  let site = null;
  if (first.role === "RootWebArea") {
    const url = /(?:^| )url="([^"]*)"/.exec(first.tail)?.[1];
    try {
      const at = url && new URL(url);
      if (at && at.protocol.startsWith("http")) site = { origin: at.origin, page: url.split("#")[0] };
    } catch {
      // Every address stays whole.
    }
  }
  let cut = false;
  let textLines = false;
  const around = [];
  const out = [];
  const print = (node, depth) => {
    let rest = node.rest;
    if (node.name !== null) {
      let tail = node.tail;
      if (node !== first && tail.includes('url="')) {
        tail = tail.replace(/(^| )url="([^"]*)"/, (whole, space, url) => {
          const short = shortAddress(url, site);
          if (short === url) return whole;
          cut = true;
          return `${space}url="${short}"`;
        });
      }
      const name = node.rest.startsWith('"') ? `"${node.name.replace(BREAKS, " ")}"` : "";
      // A value's lines are part of what was typed: they are written as `\n`.
      rest = [name, tail.replace(/\r\n|[\r\n\u2028\u2029]/g, "\\n")].filter(Boolean).join(" ");
    }
    // A line with nothing but its words is text. It keeps its uid: text is often what a page makes clickable.
    const text = node.role === "StaticText" && Boolean(node.name) && !node.tail;
    textLines ||= text;
    out.push(`${" ".repeat(depth)}uid=${node.uid}${text ? "" : ` ${node.role}`}${rest ? ` ${rest}` : ""}`);
  };
  const walk = (node) => {
    const name = node.name === null ? "" : norm(node.name);
    const states = node.name === null || (node.tail !== "" && !(node.role === "image" && /^url="[^"]*"$/.test(node.tail)));
    if (!states) {
      if (TEXT.has(node.role) && !node.kids.length && (!name || consume(around, name))) return [];
      // A wrapper or a picture that only says what is around it says it again.
      if ((WRAPPERS.has(node.role) || node.role === "paragraph" || node.role === "image") && name && consume(around, name)) {
        if (node.role === "image") cut ||= node.tail !== "";
        return node.kids.flatMap(walk);
      }
    }
    if (name && !WRAPPERS.has(node.role) && node !== first) consume(around, name);
    const holds = name && node !== first && NAMED_BY_CONTENT.has(node.role);
    if (holds) around.push({ name, from: 0 });
    const kids = node.kids.flatMap(walk);
    if (holds) around.pop();
    if (!states && !name) {
      if (WRAPPERS.has(node.role) || (node.role === "paragraph" && kids.length < 2)) return kids;
      if (node.role === "image" && !kids.length) {
        cut ||= node.tail !== "";
        return [];
      }
    }
    return [{ node, kids }];
  };
  const render = (items, depth) => {
    for (const { node, kids } of items) {
      print(node, depth);
      render(kids, depth + 1);
    }
  };
  render(tree(list).flatMap(walk), 0);
  return { text: out.join("\n"), textLines, cut };
}

/**
 * A tool result's text with its tree shortened, or the very text where there is no tree in it, the tree cannot be read or
 * anything fails: a page is never lost to this.
 */
export function shortReading(text) {
  try {
    const lines = String(text).split("\n");
    const heading = lines.indexOf(HEADING);
    let start = heading >= 0 ? heading + 1 : lines.findIndex((line) => RECORD.test(line));
    if (start < 0 || !RECORD.test(lines[start] ?? "")) return text;
    let end = start + 1;
    while (end < lines.length && !AFTER.has(lines[end])) end++;
    const list = records(lines.slice(start, end));
    if (!list) return text;
    const short = shorten(list);
    const said = [short.textLines && TEXT_LINES, short.cut && ADDRESSES].filter(Boolean).join(" ");
    const note = said ? [said] : [];
    const after = lines.slice(end);
    return [...lines.slice(0, start), ...note, short.text, ...after].join("\n") + (!after.length && text.endsWith("\n") ? "\n" : "");
  } catch (error) {
    console.error(`[browser-guard] the reading was not shortened: ${error.message}`);
    return text;
  }
}
