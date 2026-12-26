// Whether a script a voice wants to run only READS the page (`evaluate_script`, an `initScript`).
//
// No script is ever asked about: one that only reads runs, and one that could write, send, click or submit is
// refused on the spot with words that send the voice to the page's own controls (click, fill, press_key), whose
// labels the gate judges. A script that could send a mail or publish on a signed-in page would otherwise do it
// with nobody asked.
//
// This is a reader, not a sandbox. It tokenizes the source and refuses every way to write or send that it knows,
// and every construct it cannot follow to the function it calls (a call of a computed member, of a parameter, of
// an expression's result, of a page global). On a page that moves money (`strict`) it goes further: only calls it
// knows to be reads are let through. What it cannot do is decide what a page's own code does when a property is
// read or a same-site address is fetched with GET (docs/develop/servers/browser.md, "A script only reads").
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
    if (last.v === ")") return ["if", "while", "for"].includes(tokens[last.match - 1]?.v);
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

// Never, as a name or a property: each runs text as code, reaches the network or stored data on its own, or
// is a way around the checks below.
const NEVER = words(`eval Function XMLHttpRequest WebSocket WebTransport EventSource Worker SharedWorker RTCPeerConnection BroadcastChannel importScripts
  Reflect Proxy constructor __proto__ __defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ getOwnPropertyDescriptor getOwnPropertyDescriptors
  defineProperty defineProperties setPrototypeOf cookieStore caches indexedDB PaymentRequest sendBeacon serviceWorker`);
// Never as a property, whatever it hangs from: each acts on the page or sends.
const ACTS = words(`click submit requestSubmit dispatchEvent setAttribute setAttributeNS removeAttribute toggleAttribute appendChild removeChild replaceChild
  replaceChildren replaceWith insertBefore insertAdjacentHTML insertAdjacentElement insertAdjacentText execCommand createContextualFragment setHTML setHTMLUnsafe
  parseHTMLUnsafe attachShadow setItem removeItem postMessage writeText requestSubmit showPopover hidePopover togglePopover showPicker pushState replaceState`);
// Words that are also ordinary data (`item.post`, `data.open`), so only a call of them is refused.
const ACTS_WHEN_CALLED = words("open send post write writeln reload reset share register unregister close requestClose navigate requestPayment handleEvent setRangeText setCustomValidity stepUp stepDown setProperty removeProperty");
// Element methods that move or drop a node: refused unless they hang from a value the script made itself.
const DOM_MOVES = words("remove append prepend before after toggle");

// What a strict page lets a script call on a value: reads of the DOM, of strings, arrays, objects and of a
// response, and scrolling.
const READ_METHODS = words(`querySelector querySelectorAll getElementById getElementsByClassName getElementsByTagName getElementsByName closest matches contains
  getAttribute getAttributeNames hasAttribute hasAttributes getBoundingClientRect getClientRects getComputedStyle getPropertyValue elementFromPoint elementsFromPoint
  checkVisibility checkValidity createTreeWalker createNodeIterator nextNode previousNode evaluate snapshotItem iterateNext item namedItem parseFromString cloneNode
  compareDocumentPosition getRootNode assignedNodes assignedElements hasChildNodes isEqualNode getSelection getRangeAt hasFocus
  map filter reduce reduceRight forEach find findIndex findLast findLastIndex some every includes indexOf lastIndexOf join slice concat flat flatMap sort toSorted
  reverse toReversed push pop shift unshift splice keys values entries from of isArray at fill
  trim trimStart trimEnd split replace replaceAll match matchAll search startsWith endsWith substring substr toLowerCase toUpperCase toLocaleLowerCase
  toLocaleUpperCase localeCompare toLocaleString toLocaleDateString toLocaleTimeString toISOString toDateString toTimeString toString toJSON toFixed toPrecision
  padStart padEnd charAt charCodeAt codePointAt fromCharCode fromCodePoint normalize repeat valueOf test exec raw
  freeze fromEntries getOwnPropertyNames hasOwn hasOwnProperty is create assign get getAll set has add delete clear stringify parse
  max min floor ceil round abs trunc sign random pow sqrt isInteger isSafeInteger isNaN isFinite parseInt parseFloat
  now getTime getFullYear getMonth getDate getDay getHours getMinutes UTC format formatToParts
  all allSettled race any resolve reject then catch finally json text arrayBuffer blob formData
  log warn error info debug table dir group groupEnd scrollTo scrollBy scroll scrollIntoView getEntries getEntriesByType getEntriesByName
  getItem key decode encode observe disconnect unobserve supports`);
// Methods that call what they are given.
const TAKES_CALLBACK = words("then catch finally map filter forEach find findIndex findLast some every flatMap reduce reduceRight sort toSorted from setTimeout setInterval requestAnimationFrame requestIdleCallback queueMicrotask addEventListener");
const GLOBAL_FUNCTIONS = words(`String Number Boolean Array Object Symbol Date RegExp Error BigInt parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent
  encodeURI decodeURI atob btoa getComputedStyle requestAnimationFrame requestIdleCallback cancelAnimationFrame queueMicrotask clearTimeout clearInterval
  structuredClone matchMedia scrollTo scrollBy scroll`);
const CONSTRUCTORS = words("URL URLSearchParams Promise Set Map WeakMap WeakSet Date Array Object RegExp Error TypeError DOMParser TextDecoder TextEncoder AbortController FormData Headers MutationObserver IntersectionObserver ResizeObserver");
// Browser names a script reads and calls methods of; any other name the script did not declare is the page's own.
const KNOWN_GLOBALS = words("document console JSON Math Object Array String Number Boolean Date Promise RegExp Intl URL URLSearchParams performance navigator CSS Set Map Error Symbol NodeFilter XPathResult Node Element HTMLElement DOMParser screen crypto");
const GLOBAL_OBJECTS = words("window self top parent globalThis frames this");
const KEYWORDS = words("const let var function return if else for while do break continue new typeof instanceof in of delete void await async yield try catch finally throw switch case default this null true false undefined static");
const NOT_ALLOWED = words("with debugger class import export super");
const LOCATION_READS = words("href origin pathname host hostname port protocol search hash toString");
const LITERAL_CONSTRUCTORS = words("Map Set WeakMap WeakSet Array Object URLSearchParams FormData Headers");
const INIT_KEYS = words("headers method credentials cache signal redirect mode priority referrerPolicy keepalive");
const ASSIGN = words("= += -= *= /= %= **= &&= ||= ??= <<= >>= >>>= &= |= ^=");

// ---------------------------------------------------------------------------------------------
// The reading.

const isDot = (t) => t?.v === "." || t?.v === "?.";
const isP = (t, v) => t?.t === "p" && t.v === v;
const END_OF_VALUE = words(", ; ) ] } }$");
// Whether the value that ends before token `at` is all of the expression it starts.
const endsValue = (tokens, at) => {
  const next = tokens[at];
  return !next || (next.t === "p" && END_OF_VALUE.has(next.v)) || (next.nl && next.t === "id" && !["in", "instanceof", "of"].includes(next.v));
};

// The kind of the value that starts at `j`: object, array, function, string, number or other.
function kindAt(tokens, j) {
  let t = tokens[j];
  if (!t) return "other";
  if (t.v === "async" && t.t === "id" && !tokens[j + 1]?.nl) t = tokens[++j];
  if (t.t === "id" && t.v === "function") return "function";
  if (t.t === "id" && isP(tokens[j + 1], "=>")) return "function";
  if (isP(t, "(")) return isP(tokens[t.match + 1], "=>") ? "function" : "other";
  if (isP(t, "{") || isP(t, "[")) return endsValue(tokens, t.match + 1) ? (t.v === "{" ? "object" : "array") : "other";
  if (t.t === "id" && t.v === "new" && LITERAL_CONSTRUCTORS.has(tokens[j + 1]?.v) && isP(tokens[j + 2], "(")) return endsValue(tokens, tokens[j + 2].match + 1) ? "object" : "other";
  if (t.t === "num") return endsValue(tokens, j + 1) ? "number" : "other";
  if (t.t === "str" || t.t === "tpl") return "string";
  return "other";
}

// The names a parameter list or a destructuring pattern between `from` and `to` introduces. A property a pattern takes
// out under one of the refused names (`{ click }`) is a way to it, so it is refused here.
function patternNames(tokens, from, to, out) {
  for (let k = from + 1; k < to; k++) {
    const t = tokens[k];
    if (isP(t, "=")) {
      // a default value: skip to the next entry
      for (k += 1; k < to && !isP(tokens[k], ","); k++) if (tokens[k].match > k) k = tokens[k].match;
      continue;
    }
    if (t.t !== "id" && t.t !== "str") continue;
    if (ACTS.has(t.v) || ACTS_WHEN_CALLED.has(t.v) || NEVER.has(t.v) || t.v === "fetch") refuse(`it takes \`${t.v}\` out of an object`);
    if (t.t === "id" && !isP(tokens[k + 1], ":") && !isDot(tokens[k - 1])) out.push(t.v);
  }
}

// Every name the script introduces and what it can hold.
function scan(tokens) {
  const declared = new Set();
  const params = new Set();
  const executors = new Set();
  const accumulators = new Set();
  const bindings = new Map(); // name -> [{ kind, at }]
  const bind = (name, kind, at) => {
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push({ kind, at });
  };
  const param = (name) => {
    params.add(name);
    declared.add(name);
  };
  const paramsOf = (open) => {
    const names = [];
    patternNames(tokens, open, tokens[open].match, names);
    return names;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isP(t, "=>")) {
      const before = tokens[i - 1];
      if (isP(before, ")")) for (const n of paramsOf(before.match)) param(n);
      else if (before?.t === "id") param(before.v);
      continue;
    }
    if (isP(t, "=")) {
      const left = tokens[i - 1];
      if (left?.t === "id" && !isDot(tokens[i - 2])) bind(left.v, kindAt(tokens, i + 1), i + 1);
      continue;
    }
    if (t.t === "p" && ASSIGN.has(t.v)) {
      const left = tokens[i - 1];
      if (left?.t === "id" && !isDot(tokens[i - 2])) bind(left.v, "other", i + 1);
      continue;
    }
    if (t.t !== "id" || isDot(tokens[i - 1])) continue;
    if (t.v === "function") {
      let k = i + 1;
      if (isP(tokens[k], "*")) k += 1;
      if (tokens[k]?.t === "id") {
        declared.add(tokens[k].v);
        bind(tokens[k].v, "function", k);
        k += 1;
      }
      if (isP(tokens[k], "(")) for (const n of paramsOf(k)) param(n);
    } else if (t.v === "catch" && isP(tokens[i + 1], "(")) {
      for (const n of paramsOf(i + 1)) param(n);
    } else if (t.v === "new" && tokens[i + 1]?.v === "Promise" && isP(tokens[i + 2], "(")) {
      let k = i + 3;
      if (tokens[k]?.v === "async") k += 1;
      if (isP(tokens[k], "(")) for (const x of tokens.slice(k + 1, tokens[k].match)) x.t === "id" && executors.add(x.v);
      else if (tokens[k]?.t === "id" && isP(tokens[k + 1], "=>")) executors.add(tokens[k].v);
    } else if ((t.v === "const" || t.v === "let" || t.v === "var") && tokens[i + 1]) {
      // Every declarator of the statement.
      let k = i + 1;
      for (;;) {
        const head = tokens[k];
        const names = [];
        if (head?.t === "id") names.push(head.v);
        else if (isP(head, "{") || isP(head, "[")) {
          patternNames(tokens, k, head.match, names);
          for (const n of names) bind(n, "other", k);
          k = head.match;
        } else break;
        for (const n of names) declared.add(n);
        k += 1;
        if (tokens[k]?.v === "of" || tokens[k]?.v === "in") {
          for (const n of names) bind(n, "other", k);
          break;
        }
        if (isP(tokens[k], "=")) {
          for (k += 1; k < tokens.length; k++) {
            const x = tokens[k];
            if (x.t === "p" && (x.v === "," || x.v === ";" || x.v === ")" || x.v === "]" || x.v === "}" || x.v === "}$")) break;
            if (x.nl && x.t === "id" && (tokens[k - 1].t !== "p" || [")", "]", "}"].includes(tokens[k - 1].v))) break;
            if (x.match > k) k = x.match;
          }
        }
        if (!isP(tokens[k], ",")) break;
        k += 1;
      }
    }
    // A method written in an object (`{ label(x) { … } }`) introduces its parameters.
    if (isMethodDefinition(tokens, i)) for (const n of paramsOf(i + 1)) param(n);
  }

  // `list.reduce((acc, x) => …, {})`: the accumulator is a value the script made.
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i].v !== "reduce" || !isDot(tokens[i - 1]) || !isP(tokens[i + 1], "(")) continue;
    const args = argumentsOf(tokens, i + 1);
    if (args.length !== 2 || !["object", "array"].includes(kindAt(tokens, args[1][0]))) continue;
    let k = args[0][0];
    if (tokens[k]?.v === "async") k += 1;
    const first = isP(tokens[k], "(") ? tokens[k + 1] : tokens[k];
    if (first?.t === "id") accumulators.add(first.v);
  }

  const every = (name, kinds) => {
    const all = bindings.get(name);
    return Boolean(all) && all.every((b) => kinds.includes(b.kind));
  };
  return {
    declared,
    params,
    bindings,
    /** A value the script made itself, so writing to it writes nothing of the page. */
    isLocal: (name) => accumulators.has(name) || (declared.has(name) && !params.has(name) && every(name, ["object", "array"])),
    isFunction: (name) => !params.has(name) && every(name, ["function"]),
    isExecutor: (name) => executors.has(name) && !bindings.has(name),
    isNumber: (name) => !params.has(name) && every(name, ["number"]),
  };
}

// `name(` inside an object literal, followed by a body.
function isMethodDefinition(tokens, i) {
  const open = tokens[i + 1];
  if (!isP(open, "(") || !isP(tokens[open.match + 1], "{") || KEYWORDS.has(tokens[i].v)) return false;
  let k = i - 1;
  while (tokens[k] && (["async", "get", "set"].includes(tokens[k].v) || isP(tokens[k], "*"))) k -= 1;
  if (isP(tokens[k], "{")) {
    const before = tokens[k - 1];
    return Boolean(before) && (before.t === "p" ? ["=", "(", ",", ":", "[", "?"].includes(before.v) : before.v === "return");
  }
  return isP(tokens[k], ",") && enclosing(tokens, k)?.v === "{";
}

// The bracket token `i` sits in.
function enclosing(tokens, i) {
  for (let k = i - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.match === undefined) continue;
    if (t.match < k) k = t.match;
    else return t;
  }
  return null;
}

// The argument ranges of the call opened at `open`, each as `[first, afterLast]`.
function argumentsOf(tokens, open) {
  const out = [];
  let from = open + 1;
  for (let k = open + 1; k <= tokens[open].match; k++) {
    const t = tokens[k];
    if (k === tokens[open].match || isP(t, ",")) {
      if (k > from) out.push([from, k]);
      from = k + 1;
    } else if (t.match > k) k = t.match;
  }
  return out;
}

// The member chain that ends in the property at `i`: the token it starts from and the names on the way.
function chainOf(tokens, i) {
  const names = [tokens[i].v];
  let k = i;
  while (isDot(tokens[k - 1])) {
    k -= 2;
    let t = tokens[k];
    while (t && (isP(t, ")") || isP(t, "]"))) {
      const open = t.match;
      const before = tokens[open - 1];
      const followsValue = before && (before.t === "id" ? !KEYWORDS.has(before.v) || before.v === "this" : before.t === "str" || isP(before, ")") || isP(before, "]"));
      if (!followsValue) return { root: null, names };
      k = open - 1;
      t = tokens[k];
      if (isP(t, "?.")) t = tokens[--k];
    }
    if (!t || t.t !== "id") return { root: null, names };
    if (isDot(tokens[k - 1])) names.unshift(t.v);
  }
  return { root: tokens[k], names };
}

// A literal relative address, or an absolute one on the page's own site: what a GET may be sent to. `more` says text the
// guard cannot read follows, so the literal part must already fix the site.
function sameSite(text, origin, more) {
  if (/[\\\u0000-\u001f]/.test(text) || text.startsWith(" ") || text.startsWith("//")) return false;
  if (/^https?:\/\//i.test(text)) {
    if (!origin || (more && text.indexOf("/", text.indexOf("//") + 2) < 0)) return false;
    try {
      return new URL(text).origin === origin;
    } catch {
      return false;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return false;
  if (!more) return text !== "";
  return /^\/[^/]/.test(text) || text.startsWith("./") || text.startsWith("../") || text.startsWith("?") || /^[\w-]+\//.test(text);
}

const isLocationRead = (tokens, k, name) => tokens[k]?.v === "location" && isDot(tokens[k + 1]) && tokens[k + 2]?.v === name;

// Whether the expression in `[from, to)` is an address on the page's own site.
function followableAddress(tokens, [from, to], env, origin, seen = new Set()) {
  const t = tokens[from];
  if (!t) return false;
  const single = to - from === 1;
  if (t.t === "str") {
    if (single) return sameSite(t.v, origin, false);
    return isP(tokens[from + 1], "+") && plainConcat(tokens, from + 1, to) && sameSite(t.v, origin, true);
  }
  if (t.t === "tpl") {
    let end = from + 1;
    for (; end < to && tokens[end].t !== "tplend"; end++) if (tokens[end].match > end) end = tokens[end].match;
    const rest = end === to - 1 ? null : end + 1;
    if (rest !== null && !(isP(tokens[rest], "+") && plainConcat(tokens, rest, to))) return false;
    const [head, next] = t.chunks;
    if (head !== "") return sameSite(head, origin, t.chunks.length > 1 || rest !== null);
    const k = from + 2;
    return isP(tokens[from + 1], "${") && (isLocationRead(tokens, k, "origin") || isLocationRead(tokens, k, "href")) && isP(tokens[k + 3], "}$") && (next === "" || next.startsWith("/") || next.startsWith("?"));
  }
  if (isLocationRead(tokens, from, "href") && to - from === 3) return true;
  if (isLocationRead(tokens, from, "origin")) return to - from === 3 || (isP(tokens[from + 3], "+") && tokens[from + 4]?.t === "str" && tokens[from + 4].v.startsWith("/") && !tokens[from + 4].v.startsWith("//"));
  if (t.v === "new" && tokens[from + 1]?.v === "URL" && isP(tokens[from + 2], "(") && tokens[from + 2].match === to - 1) {
    const [address, base] = argumentsOf(tokens, from + 2);
    if (base && !(isLocationRead(tokens, base[0], "origin") || isLocationRead(tokens, base[0], "href"))) return false;
    return Boolean(address) && followableAddress(tokens, address, env, origin, seen);
  }
  if (single && t.t === "id" && env.declared.has(t.v) && !env.params.has(t.v) && !seen.has(t.v)) {
    seen.add(t.v);
    const all = env.bindings.get(t.v) ?? [];
    return all.length > 0 && all.every((b) => {
      let end = b.at;
      for (; end < tokens.length && !endsValue(tokens, end); end++) if (tokens[end].match > end) end = tokens[end].match;
      return followableAddress(tokens, [b.at, end], env, origin, seen);
    });
  }
  return false;
}

// From the `+` at `from`, a concatenation that chooses nothing: no ternary, no `||`.
function plainConcat(tokens, from, to) {
  for (let k = from; k < to; k++) {
    const t = tokens[k];
    if (t.t === "p" && ["?", "||", "&&", "??", ",", "="].includes(t.v)) return false;
    if (t.match > k) k = t.match;
  }
  return true;
}

// The options of a fetch: written out, with no body and no method but GET or HEAD.
function readOnlyOptions(tokens, open) {
  for (const [from, to] of argumentsOf(tokens, open)) {
    const key = tokens[from];
    if ((key.t !== "id" && key.t !== "str") || !INIT_KEYS.has(key.v) || !isP(tokens[from + 1], ":")) return false;
    if (key.v === "method" && !(to - from === 3 && tokens[from + 2].t === "str" && /^(get|head)$/i.test(tokens[from + 2].v))) return false;
  }
  return true;
}

const NOT_A_GET = "it sends a request that is not a plain GET";
function checkFetch(tokens, open, env, origin) {
  const [address, init] = argumentsOf(tokens, open);
  if (!address || !followableAddress(tokens, address, env, origin)) refuse("it asks for an address the guard cannot tell is on this site (write it out, starting with /)");
  if (!init) return;
  const t = tokens[init[0]];
  if (isP(t, "{") && t.match === init[1] - 1) {
    if (!readOnlyOptions(tokens, init[0])) refuse(NOT_A_GET);
    return;
  }
  const all = init[1] - init[0] === 1 && t.t === "id" && env.isLocal(t.v) ? env.bindings.get(t.v) : null;
  if (!all || !all.every((b) => b.kind === "object" && isP(tokens[b.at], "{") && readOnlyOptions(tokens, b.at))) refuse(NOT_A_GET);
  // Changed after it was written, it is no longer what was read.
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k].v !== t.v || tokens[k].t !== "id" || isDot(tokens[k - 1])) continue;
    let end = k;
    while (isDot(tokens[end + 1]) || isP(tokens[end + 1], "[")) end = isDot(tokens[end + 1]) ? end + 2 : tokens[end + 1].match;
    const after = tokens[end + 1];
    const assigned = end > k && after?.t === "p" && (ASSIGN.has(after.v) || after.v === "++" || after.v === "--");
    if (assigned || (isP(tokens[k - 1], "(") && tokens[k - 2]?.v === "assign")) refuse(NOT_A_GET);
  }
}

const isFunctionLiteral = (tokens, from) => kindAt(tokens, from) === "function";

// What a call's arguments hand to a method that will call it: a function written here, or a value the script made.
function checkCallbacks(tokens, open, env) {
  for (const [from, to] of argumentsOf(tokens, open)) {
    const t = tokens[from];
    if (t.t !== "id" || isFunctionLiteral(tokens, from)) continue;
    let end = from;
    while (end + 2 < to && isDot(tokens[end + 1])) end += 2;
    if (end !== to - 1) continue;
    if (GLOBAL_OBJECTS.has(t.v) && end > from) refuse("it hands a function of the page on to be called");
    if (end === from && !env.declared.has(t.v) && !env.isExecutor(t.v) && !GLOBAL_FUNCTIONS.has(t.v) && !KNOWN_GLOBALS.has(t.v) && !KEYWORDS.has(t.v)) refuse("it hands a function of the page on to be called");
  }
}

function analyze(tokens, { origin, strict, helpers }) {
  const env = scan(tokens);
  const defines = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].v === "window" && isDot(tokens[i + 1]) && tokens[i + 2]?.v.startsWith("__") && isP(tokens[i + 3], "=")) defines.add(tokens[i + 2].v);
  }

  const calls = (i) => isP(tokens[i + 1], "(") || (isP(tokens[i + 1], "?.") && isP(tokens[i + 2], "("));
  const parenAfter = (i) => (isP(tokens[i + 1], "(") ? i + 1 : i + 2);

  // A call of `name` hanging from something (`x.name(…)`, `x["name"](…)`), whose chain is `root` and `names`.
  const methodCall = (name, { root, names }, open) => {
    if (ACTS_WHEN_CALLED.has(name)) refuse(`it calls \`${name}()\``);
    if (/^on[a-zA-Z]/.test(name)) refuse(`it calls the page's \`${name}\` handler`);
    const base = root?.t === "id" ? root.v : null;
    if (DOM_MOVES.has(name) && !(base && names.length === 1 && env.isLocal(base))) refuse(`it calls \`${name}()\``);
    if (name.startsWith("__")) {
      if (!(base === "window" && names.length === 1 && (defines.has(name) || helpers.has(name)))) refuse(`it calls \`${name}\`, which no script here defined`);
      return;
    }
    if (name === "call" || name === "apply" || name === "bind") {
      const borrowed = names.length === 3 && names[0] === "prototype" && ["Array", "Object", "String"].includes(base) && READ_METHODS.has(names[1]);
      if (!borrowed && !(base && names.length === 1 && env.isFunction(base))) refuse(`it calls a function through \`${name}\``);
      return;
    }
    if (!READ_METHODS.has(name)) {
      if (strict) refuse(`on a page that moves money it may only call reads, and \`${name}()\` is not one the guard knows`);
      const pages = base && (GLOBAL_OBJECTS.has(base) || (!env.declared.has(base) && !KNOWN_GLOBALS.has(base)));
      if (pages) refuse(`it calls the page's own \`${name}()\``);
      // What an object of the script holds under that name could be anything it was given.
      if (base && names.length === 1 && env.isLocal(base)) refuse(`it calls \`${name}()\`, which the guard cannot follow`);
    }
    if (TAKES_CALLBACK.has(name)) checkCallbacks(tokens, open, env);
  };

  const newCall = (i) => {
    let k = i + 1;
    if (GLOBAL_OBJECTS.has(tokens[k]?.v) && isDot(tokens[k + 1])) k += 2;
    const name = tokens[k]?.t === "id" ? tokens[k].v : null;
    if (name === "Intl" && isDot(tokens[k + 1])) return;
    if (!name || !CONSTRUCTORS.has(name) || isDot(tokens[k + 1]) || env.declared.has(name)) refuse(`it builds ${name ? `a \`${name}\`` : "something"} the guard does not know`);
    // A Promise and the observers call what they are built with.
    if (isP(tokens[k + 1], "(")) checkCallbacks(tokens, k + 1, env);
  };

  const written = (name) => `it writes \`${name}\` on the page`;
  // The assignment target that ends at `e`.
  const writeTarget = (e) => {
    const t = tokens[e];
    if (t?.t === "id" && !isDot(tokens[e - 1])) {
      if (!env.declared.has(t.v)) refuse(written(t.v));
      return;
    }
    if (t?.t === "id") {
      const base = tokens[e - 2];
      const plain = base?.t === "id" && !isDot(tokens[e - 3]);
      if (t.v === "scrollTop" || t.v === "scrollLeft") return;
      if (plain && env.isLocal(base.v)) return;
      if (plain && base.v === "window" && t.v.startsWith("__")) return;
      refuse(written(t.v));
    }
    if (isP(t, "]") || isP(t, "}")) {
      const before = tokens[t.match - 1];
      const member = isP(t, "]") && before && (before.t === "id" ? !KEYWORDS.has(before.v) : isP(before, ")") || isP(before, "]"));
      if (member) {
        const plain = before.t === "id" && !isDot(tokens[t.match - 2]);
        if (plain && env.isLocal(before.v)) return;
        if (plain && before.v === "window" && isScratchKey(tokens[t.match + 1])) return;
        refuse(written("a property"));
      }
      // A destructuring pattern writes to whatever it names.
      for (let k = t.match + 1; k < e; k++) if (isDot(tokens[k]) || (isP(tokens[k], "[") && tokens[k - 1]?.t === "id")) refuse(written("a property"));
      return;
    }
    refuse(written("something"));
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (t.t === "p") {
      if (ASSIGN.has(t.v)) writeTarget(i - 1);
      else if (t.v === "++" || t.v === "--") {
        const postfix = !t.nl && prev && (prev.t === "id" ? !KEYWORDS.has(prev.v) : isP(prev, "]") || isP(prev, ")"));
        if (postfix) writeTarget(i - 1);
        else {
          let e = i + 1;
          while (isDot(tokens[e + 1]) || isP(tokens[e + 1], "[")) e = isDot(tokens[e + 1]) ? e + 2 : tokens[e + 1].match;
          writeTarget(e);
        }
      } else if (t.v === "(") {
        let k = i - 1;
        if (isP(tokens[k], "?.")) k -= 1;
        const callee = tokens[k];
        if (isP(callee, ")")) {
          const head = tokens[callee.match - 1]?.v;
          if (["if", "while", "for", "switch", "catch"].includes(head)) continue;
          const inner = callee.match + 1;
          if (!(isP(callee.match >= 0 ? tokens[callee.match] : null, "(") && isFunctionLiteral(tokens, inner))) refuse("it calls the result of an expression");
        } else if (isP(callee, "]")) {
          const before = tokens[callee.match - 1];
          const key = tokens[callee.match + 1];
          const member = before && (before.t === "id" || before.t === "str" || isP(before, ")") || isP(before, "]"));
          if (!member || callee.match + 2 !== k || key.t !== "str") refuse("it calls something it names while running");
          methodCall(key.v, { root: before.t === "id" && !isDot(tokens[callee.match - 2]) ? before : null, names: [key.v] }, i);
        }
      } else if (t.v === "[") {
        const member = prev && (prev.t === "id" ? !KEYWORDS.has(prev.v) || prev.v === "this" : prev.t === "str" || prev.t === "tplend" || isP(prev, ")") || isP(prev, "]") || isP(prev, "?."));
        if (!member) continue;
        const only = t.match === i + 2 ? tokens[i + 1] : null;
        if (only?.t === "str") {
          if (only.v.includes("\\")) refuse(UNREADABLE);
          if (NEVER.has(only.v) || ACTS.has(only.v) || ["fetch", "location", "history", "setTimeout", "setInterval"].includes(only.v)) refuse(`it reaches \`${only.v}\``);
          continue;
        }
        if (only?.t === "num") continue;
        const after = tokens[t.match + 1];
        if (isDot(after) && ["call", "apply", "bind"].includes(tokens[t.match + 2]?.v)) refuse("it calls something it names while running");
        if (!strict) continue;
        const base = prev.t === "id" && !isDot(tokens[i - 2]) ? prev.v : null;
        if (base && (env.isLocal(base) || (base === "window" && isScratchKey(tokens[i + 1])))) continue;
        const counted = tokens.slice(i + 1, t.match).every((x, n, all) => x.t === "num" || (x.t === "p" && ["+", "-", "*", "/", "%", ".", "(", ")"].includes(x.v))
          || (x.t === "id" && (env.isNumber(x.v) || x.v === "length" || all[n + 1]?.v === ".")));
        if (!counted) refuse("on a page that moves money it may not pick a property while running");
      }
      continue;
    }

    if (t.t === "tpl") {
      const tagged = prev && (prev.t === "id" ? !BEFORE_REGEX.has(prev.v) && !EITHER_WAY.has(prev.v) : isP(prev, ")") || isP(prev, "]"));
      if (tagged && !(prev.v === "raw" && tokens[i - 3]?.v === "String")) refuse("it calls a function through a template");
      continue;
    }
    if (t.t !== "id") continue;

    const name = t.v;
    const property = isDot(prev);
    if (!property && NOT_ALLOWED.has(name)) refuse(`it uses \`${name}\``);
    // A key of an object written here, or the name of a method of one.
    if (!property && isP(next, ":") && (isP(prev, "{") || isP(prev, ",")) && enclosing(tokens, i)?.v === "{") continue;
    if (!property && isMethodDefinition(tokens, i)) continue;
    if (NEVER.has(name)) refuse(`it uses \`${name}\``);
    if (name === "navigation" && !property && !env.declared.has(name)) refuse("it navigates the page");
    if (property && ACTS.has(name)) refuse(`it uses \`${name}\``);
    if (property && name === "credentials" && tokens[i - 2]?.v === "navigator") refuse("it uses the stored sign-ins");
    if (property && name === "assign" && !(tokens[i - 2]?.v === "Object" && calls(i) && assignsLocal(tokens, parenAfter(i), env))) refuse("it uses `assign`");
    if (property && name === "replace") {
      if (chainOf(tokens, i).names.includes("location") || chainOf(tokens, i).root?.v === "location") refuse("it navigates the page");
    }
    if (property && (name === "classList" || name === "attributeStyleMap") && isDot(next) && !["contains", "item", "length", "value", "toString", "forEach", "entries", "keys", "values", "includes"].includes(tokens[i + 2]?.v)) {
      refuse(written(name));
    }

    const global = !property ? !env.declared.has(name) : GLOBAL_OBJECTS.has(tokens[i - 2]?.v) || tokens[i - 2]?.v === "document";
    if (name === "location" && global) {
      if (!(isDot(next) && LOCATION_READS.has(tokens[i + 2]?.v)) && !isP(next, "}$")) refuse("it could navigate the page");
    }
    if (name === "history" && global && !(isDot(next) && ["length", "state"].includes(tokens[i + 2]?.v))) refuse("it changes the page's history");
    if ((name === "localStorage" || name === "sessionStorage") && !(isDot(next) && ["getItem", "length", "key"].includes(tokens[i + 2]?.v)) && !isP(next, "[") && !(isP(prev, "(") && isP(next, ")"))) {
      refuse("it could write to the site's storage");
    }

    if (name === "fetch") {
      if (!calls(i)) refuse("it passes `fetch` on");
      checkFetch(tokens, parenAfter(i), env, origin);
      continue;
    }
    if (name === "setTimeout" || name === "setInterval") {
      if (!calls(i)) refuse(`it passes \`${name}\` on`);
      const [first] = argumentsOf(tokens, parenAfter(i));
      const word = first && first[1] - first[0] === 1 && tokens[first[0]].t === "id" ? tokens[first[0]].v : null;
      if (!first || !(isFunctionLiteral(tokens, first[0]) || (word && (env.isFunction(word) || env.isExecutor(word))))) refuse("it schedules code the guard cannot read");
      continue;
    }
    if (name === "new" && !property) {
      newCall(i);
      continue;
    }
    // A constructor's name before its `(` was judged at the `new`.
    if (prev?.v === "new") continue;
    if (!calls(i) || (!property && KEYWORDS.has(name))) continue;
    if (property) {
      // `new Intl.NumberFormat(…)` is judged at its `new`.
      if (tokens[i - 3]?.v === "new") continue;
      methodCall(name, chainOf(tokens, i), parenAfter(i));
      continue;
    }
    if (prev?.v === "function" || (isP(prev, "*") && tokens[i - 2]?.v === "function")) continue;
    if (!env.isFunction(name) && !env.isExecutor(name) && !(GLOBAL_FUNCTIONS.has(name) && !env.declared.has(name))) refuse(`it calls \`${name}()\`, which it does not define`);
    if (TAKES_CALLBACK.has(name)) checkCallbacks(tokens, parenAfter(i), env);
  }

  // A `for` whose left side is not a declaration writes to it on every turn.
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].v !== "for" || !isP(tokens[i + 1], "(")) continue;
    const open = tokens[i + 1];
    for (let k = i + 2; k < open.match; k++) {
      if (isP(tokens[k], ";")) break;
      if (tokens[k].v === "of" || tokens[k].v === "in") {
        if (!["const", "let", "var"].includes(tokens[i + 2].v)) writeTarget(k - 1);
        break;
      }
      if (tokens[k].match > k) k = tokens[k].match;
    }
  }
  // `delete x.y` is a write to `x`.
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].v !== "delete" || isDot(tokens[i - 1])) continue;
    let e = i + 1;
    while (isDot(tokens[e + 1]) || isP(tokens[e + 1], "[")) e = isDot(tokens[e + 1]) ? e + 2 : tokens[e + 1].match;
    if (e > i + 1) writeTarget(e);
  }
  return [...defines];
}

// A `window` key that starts with `__`, written out or the start of a built one: a script's own scratch space.
const isScratchKey = (key) => (key?.t === "str" ? key.v : key?.t === "tpl" ? key.chunks[0] : "").startsWith("__");

function assignsLocal(tokens, open, env) {
  const [first] = argumentsOf(tokens, open);
  if (!first) return false;
  const t = tokens[first[0]];
  if (isP(t, "{") || isP(t, "[")) return t.match === first[1] - 1;
  return first[1] - first[0] === 1 && t.t === "id" && env.isLocal(t.v);
}

/**
 * Reads a script before it runs.
 * @param {string} source
 * @param {{ origin?: string|null, strict?: boolean, helpers?: Set<string> }} [options] `origin` is the page's own, for an absolute address;
 *   `strict` is a page that moves money; `helpers` are the `window.__name` values earlier scripts of the session defined.
 * @returns {{ ok: true, defines: string[] } | { ok: false, why: string }} `why` completes "Not run: …".
 */
export function readScript(source, { origin = null, strict = false, helpers = new Set() } = {}) {
  if (typeof source !== "string" || source.length > MAX_SOURCE) return { ok: false, why: UNREADABLE };
  try {
    return { ok: true, defines: analyze(tokenize(source), { origin, strict, helpers }) };
  } catch (err) {
    // Anything that tripped the reading itself is a script it could not read.
    return { ok: false, why: err instanceof Refused ? err.message : UNREADABLE };
  }
}

/** Words for the voice after a refusal: how to do the same through the page's own controls. */
export const SCRIPT_REFUSAL_HINT = "A script here only reads the page (GET requests to the same site and scrolling included). To act, use the page's own controls, which are judged by their label: "
  + "click (buttons, links, menus, a banner's close button), hover, fill or fill_form (fields), press_key, upload_file, navigate_page (another address).";
