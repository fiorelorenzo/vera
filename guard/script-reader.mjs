// What a script a voice wants to run may not visibly do (`evaluate_script`, an `initScript`), on a page where scripts
// run at all: one that moves money or where a message is being written takes none (`mcp-shim.mjs`).
//
// This is a guard against mistakes, not a sandbox. It tokenizes the source and refuses the plain ways to act: a click,
// a submit, a request that is not a GET, a write to the page or its stored data, going to another address. Whatever it
// cannot follow (a name built while running, a function reached by a computed key, the page's own code) runs
// (docs/develop/servers/browser.md, "A script only reads").
//
// It runs inside the LibreChat container beside `mcp-shim.mjs`, so it imports nothing.

const MAX_SOURCE = 50_000;

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};
const UNREADABLE = "it is written in a way the guard cannot read";

// ---------------------------------------------------------------------------------------------
// Tokens.

const PUNCT = [">>>=", "...", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "?", ":", "=", "."];
const ID_START = /[$_\p{ID_Start}]/u;
const ID_PART = /[$\u200c\u200d\p{ID_Continue}]/u;
const LINE_END = /[\n\r\u2028\u2029]/;
// After one of these words a `/` starts a regular expression; after `of`, `await` or `yield` it could be either.
const BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else"]);
const EITHER_WAY = new Set(["of", "await", "yield"]);
const CLOSER = { "(": ")", "[": "]", "{": "}", "${": "}$" };

function tokenize(src) {
  const tokens = [];
  const open = []; // indexes of the open brackets
  const templates = []; // the template tokens whose `${` is open, innermost last
  let i = 0;
  let newline = false;
  const push = (t, v) => {
    tokens.push({ t, v, nl: newline });
    newline = false;
    return tokens.length - 1;
  };
  const openAt = (v) => {
    open.push(push("p", v));
  };
  const close = (v) => {
    const from = open.pop();
    if (from === undefined || CLOSER[tokens[from].v] !== v) refuse(UNREADABLE);
    const at = push("p", v);
    tokens[from].match = at;
    tokens[at].match = from;
  };
  // Reads a template from just after its backtick or a `}`: a chunk, then `${` (an expression follows) or the end.
  const chunk = (tpl) => {
    let text = "";
    for (;;) {
      if (i >= src.length) refuse(UNREADABLE);
      const c = src[i];
      if (c === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        i += 1;
        tpl.chunks.push(text);
        push("tplend", "`");
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        tpl.chunks.push(text);
        templates.push(tpl);
        openAt("${");
        return;
      } else {
        text += c;
        i += 1;
      }
    }
  };
  // `if (`, `while (`, `for (` and `for await (`, not a method of that name: a `/` after their `)` starts an expression.
  const controls = (open) => {
    const at = tokens[open - 1]?.v === "await" ? open - 2 : open - 1;
    return ["if", "while", "for"].includes(tokens[at]?.v) && tokens[at - 1]?.v !== ".";
  };
  const regexAllowed = () => {
    const last = tokens.at(-1);
    if (!last) return true;
    if (last.t === "id") {
      if (tokens.at(-2)?.v === ".") return false;
      if (EITHER_WAY.has(last.v)) refuse(UNREADABLE);
      return BEFORE_REGEX.has(last.v);
    }
    if (last.t !== "p") return false;
    if (last.v === "}") refuse(UNREADABLE);
    if (last.v === "]" || last.v === "++" || last.v === "--") return false;
    if (last.v === ")") return controls(last.match);
    return true;
  };

  while (i < src.length) {
    const c = src[i];
    if (LINE_END.test(c)) {
      newline = true;
      i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && !LINE_END.test(src[i])) i += 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) refuse(UNREADABLE);
      if (LINE_END.test(src.slice(i, end))) newline = true;
      i = end + 2;
      continue;
    }
    // The HTML comment forms a browser still honours in a script.
    if (src.startsWith("<!--", i) || src.startsWith("-->", i)) refuse(UNREADABLE);
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < src.length && src[j] !== c; j++) {
        if (src[j] === "\n" || src[j] === "\r") refuse(UNREADABLE);
        if (src[j] === "\\") j += src[j + 1] === "\r" && src[j + 2] === "\n" ? 2 : 1;
      }
      if (j >= src.length) refuse(UNREADABLE);
      push("str", src.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (c === "`") {
      i += 1;
      const tpl = tokens[push("tpl", "`")];
      tpl.chunks = [];
      chunk(tpl);
      continue;
    }
    if (c === "}" && open.length && tokens[open.at(-1)].v === "${") {
      close("}$");
      i += 1;
      chunk(templates.pop());
      continue;
    }
    if (/\d/.test(c) || (c === "." && /\d/.test(src[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < src.length && (/[\w.]/.test(src[j]) || (/[+-]/.test(src[j]) && /e/i.test(src[j - 1]) && !/^0x/i.test(src.slice(i, i + 2))))) j += 1;
      push("num", src.slice(i, j));
      i = j;
      continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < src.length && ID_PART.test(src[j])) j += 1;
      push("id", src.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      for (; j < src.length; j++) {
        const d = src[j];
        if (LINE_END.test(d)) refuse(UNREADABLE);
        if (d === "\\") j += 1;
        else if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
      }
      if (j >= src.length) refuse(UNREADABLE);
      j += 1;
      while (j < src.length && ID_PART.test(src[j])) j += 1;
      push("re", src.slice(i, j));
      i = j;
      continue;
    }
    let p = PUNCT.find((q) => src.startsWith(q, i));
    if (!p) refuse(UNREADABLE); // a backslash, `#`, `@`: none of them belongs outside a literal in a reading script
    if (p === "?." && /\d/.test(src[i + 2] ?? "")) p = "?";
    i += p.length;
    if (p === "(" || p === "[" || p === "{") openAt(p);
    else if (p === ")" || p === "]" || p === "}") close(p);
    else push("p", p);
  }
  if (open.length) refuse(UNREADABLE);
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// What is known.

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

// Properties that act, whether called or handed on.
const ACTS = words(`click submit requestSubmit dispatchEvent setAttribute setAttributeNS removeAttribute toggleAttribute appendChild removeChild
  replaceChild replaceChildren replaceWith insertBefore insertAdjacentHTML insertAdjacentElement insertAdjacentText execCommand createContextualFragment
  setHTML setHTMLUnsafe attachShadow setItem removeItem postMessage writeText showPopover hidePopover togglePopover showPicker showModal pushState
  replaceState sendBeacon insertRule deleteRule replaceSync setNamedItem`);
// Words that are also ordinary data (`item.post`), so only a call of them, or the page's own handed on, is refused.
const ACTS_WHEN_CALLED = words("open send post write writeln reload reset share register unregister close requestClose navigate requestPayment setRangeText stepUp stepDown setProperty removeProperty");
// Methods that move or drop a node, refused unless the script made what they hang from.
const DOM_MOVES = words("remove append prepend before after toggle");
// The browser's own objects a script must not take apart to get around the names above.
const GUARDED = words("location history localStorage sessionStorage navigation");
const PAGE_ROOTS = words("window self top parent globalThis frames document location history navigator");
// Where a script's own copy of the page, or new nodes, come from.
const COPIES = words("cloneNode importNode createElement createElementNS createDocumentFragment parseFromString");
const LITERAL_CONSTRUCTORS = words("Map Set WeakMap WeakSet Array Object URLSearchParams FormData Headers");
const DECLARES = words("const let var");
const ASSIGN = words("= += -= *= /= %= **= &&= ||= ??= <<= >>= >>>= &= |= ^=");
const WRITE_METHOD = /^(post|put|patch|delete)$/i;

// ---------------------------------------------------------------------------------------------
// The reading.

const isDot = (t) => t?.v === "." || t?.v === "?.";
const isP = (t, v) => t?.t === "p" && t.v === v;
const isValueEnd = (t) => Boolean(t) && (t.t === "id" || t.t === "str" || isP(t, ")") || isP(t, "]"));
// A `[` that picks a member of what is before it, not one that opens an array or a pattern.
const isIndex = (tokens, open) => isValueEnd(tokens[open - 1]) && !DECLARES.has(tokens[open - 1].v) && tokens[open - 1].v !== "return";

// The member chain that ends at token `end`: `{ root, names }`, the root being the name it starts from (or null).
function chainAt(tokens, end) {
  const names = [];
  let k = end;
  for (;;) {
    const t = tokens[k];
    if (isP(t, "]") && isIndex(tokens, t.match)) {
      const key = tokens[t.match + 1];
      if (t.match + 2 === k && key.t === "str") names.unshift(key.v);
      k = t.match - 1;
    } else if (isP(t, ")") && isValueEnd(tokens[t.match - 1])) {
      k = t.match - 1;
    } else if (t?.t === "id" && isDot(tokens[k - 1])) {
      names.unshift(t.v);
      k -= 2;
    } else {
      return { root: t?.t === "id" ? t.v : null, names };
    }
    if (isP(tokens[k], "?.")) k -= 1;
  }
}

// What the value starting at `j` is: a literal the script makes, the browser's `location` or a store, or anything else.
function kindAt(tokens, j) {
  const t = tokens[j];
  if (isP(t, "{") || isP(t, "[")) return "own";
  if (t?.v === "new" && LITERAL_CONSTRUCTORS.has(tokens[j + 1]?.v)) return "own";
  if (t?.t !== "id") return "other";
  // A fresh object from one of these is the script's own.
  const method = tokens[j + 2]?.v;
  if ((t.v === "Object" && ["create", "fromEntries"].includes(method)) || (t.v === "Object" && method === "assign" && isP(tokens[j + 4], "{")) || (t.v === "JSON" && method === "parse") || t.v === "structuredClone") return "own";
  let k = j;
  while (isDot(tokens[k + 1])) k += 2;
  return !isP(tokens[k + 1], "(") && GUARDED.has(tokens[k]?.v) ? tokens[k].v : "other";
}

// Every name the script introduces and what it holds: `own` (only literals of its own), `location`/a store (an alias), or `other`.
function scan(tokens) {
  // A name declared with no value holds nothing yet (`null`): what is given to it later says what it is.
  const kinds = new Map();
  const bind = (name, kind) => kinds.set(name, kinds.get(name) && kinds.get(name) !== kind ? "other" : kind);
  // What a later assignment gives a name: it counts only for a name the script declared.
  const given = [];
  // The names a parameter list or a pattern between `from` and `to` introduces; a guarded or acting property taken out is refused.
  const pattern = (from, to) => {
    const names = [];
    for (let k = from + 1; k < to; k++) {
      const t = tokens[k];
      if (t.t !== "id" && t.t !== "str") continue;
      if (ACTS.has(t.v) || (isP(tokens[from], "{") && (ACTS_WHEN_CALLED.has(t.v) || GUARDED.has(t.v)))) refuse(`it takes \`${t.v}\` out of an object`);
      if (t.t === "id" && !isP(tokens[k + 1], ":") && !isDot(tokens[k - 1])) names.push(t.v);
    }
    return names;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const before = tokens[i - 1];
    if (isP(t, "=>")) {
      for (const n of isP(before, ")") ? pattern(before.match, i - 1) : [before?.v]) bind(n, "other");
    } else if (t.t === "id" && (t.v === "function" || t.v === "catch")) {
      const open = tokens.findIndex((x, k) => k > i && isP(x, "("));
      if (open > 0) for (const n of pattern(open, tokens[open].match)) bind(n, "other");
      if (tokens[i + 1]?.t === "id") bind(tokens[i + 1].v, "other");
    } else if (t.t === "id" && DECLARES.has(t.v)) {
      const next = tokens[i + 1];
      if (next?.t === "id") {
        if (isP(tokens[i + 2], "=")) bind(next.v, kindAt(tokens, i + 3));
        else if (tokens[i + 2]?.v === "of" || tokens[i + 2]?.v === "in") bind(next.v, "other");
        else if (!kinds.has(next.v)) kinds.set(next.v, null);
      }
      else if (isP(next, "{") || isP(next, "[")) for (const n of pattern(i + 1, next.match)) bind(n, "other");
    } else if (isP(t, ",") && tokens[i + 1]?.t === "id" && isP(tokens[i + 2], "=")) {
      bind(tokens[i + 1].v, kindAt(tokens, i + 3));
    } else if (t.t === "p" && ASSIGN.has(t.v)) {
      if (before?.t === "id" && !isDot(tokens[i - 2]) && !DECLARES.has(tokens[i - 2]?.v)) given.push([before.v, t.v === "=" ? kindAt(tokens, i + 1) : "other"]);
      else if ((isP(before, "]") || isP(before, "}")) && !DECLARES.has(tokens[before.match - 1]?.v)) for (const x of tokens.slice(before.match, i)) given.push([x.v, "other"]);
    } else if ((t.v === "of" || t.v === "in") && before?.t === "id" && !DECLARES.has(tokens[i - 2]?.v)) {
      given.push([before.v, "other"]);
    }
  }
  for (const [name, kind] of given) if (kinds.has(name)) bind(name, kind);
  // `list.reduce((all, x) => …, {})`: the accumulator is a value the script made.
  for (let i = 2; i < tokens.length; i++) {
    if (tokens[i].v !== "reduce" || !isDot(tokens[i - 1]) || !isP(tokens[i + 1], "(")) continue;
    const end = tokens[i + 1].match;
    const init = tokens[end - 1];
    const first = tokens.slice(i + 2, i + 5).find((x) => x.t === "id" && x.v !== "async" && x.v !== "function");
    if ((isP(init, "}") || isP(init, "]")) && isP(tokens[init.match - 1], ",") && first) kinds.set(first.v, "own");
  }
  return kinds;
}

const GOES = "it goes to another page";
const NOT_A_GET = "it sends a request that is not a plain GET";

// The options of a `fetch` or a `new Request` written at token `open`: a literal object here, or one bound to a name.
function checkInit(tokens, open, inits) {
  let depth = 0;
  for (let k = open + 1; k < tokens[open].match; k++) {
    if (tokens[k].match > k) k = tokens[k].match;
    else if (isP(tokens[k], ",") && depth++ === 0) {
      const t = tokens[k + 1];
      if (isP(t, "{")) inits.push(k + 1);
      else if (t?.t === "id") inits.push(t.v);
    }
  }
}

function analyze(tokens) {
  const kinds = scan(tokens);
  const own = (name) => kinds.get(name) === "own";
  // The name a chain starts from, an alias of `location` or of a store read as what it holds.
  const rootOf = (name) => (GUARDED.has(kinds.get(name)) ? kinds.get(name) : name);
  const inits = [];
  const sends = tokens.some((t) => t.t === "id" && (t.v === "fetch" || t.v === "Request"));
  // A script that makes a copy or nodes of its own moves and drops them, though never off `document` or `window`:
  // which other node is which is not followed.
  const copies = tokens.some((t) => t.t === "id" && COPIES.has(t.v));

  const member = (i, name) => {
    if (ACTS.has(name)) refuse(`it uses \`${name}\``);
    const { root, names } = chainAt(tokens, i);
    const base = rootOf(root);
    const path = [base, ...names.slice(0, -1)];
    const called = isP(tokens[i + 1], "(") || (isP(tokens[i + 1], "?.") && isP(tokens[i + 2], "("));
    if (!called) {
      // `window.open` handed on, not the `open` of an element `document` found.
      if (ACTS_WHEN_CALLED.has(name) && path.every((step) => PAGE_ROOTS.has(step) || step === "defaultView")) refuse(`it hands on the page's \`${name}\``);
      return;
    }
    if (ACTS_WHEN_CALLED.has(name)) refuse(`it calls \`${name}()\``);
    if ((path.at(-1) === "location" && ["assign", "replace"].includes(name)) || (path.includes("history") && ["back", "forward", "go"].includes(name))) refuse(GOES);
    if (name === "clear" && (path.includes("localStorage") || path.includes("sessionStorage"))) refuse("it clears the page's stored data");
    if (path.includes("classList") && ["add", "remove", "toggle", "replace"].includes(name)) refuse("it changes the page's classes");
    else if (DOM_MOVES.has(name) && !own(root) && !(copies && !PAGE_ROOTS.has(base))) refuse(`it calls \`${name}()\``);
  };

  // What is written ends at token `e`.
  const write = (e) => {
    const t = tokens[e];
    if (isP(t, "}") || (isP(t, "]") && !isIndex(tokens, t.match))) {
      // A pattern: `[a, b] = …` swaps its own, `[el.value] = …` writes the page.
      if (DECLARES.has(tokens[t.match - 1]?.v)) return;
      for (let k = t.match + 1; k < e; k++) {
        if (isDot(tokens[k]) || (isP(tokens[k], "[") && isIndex(tokens, k))) refuse("it writes to the page");
        if (tokens[k].t === "id" && !isP(tokens[k + 1], ":") && !kinds.has(tokens[k].v)) refuse(`it writes \`${tokens[k].v}\` on the page`);
      }
      return;
    }
    const { root, names } = chainAt(tokens, e);
    const written = t?.t === "id" ? t.v : names.at(-1);
    if (!isDot(tokens[e - 1]) && !isP(t, "]")) {
      if (t?.t === "id" && !kinds.has(t.v)) refuse(`it writes \`${t.v}\` on the page`);
      return;
    }
    if (written === "scrollTop" || written === "scrollLeft") return;
    if (sends && (written === "method" || written === "body")) refuse(NOT_A_GET);
    const key = names[0] ?? (isP(t, "]") ? tokens[t.match + 1].v : "");
    if (own(root) || (root === "window" && key.startsWith("__"))) return;
    refuse(written ? `it writes \`${written}\` on the page` : "it writes to the page");
  };

  // The last token of the member chain that starts at `from`.
  const endOfMember = (from) => {
    let k = from;
    while (isDot(tokens[k + 1]) || isP(tokens[k + 1], "[")) k = isDot(tokens[k + 1]) ? k + 2 : tokens[k + 1].match;
    return k;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const before = tokens[i - 1];
    if (t.t === "id") {
      if (isDot(before)) member(i, t.v);
      else if (isP(tokens[i + 1], "(") && ACTS_WHEN_CALLED.has(t.v) && !kinds.has(t.v) && !isP(tokens[tokens[i + 1].match + 1], "{")) refuse(`it calls \`${t.v}()\``);
      if ((t.v === "fetch" || t.v === "Request") && isP(tokens[i + 1], "(")) checkInit(tokens, i + 1, inits);
      if (sends && t.v === "method" && isP(tokens[i + 1], ":") && tokens[i + 2]?.t === "str" && WRITE_METHOD.test(tokens[i + 2].v)) refuse(NOT_A_GET);
      if (t.v === "delete" && !isDot(before)) write(endOfMember(i + 1));
    } else if (t.t === "str" && isP(before, "[") && isIndex(tokens, i - 1) && isP(tokens[i + 1], "]")) {
      member(i + 1, t.v);
    } else if (t.t === "p" && ASSIGN.has(t.v)) {
      if (!DECLARES.has(tokens[i - 2]?.v)) write(i - 1);
    } else if (t.v === "++" || t.v === "--") {
      write(isValueEnd(before) && !t.nl ? i - 1 : endOfMember(i + 1));
    }
  }

  // No body and no method but GET or HEAD, in any options a request was given.
  for (const init of inits) {
    const opens = typeof init === "number" ? [init] : tokens.flatMap((t, i) => (t.v === init && isP(tokens[i + 1], "=") && isP(tokens[i + 2], "{") ? [i + 2] : []));
    for (const open of opens) {
      for (let k = open + 1; k < tokens[open].match; k++) {
        if (tokens[k].match > k) k = tokens[k].match;
        else if (tokens[k].v === "body" && (isP(tokens[k + 1], ":") || isP(tokens[k + 1], ",") || isP(tokens[k + 1], "}"))) refuse(NOT_A_GET);
        else if (tokens[k].v === "method" && !(tokens[k + 2]?.t === "str" && /^(get|head)$/i.test(tokens[k + 2].v))) refuse(NOT_A_GET);
      }
    }
  }
}

/**
 * Whether the guard sees `source` acting on the page or sending.
 * @returns {{ ok: true } | { ok: false, why: string }} `why` completes "Not run: …".
 */
export function readScript(source) {
  if (typeof source !== "string" || source.length > MAX_SOURCE) return { ok: false, why: UNREADABLE };
  try {
    analyze(tokenize(source));
  } catch (err) {
    // A script the reading itself trips on runs: nothing in it was seen to act.
    if (err instanceof Refused && err.message !== UNREADABLE) return { ok: false, why: err.message };
  }
  return { ok: true };
}

/** What a refused script is told: the page's own controls, which are judged. */
export const SCRIPT_REFUSAL_HINT = "A script only reads the page (scrolling and GET requests included). To act, use the page's own controls, which are judged by their label: "
  + "click (buttons, links, menus, a banner's close button), hover, fill or fill_form (fields), press_key, upload_file, navigate_page (another address).";
