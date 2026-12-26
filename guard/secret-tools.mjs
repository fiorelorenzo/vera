// The two synthetic tools the browser shim adds next to chrome-devtools-mcp's own, the
// code that runs inside the page for them, and the guard that decides what the model may still do
// while a typed password exists. Pure and import-free: the shim runs in the LibreChat container,
// where this directory is mounted and nothing else of the repo is.
//
//   request_secret({ uid, label, reason })  pins a password field of a page and asks the person,
//                                           on his phone, to type its value.
//   fill_secret({ requestId })              once he has, puts the value into that field.
//
// The attacker this is written against is the MODEL: it drives the browser on the same host, can
// run script in any page it opens (and so in any page of the same origin, through an opener, a
// popup or a frame), can be lured to a page that lies, and reads every tool result. Two reviews
// found paths for it, each through a rule that looked at one page or one tool. So the rules here do
// not look at one page, and none of them depends on knowing where a leak will turn up:
//
//   1. THE EGRESS FILTER. From the fill until the page is closed (or `holdMs`), the shim keeps the
//      typed value in its own memory and looks for it, in the encodings a page or a URL gives it,
//      in every string that goes back to the model: tool results, errors, page titles and
//      addresses, snapshots, console and network lists. A result that carries it is withheld
//      whole. Whatever the page does with the value (a title, a query string of a GET login, a
//      text node, a console line) it cannot reach the model in text. It does not read images,
//      and it is not sound against a model that can run script, which is what rule 2 is for.
//   2. NO MODEL SCRIPT, SESSION-WIDE. Once the model has run `evaluate_script`, an init script or a
//      `javascript:` address anywhere in this browser session, `request_secret` is refused for the
//      rest of the session (only a new session clears it, never `close_page`: a script outlives
//      the tab that ran it, in a popup it planted). While a request is open or a value is held,
//      those three are refused on EVERY page, not on the page that has the field, because script
//      in any page of the same origin shares its document.
//   3. NO RECORDERS, NO FILES. While a request is open or a value is held, no trace, screencast,
//      Lighthouse run or heap snapshot starts, no call names a file for the browser server to
//      write, and a trace that was already recording stops a request. The fill function carries
//      the value in its source, which a trace records.
//   4. A FRESH PAGE. The field must be in a top-level page without an opener, and every open tab
//      on its origin must be one this session opened with `new_page`: a tab left from an earlier
//      session could still run script that session left in it. (A navigated tab is not fresh: the
//      only way to a fresh one is a new tab, which is one call and needs no bookkeeping of
//      documents.)
//
// THE FAMILY. Three reviews in a row found the model getting the password back because a rule read
// state out of TEXT someone else could write: a page's title, a console line, and, the one that
// followed the fix, the model's own `isolatedContext` argument, which chrome-devtools-mcp prints
// raw at the end of a `list_pages` line. So the rule is stated once and applied everywhere:
// nothing the guard decides on is read from text a page or the model can shape.
//   - Which pages exist, and their addresses, come from the debugging port (`/json/list`), which the
//     model cannot format. `list_pages` is used only to learn which of the MCP's page ids is which,
//     and a listing is believed only if EVERY line ends in an address the debugging port lists, ids
//     ascend, there is one `## Pages` section, and the addresses account for every page the port
//     lists (`parsePagesAgainst`). Anything else is "unreadable", the guard keeps what it has, and
//     a request is refused; it never deletes an id and carries on.
//   - Arguments the MCP echoes into a listing are checked before they are forwarded, always:
//     `new_page.isolatedContext` is a plain word, and no argument that is not free text may carry a
//     line break or control character (`unsafeArguments`).
//   - A tool the guard does not know taints the session when it is forwarded, because it could run
//     script and nothing says it does not.
//   - The guard's own questions to a page (`registerFn`, `stateFn`, `clearFn`) read what the browser
//     itself says (`location.origin`), and a page that lies to those is the page's owner, who has the
//     password anyway (below).
// And nothing here ends on a clock while the value is still in the page: a hold is tied to its page,
// and when it is due the shim clears the field it filled and only then lets go.
//
// And the origin that is pinned and shown to the person is the one the BROWSER reports for the
// page (`parsePagesAgainst`), never a value the page computes: a page can replace `String` or `JSON`.
// uids go stale at the next snapshot, so the shim leaves a record inside the page (a WeakRef under
// a Symbol key carrying a random nonce) and finds the element again by that; a navigation or a
// removed field loses it, which is "the element no longer resolves". The fill is one in-page
// function, so its checks and the write are atomic; it sets the value through the native setter
// and fires `input` and `change`, which is what React, Vue and Angular listen to. It is not a
// trusted keystroke: a page that rejects untrusted events would not take it.

const BASE_TOOLS = [
  {
    name: "request_secret",
    description:
      "Ask the person to type a PASSWORD for a login field of a page, outside this chat. Pass the uid of the password input "
      + "from take_snapshot, a short label for what it is, and why. He is notified on his phone and types it in a private form that "
      + "shows him the real site; you never see it. Returns a request id. Then call fill_secret. Refused in a browser session where "
      + "evaluate_script, an init script or a javascript: address was used, and on a tab left over from before it: open the login page "
      + "with new_page. Never ask for or accept a password in the conversation, and never type one with fill/fill_form/type_text.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The uid of the password input, from the latest take_snapshot." },
        label: { type: "string", description: "What the credential is, e.g. \"Portal login\" (shown to him as your words)." },
        reason: { type: "string", description: "One line on why it is needed (shown to him as your words)." },
      },
      required: ["uid", "label", "reason"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "fill_secret",
    description:
      "Put the password the person typed for request_secret into the password field it was requested for. It waits for him up to about a "
      + "minute; if it reports that he has not answered yet, call it again with the same requestId, do not ask him in the chat. It "
      + "refuses if the page's origin changed or the field is gone. The value is never returned and cannot be read back. Afterwards "
      + "evaluate_script is blocked until you close that page, and any result that shows the password is withheld.",
    inputSchema: {
      type: "object",
      properties: { requestId: { type: "string", description: "The request id request_secret returned." } },
      required: ["requestId"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

/** The two tool definitions for `tools/list`. When the browser server requires a `pageId` on
 * page-scoped tools (chrome-devtools-mcp 1.9+, unless `--no-page-id-routing`), `request_secret`
 * takes and requires one too, so the shim's own in-page calls land on the page that holds the field. */
export function secretTools(pageRouting = false) {
  return BASE_TOOLS.map((t) =>
    t.name !== "request_secret" || !pageRouting
      ? t
      : {
        ...t,
        inputSchema: {
          ...t.inputSchema,
          properties: { ...t.inputSchema.properties, pageId: { type: "number", description: "The id of the page that holds the field, from list_pages." } },
          required: [...t.inputSchema.required, "pageId"],
        },
      },
  );
}

const key = (nonce) => `Symbol.for(${JSON.stringify(`vera.secret.${nonce}`)})`;

// The functions below run in the page's own world, where every global is the page's to replace.
// They read `location.origin` directly (no `String(...)`, which a page can swap out) and their
// answers are cross-checks, never the source of an origin the person is shown.

/** In-page, called with the snapshot uid as its one argument: describes the element and, only
 * when it is a password input of a top-level window with no opener, leaves the nonce'd record. */
export const registerFn = (nonce) => `(el) => {
  const info = { ok: false, origin: location.origin, title: document.title.slice(0, 100) };
  if (!(el instanceof HTMLInputElement)) return { ...info, code: "NOT_INPUT" };
  info.type = el.type;
  info.connected = el.isConnected;
  info.editable = !el.disabled && !el.readOnly;
  if (el.type !== "password") return { ...info, code: "NOT_PASSWORD" };
  if (window !== window.top) return { ...info, code: "IN_FRAME" };
  if (window.opener) return { ...info, code: "HAS_OPENER" };
  if (!info.connected || el.ownerDocument !== document) return { ...info, code: "ELEMENT_GONE" };
  if (!info.editable) return { ...info, code: "NOT_EDITABLE" };
  Object.defineProperty(window, ${key(nonce)}, { value: { ref: new WeakRef(el) }, configurable: true });
  return { ...info, ok: true };
}`;

/** In-page, async, no arguments: does this origin have script that outlives its tabs? A service worker registered by an
 * earlier session persists in the profile, is not a tab, and sees every request of every page of the site, this login's
 * included. `registered` is how many registrations there are (an idle worker has no debugging-port target, so only the page
 * can say), `controlled` whether this very page is under one. A page that cannot answer is not known to be clean. */
export const workersFn = `async () => {
  const sw = navigator.serviceWorker;
  if (!sw) return { ok: true, registered: 0, controlled: false };
  try {
    const regs = await sw.getRegistrations();
    return { ok: regs.length === 0 && !sw.controller, registered: regs.length, controlled: Boolean(sw.controller) };
  } catch {
    return { ok: false, registered: -1, controlled: Boolean(sw.controller) };
  }
}`;

/** In-page, no arguments: does the pinned element still resolve, and on which origin. */
export const probeFn = (nonce) => `() => {
  const rec = window[${key(nonce)}];
  const el = rec && rec.ref.deref();
  const origin = location.origin;
  if (!el || !el.isConnected || el.ownerDocument !== document) return { ok: false, code: "ELEMENT_GONE", origin };
  return { ok: el instanceof HTMLInputElement && el.type === "password" && !el.disabled && !el.readOnly, code: el.type === "password" ? "OK" : "NOT_PASSWORD", origin };
}`;

/** In-page: the whole fill, checks and write together. `value` is embedded as a JSON string
 * literal and is not echoed by anything it returns. The page keeps one closure that can only
 * answer "is this string the typed value" (never the value), for `stateFn`'s scan of the page. */
export const fillFn = (nonce, origin, value) => `() => {
  const rec = window[${key(nonce)}];
  const el = rec && rec.ref.deref();
  if (!el || !el.isConnected || el.ownerDocument !== document) return { ok: false, code: "ELEMENT_GONE" };
  if (location.origin !== ${JSON.stringify(origin)}) return { ok: false, code: "ORIGIN_CHANGED", origin: location.origin };
  if (!(el instanceof HTMLInputElement) || el.type !== "password") return { ok: false, code: "NOT_PASSWORD" };
  if (el.disabled || el.readOnly) return { ok: false, code: "NOT_EDITABLE" };
  const value = ${JSON.stringify(value)};
  // A value that is a piece of the page's own markup, address or title (a short, common word) cannot be
  // looked for in what the model is shown without withholding the page itself.
  if (document.documentElement.outerHTML.includes(value) || document.title.includes(value) || location.href.includes(value)) return { ok: false, code: "COMMON" };
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  rec.same = (candidate) => candidate === value;
  return el.value.length === value.length ? { ok: true, length: value.length } : { ok: false, code: "NOT_ACCEPTED" };
}`;

/** In-page: where does the typed value sit now. `holds`: some input still has it; `exposed`: it is
 * in a field that is not a masked password input, which a screenshot would show. The scan covers
 * every input and textarea of the document, not just the pinned node, because a page that
 * re-mounts the field as a plain text input must not slip past. When nothing holds it any more
 * the record, with its comparison closure, is deleted. */
export const stateFn = (nonce) => `() => {
  const rec = window[${key(nonce)}];
  if (!rec || !rec.ref) return { found: false, present: false, holds: false, exposed: false };
  const pinned = rec.ref.deref();
  const live = Boolean(pinned && pinned.isConnected && pinned.ownerDocument === document);
  let holds = live && pinned.value.length > 0;
  let exposed = live && pinned.type !== "password" && pinned.value.length > 0;
  if (rec.same) {
    for (const el of document.querySelectorAll("input, textarea")) {
      if (el.value && rec.same(el.value)) {
        holds = true;
        if (el.type !== "password") exposed = true;
      }
    }
  }
  if (!holds) {
    rec.same = null;
    delete window[${key(nonce)}];
  }
  return { found: true, present: live, holds, exposed };
}`;

/** In-page: clears the field the fill typed into, and every other input that holds the value, then
 * deletes the record. Used when a hold ends, when the shim shuts down, and when a new shim finds one
 * an earlier shim left. `found: false` when this page has no such record (it navigated, or the
 * nonce belongs to another page). */
export const clearFn = (nonce) => `() => {
  const rec = window[${key(nonce)}];
  if (!rec || !rec.ref) return { found: false, cleared: 0 };
  let cleared = 0;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const wipe = (el) => {
    if (!(el instanceof HTMLInputElement) || !el.value) return;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    cleared += 1;
  };
  const pinned = rec.ref.deref();
  if (pinned && pinned.isConnected) wipe(pinned);
  if (rec.same) {
    for (const el of document.querySelectorAll("input")) {
      try {
        if (el.value && rec.same(el.value)) wipe(el);
      } catch {}
    }
  }
  rec.same = null;
  delete window[${key(nonce)}];
  return { found: true, cleared };
}`;

/** In-page: finds every record an earlier shim left on this page (its Symbol key starts with \`vera.secret.\`),
 * clears what it points at and deletes it. A shim that died while a value was held leaves the value in the page
 * and the record with it; this is how the next one finds it before the model can read it. A page can forge such a
 * record, which only gets its own field cleared. `keep` is the nonces of this shim's OWN requests and holds: a
 * sweep that runs after the shim began to ask (the retry of one whose listing failed) must not take the record
 * of a request that is still open, or the value a person typed for it. The nonces are random and the page never
 * sees them, so it cannot name one of its records in `keep`'s place. */
export const sweepFn = (keep = []) => `() => {
  const keep = new Set(${JSON.stringify(keep.map((nonce) => `vera.secret.${nonce}`))});
  let found = 0;
  let cleared = 0;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  for (const sym of Object.getOwnPropertySymbols(window)) {
    const name = Symbol.keyFor(sym);
    if (typeof name !== "string" || !name.startsWith("vera.secret.") || keep.has(name)) continue;
    found += 1;
    try {
      const rec = window[sym];
      const wipe = (el) => {
        if (!(el instanceof HTMLInputElement) || !el.value) return;
        setter.call(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        cleared += 1;
      };
      const pinned = rec && rec.ref && rec.ref.deref();
      if (pinned && pinned.isConnected) wipe(pinned);
      if (rec && rec.same) for (const el of document.querySelectorAll("input")) if (el.value && rec.same(el.value)) wipe(el);
    } catch {}
    try {
      delete window[sym];
    } catch {}
  }
  return { found, cleared };
}`;

/** The JSON a chrome-devtools-mcp `evaluate_script` result carries, or null. The result text is
 * a fenced block; nothing else in it is trusted, and an error result is never read at all (its
 * text can echo the script, and the script can hold the value). */
export function parseEvalResult(result) {
  if (!result || result.isError === true) return null;
  const text = (Array.isArray(result.content) ? result.content : []).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  const m = /```json\s*([\s\S]*?)```/.exec(text);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** A plain word: what `new_page.isolatedContext` may be, always, because the name is printed raw at the end of a page-list line. */
export const CONTEXT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The pages `list_pages` prints, believed only as far as the debugging port confirms them.
 *
 * `text` is the MCP's page list, `cdpUrls` the addresses of the page targets the debugging port
 * (`/json/list`) lists, which no page and no argument can format. The list is a `## Pages` section
 * of lines `<id>: [<title> (]<url>[)] [selected] [isolatedContext=<name>]`. Every line must end in an
 * address from `cdpUrls` (matched against the END of the line, so a title that looks like an
 * address, or a name that does, cannot stand in for it; each address is used once), ids must ascend,
 * there must be exactly one `## Pages` section, and the addresses must account for every page the
 * port lists. Any other line, a second section, a repeated or descending id, an address the port does
 * not list, a page the list does not show: `{ ok: false }`. The caller keeps what it knew and treats
 * the listing as unreadable. Never a partial answer.
 * @param {string} text
 * @param {string[]} cdpUrls
 * @returns {{ ok: true, pages: Map<number, { url: string, selected: boolean }> } | { ok: false, why: string }}
 */
export function parsePagesAgainst(text, cdpUrls) {
  const fail = (why) => ({ ok: false, why });
  if (!Array.isArray(cdpUrls)) return fail("the debugging port did not answer");
  // What the two sides print differently for one and the same tab: a fragment (a page that rewrites its own is a tab that
  // never reads the same twice), `view-source:` (the port keeps the prefix, the MCP drops it), and a tab that is showing a
  // navigation error (the MCP prints `chrome-error://chromewebdata/`, the port lists the address that failed).
  const remaining = new Map(); // normalised address -> the port's addresses for it
  for (const u of cdpUrls) {
    const k = normalUrl(u);
    if (!remaining.has(k)) remaining.set(k, []);
    remaining.get(k).push(u);
  }
  const pages = new Map();
  let errorPages = 0;
  let section = null;
  let sections = 0;
  let last = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("## ")) {
      section = line;
      if (line === "## Pages") sections += 1;
      if (sections > 1) return fail("the page list has two page sections");
      continue;
    }
    if (section !== "## Pages" || line === "") continue;
    // [\s\S], not a dot: a title may hold U+2028 or U+2029, which a dot does not match.
    const m = /^(\d+): ([\s\S]*)$/.exec(line);
    if (!m) return fail("a line of the page list is not a page");
    const id = Number(m[1]);
    if (!(id > last)) return fail("page ids do not ascend");
    last = id;
    let rest = m[2];
    const ctx = / isolatedContext=([A-Za-z0-9_-]{1,64})$/.exec(rest);
    if (ctx) rest = rest.slice(0, ctx.index);
    const selected = rest.endsWith(" [selected]");
    if (selected) rest = rest.slice(0, -" [selected]".length);
    if (rest === ERROR_PAGE || rest.endsWith(` (${ERROR_PAGE})`)) {
      errorPages += 1;
      pages.set(id, { url: ERROR_PAGE, selected }); // no web origin: nothing can be requested on it
      continue;
    }
    let key = null;
    for (const [k, list] of remaining) {
      if (list.length > 0 && endsWithAddress(rest, k) && (key === null || k.length > key.length)) key = k;
    }
    if (key === null) return fail("a page's address is not one the debugging port lists");
    pages.set(id, { url: remaining.get(key).shift(), selected });
  }
  if (sections !== 1) return fail("the page list has no page section");
  let left = 0;
  for (const list of remaining.values()) left += list.length;
  if (left !== errorPages) return fail("the debugging port lists a page the page list does not show");
  return { ok: true, pages };
}

const ERROR_PAGE = "chrome-error://chromewebdata/";
/** The debugging port's target types that are scripts living on an origin without being a page. */
export const WORKER_TARGETS = new Set(["service_worker", "shared_worker"]);
export const isPageTarget = (t) => (t.type ?? "page") === "page";
const normalUrl = (u) => String(u).replace(/^view-source:/i, "").split("#")[0];
/** `rest` is `<url>` or `<title> (<url>)`, the url being `key` with whatever fragment it has now: matched against the END only. */
function endsWithAddress(rest, key) {
  const fragment = /^(#\S*)?$/;
  if (rest.startsWith(key) && fragment.test(rest.slice(key.length))) return true;
  const at = rest.lastIndexOf(` (${key}`);
  if (at < 0) return false;
  const tail = rest.slice(at + 2 + key.length);
  return tail.endsWith(")") && fragment.test(tail.slice(0, -1));
}

/** The id of the page a request is for: `pageId` when the browser server routes by it and lists it,
 * otherwise the one page that is selected. Undefined when it cannot be told. */
export function pageIdOf(pages, pageId) {
  if (Number.isInteger(pageId)) return pages.has(pageId) ? pageId : undefined;
  const selected = [...pages.entries()].filter(([, p]) => p.selected);
  return selected.length === 1 ? selected[0][0] : undefined;
}

/** The page's address from `parsePagesAgainst`, or null. */
export function pageAddress(pages, pageId) {
  const id = pageIdOf(pages, pageId);
  return id === undefined ? null : pages.get(id).url;
}

/** The origin of an address, or null for one without a web origin (`about:blank`, `data:`). */
export function originOfUrl(url) {
  try {
    const o = new URL(url).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
}

const REFUSALS = {
  NOT_INPUT: "that uid is not an input element",
  NOT_PASSWORD: "that field is not a password input; only a password field can be filled from outside the chat, because the value of any other field shows up in a page snapshot",
  ELEMENT_GONE: "that field is no longer on the page (it was removed, the page reloaded, or another tab is selected)",
  IN_FRAME: "that field is inside a frame; only a password field of the page itself can be filled from outside the chat",
  HAS_OPENER: "that page was opened by another window and keeps a link to it, which could read its fields; open the login page again with new_page",
  NOT_EDITABLE: "that field is disabled or read-only",
  ORIGIN_CHANGED: "the page is on a different origin than the one the password was typed for",
  NOT_ACCEPTED: "the page did not accept the value",
  SERVICE_WORKER: "this site has a service worker registered in this browser profile (or this page is under one). A service worker outlives its tabs and sees every request of the site, the login's included, and this browser session cannot tell who installed it; use request_handoff for this login",
  COMMON: "the password the person typed appears in the page's own text, address or title, so it could not be told apart from the page and would withhold the page from you; ask him for a longer one, or use request_handoff",
};
export const refusalText = (code) => REFUSALS[code] ?? "the field could not be used";

// Arguments that are free text, by tool: a script, a typed value, a dialog's answer. Every other string argument of
// a known tool is a name, a path, an address or a choice, and none of those has a line break in it.
// (Read from the pinned server's tools/list: its top-level string arguments are ids, addresses, paths, enums and these.)
export const FREE_TEXT = {
  evaluate_script: ["function", "dialogAction"], fill: ["value"], type_text: ["text"], navigate_page: ["initScript"], handle_dialog: ["promptText"], emulate: ["extraHttpHeaders"],
};
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/**
 * Why a call's arguments must not be forwarded, or null. Asked of EVERY call, always, not only while a
 * request is open: what is wrong with an argument is what it does to a list the guard later reads, and
 * the page it creates outlives the request.
 *  - `new_page.isolatedContext` is printed raw at the end of a page-list line (reproduced against
 *    chrome-devtools-mcp 1.9 and 1.10.1: a name with line breaks printed lines that read as pages), so it
 *    must be a plain word;
 *  - no other string argument of a known tool except the free-text ones above may carry a line break or
 *    a control character.
 */
export function unsafeArguments(tool, args) {
  if (!args || typeof args !== "object" || !KNOWN_TOOLS.has(tool)) return null;
  if (tool === "new_page" && args.isolatedContext !== undefined && !(typeof args.isolatedContext === "string" && CONTEXT_NAME.test(args.isolatedContext))) {
    return "new_page's isolatedContext must be a plain word (letters, digits, _ and -, at most 64): the name is printed back in the page list";
  }
  const free = FREE_TEXT[tool] ?? [];
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && !free.includes(k) && CONTROL.test(v)) return `the argument ${k} of ${tool} has a line break or a control character in it`;
  }
  return null;
}

// An address a browser ignores tabs and line breaks in and leading control characters before; the
// schemes that run model-written markup or script in the page's own world or in an opaque one.
const SCRIPT_SCHEMES = ["javascript", "data", "blob", "view-source"];
const schemeOf = (url) => {
  const m = /^[\u0000-\u0020]*([a-z][a-z0-9+.\t\n\r-]*):/i.exec(String(url));
  return m ? m[1].replace(/[\t\n\r]/g, "").toLowerCase() : null;
};
/** True for a navigation that would run model-chosen script or markup: an init script, or an address
 * on a scheme that carries it (`javascript:`, `data:`, `blob:`, `view-source:`). */
export function isScriptNavigation(args) {
  if (typeof args?.initScript === "string" && args.initScript.trim() !== "") return true;
  return typeof args?.url === "string" && SCRIPT_SCHEMES.includes(schemeOf(args.url));
}

/**
 * Every tool the pinned chrome-devtools-mcp (1.10.1) lists, with the flags the deploy passes and the
 * opt-in ones it does not, in two groups. A tool in neither is unknown, and an unknown tool is refused
 * while a request is open or a value is held, so a new version cannot add a way around the rules
 * unseen: `secret-real-chrome.test.mjs` fails when the browser server lists a name that is not here.
 */
export const SCRIPT_TOOLS = new Set(["evaluate_script", "execute_webmcp_tool", "execute_3p_developer_tool", "install_extension", "trigger_extension_action", "reload_extension"]);
/** True when the call runs model-chosen script in a page: a script tool, an init script, or a script address. */
export const runsScript = (tool, args) => SCRIPT_TOOLS.has(tool) || ((tool === "navigate_page" || tool === "new_page") && isScriptNavigation(args));
export const KNOWN_TOOLS = new Set([
  "click", "click_at", "close_page", "drag", "emulate", "fill", "fill_form", "get_console_message", "get_css_styles", "get_network_request", "handle_dialog",
  "hover", "lighthouse_audit", "list_console_messages", "list_extensions", "list_network_requests", "list_pages", "navigate_page", "new_page",
  "performance_analyze_insight", "performance_start_trace", "performance_stop_trace", "press_key", "resize_page", "select_page", "take_heapsnapshot",
  "take_screenshot", "take_snapshot", "type_text", "uninstall_extension", "upload_file", "wait_for", "screencast_start", "screencast_stop",
  "get_heapsnapshot_summary", "get_heapsnapshot_details", "get_heapsnapshot_class_nodes", "get_heapsnapshot_retainers", "close_heapsnapshot",
  "get_heapsnapshot_retaining_paths", "get_heapsnapshot_edges", "get_heapsnapshot_dominators", "compare_heapsnapshots", "get_heapsnapshot_duplicate_strings",
  "get_heapsnapshot_object_details", "query_heapsnapshot_objects", "get_tab_id", "open_devtools", "reveal_in_devtools", "get_devtools_comments", "resolve_devtools_comment",
  "request_secret", "fill_secret", "keep_page",
  ...SCRIPT_TOOLS,
]);

// ---- what the egress filter looks for -----------------------------------------------------

const hexByte = (b) => b.toString(16).padStart(2, "0");
const isAlnum = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const escapeBytes = (bytes, keep, upper = true) =>
  [...bytes].map((b) => (keep(b) ? String.fromCharCode(b) : `%${upper ? hexByte(b).toUpperCase() : hexByte(b)}`)).join("");
const MIN_NEEDLE = 4;
const MIN_BASE64_NEEDLE = 6;

/**
 * Every spelling of `value` the filter looks for, as `Map<needle, name>`: the value, its reverse,
 * its percent-encodings (the `encodeURIComponent` set, the strict set, the form set with `+` for a
 * space, each in both cases of hex, and the whole thing encoded twice), its JSON-escaped form
 * (and the all-ASCII `\uXXXX` one), its HTML-entity forms (the minimal escape and all-numeric,
 * decimal and hex), its hex, and its base64 and base64url at each of the three alignments it can
 * have inside a longer base64 stream (the characters that depend on the neighbouring bytes are cut).
 * A needle shorter than four characters is not kept (a base64 one: six): the store refuses a
 * password that short, because a filter on it would withhold everything.
 */
export function encodings(value) {
  const text = String(value);
  const bytes = Buffer.from(text, "utf8");
  const out = new Map();
  const add = (name, needle, min = MIN_NEEDLE) => {
    if (typeof needle === "string" && needle.length >= min && !out.has(needle)) out.set(needle, name);
  };
  add("raw", text);
  add("reversed", [...text].reverse().join(""));
  const component = encodeURIComponent(text);
  add("uri", component);
  add("uri-lower", component.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  const strict = (b) => isAlnum(b) || "-_.~".includes(String.fromCharCode(b));
  add("uri-strict", escapeBytes(bytes, strict));
  add("uri-strict-lower", escapeBytes(bytes, strict, false));
  const form = (b) => isAlnum(b) || "*-._".includes(String.fromCharCode(b));
  add("form", escapeBytes(bytes, form).replace(/%20/g, "+"));
  add("form-lower", escapeBytes(bytes, form, false).replace(/%20/g, "+"));
  add("uri-twice", encodeURIComponent(component));
  add("json", JSON.stringify(text).slice(1, -1));
  add("json-ascii", text.replace(/[^\x20-\x7e]|["\\]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
  add("json-ascii-upper", text.replace(/[^\x20-\x7e]|["\\]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`));
  add("json-slash", JSON.stringify(text).slice(1, -1).replace(/\//g, "\\/"));
  add("js-hex", text.replace(/[^\x20-\x7e]|["\\']/g, (c) => (c.charCodeAt(0) < 256 ? `\\x${hexByte(c.charCodeAt(0))}` : c)));
  add("latin1-uri", [...text].map((c) => (c.charCodeAt(0) < 256 && !/[A-Za-z0-9\-_.~]/.test(c) ? `%${hexByte(c.charCodeAt(0)).toUpperCase()}` : c)).join(""));
  add("html", text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]));
  add("html-apos", text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]));
  add("html-x27", text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]));
  add("html-numeric", text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`));
  const points = [...text].map((c) => c.codePointAt(0));
  add("html-dec", points.map((p) => `&#${p};`).join(""));
  add("html-hex", points.map((p) => `&#x${p.toString(16)};`).join(""));
  add("html-hex-upper", points.map((p) => `&#x${p.toString(16).toUpperCase()};`).join(""));
  add("hex", bytes.toString("hex"));
  add("hex-upper", bytes.toString("hex").toUpperCase());
  for (const [alphabet, label] of [["base64", "base64"], ["base64url", "base64url"]]) {
    for (let k = 0; k < 3; k++) {
      const stream = Buffer.concat([Buffer.alloc(k), bytes]).toString(alphabet).replace(/=+$/, "");
      const head = [0, 2, 3][k];
      const tail = (k + bytes.length) % 3 === 0 ? 0 : 1;
      add(`${label}+${k}`, stream.slice(head, stream.length - tail), MIN_BASE64_NEEDLE);
    }
  }
  return out;
}

// A page or a redirect may percent-encode with a different style than any above, so the text is
// also looked at decoded (twice, since a redirect can encode what is already encoded).
const percentDecode = (s) => s.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
});

/** Every string in a JSON-RPC message that a model would read. Image payloads are skipped (a
 * base64 picture is not text) and the walk is bounded. */
export function collectStrings(value, out = [], depth = 0) {
  // A walk that stops early cannot say the rest is clean: it marks the list, and `scan` treats a
  // marked list as a hit (a result too large or too deep to read is withheld, not waved through).
  if (out.length > 5000 || depth > 12) {
    out.truncated = true;
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") out.push(String(value));
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, depth + 1);
  } else if (value && typeof value === "object") {
    const image = value.type === "image";
    for (const [k, v] of Object.entries(value)) {
      if (image && k === "data") continue;
      out.push(k);
      collectStrings(v, out, depth + 1);
    }
  }
  return out;
}

const WRITES_PATH = /path$/i;
// Starting a recorder; stopping one is allowed (a trace that was running must be able to end), and the fill
// refuses while one is running.
const RECORDERS = /^(performance_start_trace|performance_analyze_insight|screencast_start|lighthouse_audit)$/;
const HEAP = /heapsnapshot|memory_snapshot/;

/**
 * What the model may still do, and what it may be shown. The state is the shim's own, recorded from
 * calls it saw and answered and from the shim's OWN `list_pages` (never from text a tool relays), and
 * it is session-wide: see the head of this file for why none of it is per page.
 *
 * Nothing here ends on a clock while the value may still be in the page, or while the service still
 * holds one that can be claimed. A request stays open until the shim is told by the service that it is
 * settled (`unpend`); `pendingMs` exists for a caller that wants a ceiling and is unbounded by default.
 * A hold has a due time, and when it is due the shim clears the field and then calls `drop`, or calls
 * `extend` when it could not tell; only the page closing, seen in a confirmed listing, drops one by itself.
 */
export function createSecretGuard({ now = Date.now, pendingMs = Infinity, holdMs = 60 * 60 * 1000 } = {}) {
  let tainted = false;
  let tracing = false;
  const pending = new Map(); // requestId -> deadline
  const holds = new Map(); // nonce -> { key, until, buf, needles }
  const armed = new Map(); // page id -> Set of nonces whose value may still be in that page's fields
  const filled = new Set(); // page ids where a password was typed, for the life of the page
  const fresh = new Set(); // debugging-port target ids this session opened with new_page (and no other way)
  const listed = new Set(); // MCP page ids the last CONFIRMED listing showed

  const dropHold = (nonce) => {
    const h = holds.get(nonce);
    if (!h) return;
    h.buf.fill(0);
    h.needles = [];
    holds.delete(nonce);
  };
  const sweep = () => {
    const t = now();
    for (const [id, until] of pending) if (t > until) pending.delete(id);
  };

  return {
    /** Called when the shim forwards a model call, in the same tick as the forward. */
    noteForwarded(tool, args) {
      // A tool the guard does not know could run script and nothing says it does not: it taints too.
      if (!KNOWN_TOOLS.has(tool) || runsScript(tool, args)) tainted = true;
    },
    /** What a call that was answered tells the guard. A trace started with `autoStop: false` records until
     * its stop; the default stops itself inside the same call and never leaves one running. */
    noteResult(tool, ok, args) {
      if (!ok) return;
      if (tool === "performance_start_trace" && args?.autoStop === false) tracing = true;
      if (tool === "performance_stop_trace") tracing = false;
    },
    isTainted: () => tainted,
    traceActive: () => tracing,

    /** A listing `parsePagesAgainst` CONFIRMED. A page that is gone takes its state with it, and a value held
     * for it is zeroed. Never called with a listing that was not confirmed: an unreadable one changes nothing. */
    seeListing(pages) {
      for (const id of [...listed]) {
        if (pages.has(id)) continue;
        listed.delete(id);
        armed.delete(id);
        filled.delete(id);
        for (const [nonce, h] of holds) if (h.key === id) dropHold(nonce);
      }
      for (const id of pages.keys()) listed.add(id);
    },
    /** A `new_page` call returned: of the debugging port's targets, exactly one is new, and that one is the tab this
     * session opened. Two or more new (a page opened a window while the call ran) or none: nothing is fresh. */
    noteNewPage(beforeIds, afterTargets) {
      if (!(beforeIds instanceof Set) || !Array.isArray(afterTargets)) return;
      const pagesNow = afterTargets.filter(isPageTarget);
      const added = pagesNow.filter((t) => !beforeIds.has(t.id));
      if (added.length === 1) fresh.add(added[0].id);
      const now = new Set(pagesNow.map((t) => t.id));
      for (const id of [...fresh]) if (!now.has(id)) fresh.delete(id);
    },
    /** What on `origin` this session cannot vouch for, from the debugging port's targets: ids. A page it did not open
     * with `new_page`, and ANY worker (a service worker or a shared worker outlives the tab that made it, and sees
     * the requests of every page of the site: only a page's own `getRegistrations()` shows an idle one). */
    staleOnOrigin(targets, origin) {
      return targets.filter((t) => origin && originOfUrl(t.url) === origin && (isPageTarget(t) ? !fresh.has(t.id) : WORKER_TARGETS.has(t.type))).map((t) => t.id);
    },

    pend(requestId) {
      pending.set(requestId, now() + pendingMs);
    },
    unpend(requestId) {
      pending.delete(requestId);
    },
    pendingIds() {
      sweep();
      return [...pending.keys()];
    },
    /** A password was typed into page `key`: keep it to look for, and watch the field. */
    hold({ key: id, nonce, value }) {
      const buf = Buffer.from(String(value), "utf8");
      holds.set(nonce, { key: id, until: now() + holdMs, buf, needles: [...encodings(value).keys()] });
      if (!armed.has(id)) armed.set(id, new Set());
      armed.get(id).add(nonce);
      filled.add(id);
    },
    holding() {
      return holds.size > 0;
    },
    /** Holds whose time is up, `[{ nonce, key }]`: the shim clears their fields, then `drop`s or `extend`s. */
    dueHolds() {
      const t = now();
      return [...holds].filter(([, h]) => t > h.until).map(([nonce, h]) => ({ nonce, key: h.key }));
    },
    allHolds: () => [...holds].map(([nonce, h]) => ({ nonce, key: h.key })),
    hasHold: (nonce) => holds.has(nonce),
    extend(nonce) {
      const h = holds.get(nonce);
      if (h) h.until = now() + holdMs;
    },
    drop(nonce) {
      dropHold(nonce);
      for (const set of armed.values()) set.delete(nonce);
    },
    /** A fill the page refused outright (it typed nothing): the hold set in advance of it is undone completely. */
    retract(nonce) {
      const h = holds.get(nonce);
      dropHold(nonce);
      for (const set of armed.values()) set.delete(nonce);
      if (h && ![...holds.values()].some((o) => o.key === h.key)) filled.delete(h.key);
    },
    /** True when the value may still be in the page's fields, by page id and nonce. */
    armed: () => [...armed.entries()].filter(([, set]) => set.size > 0).map(([id, set]) => ({ key: id, nonces: [...set] })),
    release(id, nonce) {
      armed.get(id)?.delete(nonce);
    },

    /** Whether any string carries a held value. A list that could not be read to its end counts as a hit. */
    scan(strings) {
      if (holds.size === 0) return false;
      if (strings.truncated) return true;
      const variants = [];
      for (const s of strings) {
        variants.push(s);
        if (s.includes("%")) {
          const once = percentDecode(s);
          variants.push(once, percentDecode(once));
          if (once.includes("+")) variants.push(once.replace(/\+/g, " "));
        }
        if (s.includes("+")) variants.push(s.replace(/\+/g, " "));
      }
      for (const h of holds.values()) {
        for (const needle of h.needles) if (variants.some((v) => v.includes(needle))) return true;
      }
      return false;
    },

    /** The refusal text for a call, or null when it may run. Synchronous, and called again at the moment a
     * call is forwarded, so what was true when it arrived does not decide what is true when it runs. */
    refuse(tool, args) {
      sweep();
      const open = pending.size > 0;
      const held = holds.size > 0;
      const unsafe = unsafeArguments(tool, args);
      if (unsafe) return unsafe;
      const script = runsScript(tool, args);
      if (script && open) return "a script, an init script or a javascript:, data:, blob: or view-source: address is blocked while a password request is open, on every page: script in any page of the same origin shares the login page's document. Wait for the request to finish.";
      if (script && held) return "a script, an init script or a javascript:, data:, blob: or view-source: address is blocked while a password typed from outside the chat is held, on every page. Close the page it was typed into to release it (open another tab first if it is the last one).";
      if ((open || held) && !KNOWN_TOOLS.has(tool)) return `the tool ${tool} is not one the browser guard knows, and it is refused while a password request is open or a typed password is held, because it could be a way to read it.`;
      // History can restore the document a typed value was in (the back/forward cache keeps one for minutes).
      if (tool === "navigate_page" && (args?.type === "back" || args?.type === "forward") && (held || (Number.isInteger(args?.pageId) ? filled.has(args.pageId) : filled.size > 0))) {
        return "going back or forward is blocked on a page a password was typed into, and while one is held: the browser can restore the old document, with the password still in its field. Open the page again with new_page.";
      }
      if ((open || held) && RECORDERS.test(tool)) return "traces, screencasts and Lighthouse runs are blocked while a password request is open or a typed password is held: they record every page, and the fill carries the value in its source.";
      const pageId = Number.isInteger(args?.pageId) ? args.pageId : undefined;
      const onFilled = pageId === undefined ? filled.size > 0 : filled.has(pageId);
      if ((open || onFilled) && HEAP.test(tool)) return "heap snapshots are blocked while a password request is open and on a page where a password was typed from outside the chat: the value is in its memory.";
      if (tool === "get_network_request" && (held || onFilled)) return "get_network_request is blocked while a typed password is held and on a page where one was typed: the login request's body carries it. Close that page, or use another tab.";
      if (held && tool !== "upload_file" && args && typeof args === "object") {
        for (const [k, v] of Object.entries(args)) {
          if (WRITES_PATH.test(k) && typeof v === "string" && v !== "") return `a call that names a file (${k}) is blocked while a typed password is held: the browser server would write there, for every page.`;
        }
      }
      return null;
    },
    taintedText: "script was run in this browser session (evaluate_script, an init script or a javascript:, data:, blob: or view-source: address), and it could be watching any tab of this site, including through a popup it opened. A password can only be requested in a session where none ran; use request_handoff instead, or ask the person to start a new conversation",
    traceText: "a performance trace is recording, and it would record the password as it is filled (the fill carries the value in its source). Stop the trace with performance_stop_trace first",
    staleText: (ids) => `${ids.length === 1 ? "a tab" : `${ids.length} tabs`} of this site (counting the login page) ${ids.length === 1 ? "was" : "were"} not opened by new_page in this browser session, and script left in ${ids.length === 1 ? "it" : "them"} by an earlier session could read the field. Close ${ids.length === 1 ? "it" : "them"} and open the login page again with new_page`,
    withheldText: (tool) => `The ${tool} result was withheld: it carries the password typed from outside the chat (in a page address, title, text or console line, or a form field). It stays withheld while that page is open: close it (open another tab first if it is the last one) and look at the site in a new tab.`,
    exposedText: (tool) => `The ${tool} result was withheld: a password typed from outside the chat is showing in a field that is not masked (a "show password" toggle, or the page re-drew the field), or the page could not be checked. Reload the page to clear it.`,
  };
}
