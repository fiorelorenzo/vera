// What the browser guard asks about, in one place both halves import.
//
// The shim runs inside the LibreChat container and the classifier in the escalation service, and
// both must reach the same verdict on the same facts: a call one of them holds and the other lets
// through is a call the shim refuses with "the chat will ask" while nothing asks. So the decision is
// one pure function here, and each side only supplies the six class patterns
// (`escalation/browser-gate.mjs` owns them, the shim reads them from `/browser-gate/policy`).
//
// The rule, in the owner's words: ask only when a call moves money, deletes, sends in their name,
// rotates a key or goes live. So the decision looks at WHAT the call acts on, never at which tabs
// happen to be open, and it never asks only because the guard did not know something:
//
//   - `navigate_page` is reading. It is never asked about.
//   - A click, drag, upload, key press or dialog answer is asked about when the element it acts on
//     (its label in the last snapshot, plus the dialog or form it sits in) matches a class, or is
//     a bare "Send" in a compose page. An element the shim holds no label for it looks up itself,
//     with a fresh snapshot, before anything is judged (`mcp-shim.mjs`). A key press or a dialog
//     accept that names no element asks on a page that is itself an action page (a checkout, a
//     payout, an account deletion); a dialog dismiss never does.
//   - The ask belongs on the click that commits, not on the typing before it. A click, a
//     submit key or a dialog answer on a button labelled with a commit verb (confirm, authorize,
//     pay, execute, send, submit, buy, place order, complete, in Italian or English) asks when the
//     page it acts on is an action page, even when no class names the label ("CONFERMA" on a
//     bank's transfer page). A step that only leads to a summary ("Prosegui", "Continua",
//     "Avanti") is not a commit verb, and a back-out label never asks.
//   - A send is asked about however it is made: a send or publish button (with the keys that press it in its name,
//     or on a mail, chat or social site, or in a composing dialog), and Enter or a typed line break in a message box.
//     A commit verb asks on a money page too, not only on an action path.
//   - Typing is asked about only when the value is a card number or the field is labelled as a
//     card field. An IBAN, a routing number, an amount, a name or the words of a message are not
//     asked about: filling a form moves nothing until it is submitted, and the submit is judged
//     above. A search box or a login form never asks. A `type_text` with a submit key IS a submit,
//     so it is judged through the buttons the key could press.
//   - `evaluate_script` and `fill_secret` are never asked about. A script does not run on a money or message page
//     at all, and elsewhere one seen to act is refused (`script-reader.mjs`); a password was typed by the person for
//     that very field.

const typoApostrophe = (text) => String(text ?? "").replace(/[\u2018\u2019\u02bc]/g, "'");

// ---------------------------------------------------------------------------------------------
// The snapshot, as labels.

// The ancestors whose own name says what an inner button does: "Delete account?" over a bare "Confirm".
const CONTAINERS = new Set(["dialog", "alertdialog", "form"]);
// The ancestors that bound what an Enter can submit: the form, dialog or region a focused field sits in, and a search landmark.
const SCOPES = new Set(["dialog", "alertdialog", "form", "region", "search"]);
const MAX_SCOPES = 500;
const MAX_ENTRIES = 3000;
const MAX_NAME = 160;
// The grammar of a line of the real format (chrome-devtools-mcp's snapshot): two spaces per depth, then `uid=<snapshot>_<node>`,
// the role, and optionally a quoted name and attributes. Nothing else counts as a line, so a name with a line break in it cannot
// start one that is not the tool's (and a forged one that IS well-formed repeats a uid, which is ambiguous below).
const UID_LINE = /^((?: {2})*)uid=(\d+_\d+) (\S+)(?: (.*))?$/;
// A name the formatter printed as `"<name>"` and then attributes (`focusable`, `value="..."`, `url="..."`). It does not escape the
// name, so a name that holds a quote cannot be told from an attribute. Only the unambiguous shape (no quote in the name, an
// attribute tail made of well-formed tokens) is split; anything else is ONE name, quotes included, so no text of it is dropped.
const CLEAN_NAME = /^"([^"]*)"((?: [A-Za-z][\w-]*(?:="[^"]*")?)*)$/;

function splitNameAndTail(rest) {
  const r = rest ?? "";
  if (!r.startsWith('"')) return { name: "", tail: r };
  const clean = CLEAN_NAME.exec(r);
  if (clean) return { name: clean[1], tail: clean[2] };
  const last = r.lastIndexOf('"');
  return last > 0 ? { name: r.slice(1, last), tail: r.slice(last + 1) } : { name: r.slice(1), tail: "" };
}

// A tree's root line as chrome-devtools-mcp prints it (the version `deploy/browser-container/package.json` pins):
// `RootWebArea "<title>" [states] url="<address>"`. The title is written raw, quotes and all, so it can spell a `url="..."` of
// its own. The address is the last thing on the line, and the browser writes it with no quote or space in it: nothing else is
// read as one, and a line of another shape has none.
const ROOT_ADDRESS = / url="([^"\s]*)"(?: \[selected in the DevTools Elements panel\])?$/;
/** The address of the page a tree is of, from its root line, or "". */
export const rootAddress = (line) => ROOT_ADDRESS.exec(line)?.[1] ?? "";

function rootPage(rest) {
  const address = ROOT_ADDRESS.exec(rest);
  const title = /^"([\s\S]*)"(?: [A-Za-z][\w-]*)*$/.exec(address ? rest.slice(0, address.index) : rest)?.[1] ?? "";
  return { title: title.slice(0, MAX_NAME), url: address?.[1].slice(0, 500) ?? "" };
}

/**
 * Reads the text of a tool result (`uid=<snapshot>_<node> <role> "<name>"` lines, indented by depth) into the form the shim
 * posts to the service: the page it shows, for each element its role, its name and the name (and heading) of the dialog or form
 * it sits in, and the uids that appear more than once in the result, which are ambiguous and therefore left unlabelled.
 * Never throws.
 * An entry is `[uid, role, name, context index, scope, focused]`: `scope` indexes `scopes` (`[parent scope, role]`, 0 is the page) and
 * names the nearest form, dialog, region or search the element sits in; `focused` is 1 for the element the browser marked `focused`.
 * @returns {{page: {title: string, url: string}|null, contexts: string[], scopes: Array<[number, string]>, entries: Array<[string, string, string, number, number, number]>, ambiguous: string[]}}
 */
export function parseSnapshot(text) {
  const out = { page: null, contexts: [""], scopes: [[-1, "root"]], entries: [], ambiguous: [] };
  const contextIndex = new Map([["", 0]]);
  const stack = [];
  const rows = new Map();
  const dupes = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = UID_LINE.exec(line);
    if (!m) continue;
    const [, pad, uid, roleRaw, rest] = m;
    const role = roleRaw.toLowerCase();
    const { name, tail } = splitNameAndTail(rest);
    const indent = pad.length;
    if (rows.has(uid)) dupes.add(uid);
    if (role === "rootwebarea" && !out.page) {
      out.page = rootPage(rest ?? "");
    }
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    const container = [...stack].reverse().find((f) => f.context) ?? null;
    const scope = [...stack].reverse().find((f) => f.scope !== null)?.scope ?? 0;
    if (role === "heading" && container && !container.heading) container.heading = name;
    let ownScope = null;
    if (SCOPES.has(role) && out.scopes.length < MAX_SCOPES) {
      ownScope = out.scopes.length;
      out.scopes.push([scope, role]);
    }
    if (CONTAINERS.has(role) || ownScope !== null) stack.push({ indent, name, heading: "", context: CONTAINERS.has(role), scope: ownScope });
    const focused = /(?:^| )focused(?: |$)/.test(tail) ? 1 : 0;
    if (!rows.has(uid) && rows.size < MAX_ENTRIES) rows.set(uid, { role, name: name.slice(0, MAX_NAME), container, scope, focused });
  }
  out.ambiguous = [...dupes];
  for (const [uid, r] of rows) {
    if (dupes.has(uid)) continue;
    const ctx = r.container ? `${r.container.name} ${r.container.heading}`.trim().slice(0, MAX_NAME) : "";
    if (!contextIndex.has(ctx)) {
      contextIndex.set(ctx, out.contexts.length);
      out.contexts.push(ctx);
    }
    out.entries.push([uid, r.role, r.name, contextIndex.get(ctx), r.scope, r.focused]);
  }
  return out;
}

/** True when a tool result carries at least one line of the snapshot grammar. */
export const hasSnapshotLines = (text) => /^(?: {2})*uid=\d+_\d+ \S/m.test(String(text ?? ""));

/**
 * A parsed snapshot as pieces of at most `maxBytes` of JSON each (the service refuses a body over 256 KiB), the first one
 * carrying the page and the ambiguous uids, the others `continued: true` so the store adds them to the same snapshot.
 */
export function splitSnapshot(snap, maxBytes = 100_000) {
  const parts = [];
  let entries = [];
  let size = 0;
  const flush = () => {
    const used = [...new Set(entries.map((e) => e[3]))];
    const index = new Map(used.map((c, i) => [c, i]));
    const part = { contexts: used.map((c) => snap.contexts[c] ?? ""), entries: entries.map((e) => [e[0], e[1], e[2], index.get(e[3]), e[4] ?? 0, e[5] ?? 0]) };
    if (parts.length === 0) Object.assign(part, { page: snap.page, ambiguous: snap.ambiguous, scopes: snap.scopes });
    else part.continued = true;
    parts.push(part);
    entries = [];
    size = 0;
  };
  for (const e of snap.entries) {
    const cost = JSON.stringify(e).length + (snap.contexts[e[3]]?.length ?? 0) + 8;
    if (entries.length && size + cost > maxBytes) flush();
    entries.push(e);
    size += cost;
  }
  if (entries.length || parts.length === 0) flush();
  return parts;
}

/**
 * The labels of the snapshots a profile's browser server has handed out, by FULL uid. A uid is `<snapshot id>_<node id>` from a
 * counter the browser server keeps for its life, so it never names an element of another snapshot and a navigation does not
 * retire it (the server keeps the old tree until the next snapshot of that tab); nothing is cleared on one. What is bounded is
 * the size: the last `perPage` snapshots of one page (its url), `maxSnapshots` in all, `maxEntries` labels and `maxAgeMs` of
 * age. An element that fell out is read again before a call on it is judged (`mcp-shim.mjs`).
 * `snapshotted()` is whether this cache ever held one since it started or was reset: a profile that was never snapshotted has
 * handed out no uids.
 */
export function createLabelCache({ perPage = 4, maxSnapshots = 12, maxEntries = 20_000, maxAgeMs = 60 * 60 * 1000, now = Date.now } = {}) {
  const byUid = new Map();
  const snaps = [];
  let seen = false;
  let touched = null;
  const drop = (snap) => {
    for (const u of snap.uids) if (byUid.get(u)?.snap === snap) byUid.delete(u);
    snaps.splice(snaps.indexOf(snap), 1);
  };
  // The element the call acted on last, if that was after the snapshot, else the one the browser marked `focused`.
  const focusOf = (snap) => {
    const mine = (uid) => (byUid.get(uid)?.snap === snap ? byUid.get(uid) : null);
    return (touched && Number(touched.split("_")[0]) >= snap.id ? mine(touched) : null) ?? (snap.focused ? mine(snap.focused) : null);
  };
  const newest = (pageId) => snaps.findLast((s) => pageId === undefined || s.page?.pageId === undefined || s.page.pageId === pageId);
  const trim = () => {
    for (const s of [...snaps]) if (now() - s.at > maxAgeMs) drop(s);
    const byKey = new Map();
    for (const s of snaps) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
    for (const group of byKey.values()) while (group.length > perPage) drop(group.shift());
    while (snaps.length > maxSnapshots || (byUid.size > maxEntries && snaps.length > 1)) drop(snaps[0]);
  };
  return {
    /** @param {ReturnType<typeof parseSnapshot>} snap, or the same shape read from the wire (`continued` adds to the last snapshot) */
    add(snap) {
      if (!snap || !Array.isArray(snap.entries) || !Array.isArray(snap.contexts)) return false;
      const last = snaps.at(-1);
      const into = snap.continued === true && last ? last : null;
      const target = into ?? { uids: [], at: now(), key: "", page: null, id: 0, scopes: [[-1, "root"]], focused: null };
      if (!into && snap.page && typeof snap.page.title === "string" && typeof snap.page.url === "string") {
        target.page = { title: snap.page.title.slice(0, MAX_NAME), url: snap.page.url.slice(0, 500), ...(Number.isInteger(snap.page.pageId) ? { pageId: snap.page.pageId } : {}) };
        target.key = target.page.url;
      }
      if (!into) snaps.push(target);
      if (!into && Array.isArray(snap.scopes)) target.scopes = snap.scopes.slice(0, MAX_SCOPES).map((x) => (Array.isArray(x) && Number.isInteger(x[0]) && typeof x[1] === "string" ? [x[0], x[1].slice(0, 40)] : [-1, "root"]));
      if (Array.isArray(snap.ambiguous)) for (const u of snap.ambiguous.slice(0, 5000)) if (typeof u === "string") byUid.delete(u.slice(0, 40));
      for (const e of snap.entries.slice(0, MAX_ENTRIES)) {
        if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "string" || typeof e[2] !== "string") continue;
        const ctx = typeof snap.contexts[e[3]] === "string" ? snap.contexts[e[3]] : "";
        const uid = e[0].slice(0, 40);
        const scope = Number.isInteger(e[4]) && e[4] >= 0 && e[4] < target.scopes.length ? e[4] : 0;
        byUid.set(uid, { role: e[1].slice(0, 40), name: e[2].slice(0, MAX_NAME), context: ctx.slice(0, MAX_NAME), scope, snap: target });
        target.uids.push(uid);
        target.id = Math.max(target.id, Number(uid.split("_")[0]) || 0);
        if (e[5] === 1 && target.focused === null) target.focused = uid;
      }
      seen = true;
      trim();
      return true;
    },
    /** A restart of the shim or of the browser server restarts the counter: nothing from before may be believed. */
    reset() {
      byUid.clear();
      snaps.length = 0;
      seen = false;
      touched = null;
    },
    /** The element a call last acted on (a click or a fill): where the keyboard is, until the next snapshot says otherwise. */
    touch(uids) {
      const uid = Array.isArray(uids) ? uids.at(-1) : undefined;
      if (typeof uid === "string" && uid) touched = uid.slice(0, 40);
    },
    get(uid) {
      const hit = byUid.get(String(uid));
      return hit ? { role: hit.role, name: hit.name, context: hit.context } : undefined;
    },
    /** The page of the newest snapshot of the tab `pageId` (of any tab when the call names none). */
    page(pageId) {
      const page = newest(pageId)?.page;
      return page ? { title: page.title, url: page.url } : null;
    },
    /** The page of the snapshot that named `uid`: undefined for a uid not held, null where that snapshot said none. */
    pageOf(uid) {
      const hit = byUid.get(String(uid));
      if (!hit) return undefined;
      const page = hit.snap.page;
      return page ? { title: page.title, url: page.url } : null;
    },
    /** The names on the newest snapshot of the tab, in the order shown: where a total is read from. */
    texts(pageId) {
      return (newest(pageId)?.uids ?? []).map((u) => byUid.get(u)?.name).filter(Boolean);
    },
    snapshotted: () => seen,
    /** Every snapshot held, oldest first, in the shape `add` reads: what the shim posts again when the service lost it. */
    dump() {
      return snaps.map((snap) => {
        const contexts = [""];
        const index = new Map([["", 0]]);
        const entries = [];
        for (const u of snap.uids) {
          const e = byUid.get(u);
          if (e?.snap !== snap) continue;
          if (!index.has(e.context)) {
            index.set(e.context, contexts.length);
            contexts.push(e.context);
          }
          entries.push([u, e.role, e.name, index.get(e.context), e.scope, u === snap.focused ? 1 : 0]);
        }
        return { page: snap.page, contexts, scopes: snap.scopes, entries, ambiguous: [] };
      });
    },
    /** Whether the newest snapshot of the tab has a password box: a sign-in screen. */
    signsIn(pageId) {
      return (newest(pageId)?.uids ?? []).some((u) => byUid.get(u)?.role === "textbox" && /^(password|parola d'ordine)/i.test(byUid.get(u).name));
    },
    /** The element the keyboard is in, from the newest snapshot of the tab, or null. */
    focused(pageId) {
      const last = newest(pageId);
      const hit = last && focusOf(last);
      return hit ? { role: hit.role, name: hit.name, context: hit.context } : null;
    },
    /**
     * What an Enter, a space or a submit key could press, from the newest snapshot: where the keyboard is (the element the last
     * call acted on, if that call was after the snapshot, else the one the browser marked `focused`) decides which buttons count.
     *   - the focused element is a button: that button;
     *   - it is a search box, a field named for a search, or anything inside a search landmark: none;
     *   - it sits in a form, dialog or region: the buttons inside the nearest form or dialog (else the nearest region), nested ones too;
     *   - it sits in none, or no focused element can be found: every button of the page.
     */
    submitButtons(pageId, max = 300) {
      const last = newest(pageId);
      if (!last) return [];
      const plain = (e) => ({ role: e.role, name: e.name, context: e.context });
      const mine = (uid) => (byUid.get(uid)?.snap === last ? byUid.get(uid) : null);
      const focus = focusOf(last);
      if (focus) {
        if (focus.role === "button") return [plain(focus)];
        if (focus.role === "searchbox" || (focus.role === "combobox" && /\b(search|cerca)/i.test(focus.name))) return [];
        const chain = [];
        for (let s = focus.scope, guard = 0; s > 0 && guard < MAX_SCOPES; s = last.scopes[s]?.[0] ?? -1, guard++) chain.push(s);
        if (chain.some((s) => last.scopes[s]?.[1] === "search")) return [];
        // The nearest form or dialog, else the nearest region: a wrapper `region` around just the fields must not hide the submit
        // button that sits next to it in the form.
        const boundary = chain.find((s) => ["form", "dialog", "alertdialog"].includes(last.scopes[s]?.[1])) ?? chain[0];
        if (chain.length) {
          const within = (scope) => {
            for (let s = scope, guard = 0; s > 0 && guard < MAX_SCOPES; s = last.scopes[s]?.[0] ?? -1, guard++) if (s === boundary) return true;
            return false;
          };
          const out = [];
          for (const u of last.uids) {
            const e = mine(u);
            if (e?.role === "button" && within(e.scope)) out.push(plain(e));
            if (out.length >= max) break;
          }
          return out;
        }
      }
      const out = [];
      for (const u of last.uids) {
        const e = mine(u);
        if (e?.role === "button") out.push(plain(e));
        if (out.length >= max) break;
      }
      return out;
    },
  };
}

const UID_KEYS = ["uid", "from_uid", "to_uid"];
/** The snapshot uids a call names: `uid`, a drag's two ends, a form's `elements[].uid`. */
export function uidsOf(argObject) {
  const o = argObject && typeof argObject === "object" ? argObject : {};
  const uids = UID_KEYS.map((k) => o[k]).filter((u) => typeof u === "string" && u);
  if (Array.isArray(o.elements)) for (const e of o.elements) if (typeof e?.uid === "string" && e.uid) uids.push(e.uid);
  return uids;
}

/** A key press that can press the focused button (Enter, Return, space), alone or in a chord, or a typed text that submits. */
export function isSubmitCall(tool, argObject) {
  const o = argObject && typeof argObject === "object" ? argObject : {};
  if (tool === "press_key") return /(^|\+)(enter|return|numpadenter|space)$|^\s$/i.test(String(o.key ?? ""));
  if (tool === "type_text") return typeof o.submitKey === "string" && o.submitKey !== "";
  return false;
}

/** The Enter a call presses, as `{mod, shift}` (Ctrl or ⌘ held, Shift held), or null. A line break typed is one. */
export function enterOf(tool, argObject) {
  const o = argObject && typeof argObject === "object" ? argObject : {};
  const keys = tool === "press_key" ? String(o.key ?? "") : tool === "type_text" ? String(o.submitKey ?? "") : "";
  if (/(^|\+)(enter|return|numpadenter)$/i.test(keys)) return { mod: /\b(control|ctrl|meta|cmd|command)\+/i.test(keys), shift: /\bshift\+/i.test(keys) };
  return tool === "type_text" && /[\r\n]/.test(String(o.text ?? "")) ? { mod: false, shift: false } : null;
}

/**
 * What the guard knows of the element(s) a call acts on, from a label cache: `{elements, page, snapshotted, buttons}`, where an
 * element the cache does not hold is `{uid, found: false}` and `buttons` (the newest snapshot's buttons) is only given to a call
 * that submits. This is the part of the facts the shim posts and the service reads back.
 */
export function targetFor(argObject, cache, tool = "") {
  const pageId = Number.isInteger(argObject?.pageId) ? argObject.pageId : undefined;
  const uids = uidsOf(argObject);
  // An element is judged on the page of the snapshot that named it, not on what its tab, or another, showed since.
  const own = uids.map((uid) => cache?.pageOf?.(uid)).find((page) => page !== undefined);
  return {
    elements: uids.map((uid) => {
      const hit = cache?.get(uid);
      return hit ? { uid, found: true, ...hit } : { uid, found: false };
    }),
    page: own !== undefined ? own : cache?.page?.(pageId) ?? null,
    snapshotted: cache?.snapshotted?.() === true,
    ...(isSubmitCall(tool, argObject) ? { buttons: cache?.submitButtons?.(pageId) ?? [] } : {}),
    // Read from the whole call, not from the arguments as posted, which are cut.
    ...(enterOf(tool, argObject) ? { enter: enterOf(tool, argObject), focus: cache?.focused?.(pageId) ?? null, login: cache?.signsIn?.(pageId) === true } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// What a question is about, for the card that asks it.

const MONEY = /(?:(?:€|\$|£)\s?|\b(?:EUR|USD|GBP|CHF)\s)\d{1,3}(?:[.,'\u00a0]?\d{3})*(?:[.,]\d{1,2})?|\d{1,3}(?:[.,'\u00a0]?\d{3})*(?:[.,]\d{1,2})?\s?(?:€|\$|£|(?:EUR|USD|GBP|CHF)\b)/g;
const TOTAL = /\b(total|totale|amount\s+due|da\s+pagare)\b/i;
const SUBTOTAL = /\bsub[\s-]?total/i;
const moneyIn = (text) => [...String(text ?? "").matchAll(MONEY)].map((m) => m[0].trim());
const only = (amounts) => (new Set(amounts.map((a) => a.replace(/\s/g, ""))).size === 1 ? amounts[0] : null);

/**
 * The amount a question is about, or null: the one its element or dialog shows, else the one the page's total lines
 * agree on. Never a guess: two different amounts are no amount.
 * @param {{ label?: string, context?: string, texts?: string[] }} of `texts` are the names of the page's snapshot, in order
 */
export function amountOf({ label = "", context = "", texts = [] }) {
  const own = moneyIn(`${label} ${context}`);
  if (own.length > 0) return only(own);
  const totals = [];
  texts.forEach((text, i) => {
    if (!TOTAL.test(text) || SUBTOTAL.test(text)) return;
    const here = moneyIn(text);
    // "Totale" and its figure are often two elements.
    const next = moneyIn(texts[i + 1]);
    if (here.length > 0) totals.push(...here);
    else if (next.length === 1 && texts[i + 1].trim() === next[0]) totals.push(next[0]);
  });
  return only(totals);
}

// ---------------------------------------------------------------------------------------------
// Value shapes.

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** A 13 to 19 digit run (spaces and dashes allowed) that passes the Luhn check. */
export function hasCardNumber(text) {
  for (const m of String(text).matchAll(/\d(?:[ -]?\d){12,18}/g)) if (luhn(m[0].replace(/\D/g, ""))) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// The patterns that are not the six classes.

// A field the person fills with a card: the number itself is what leaves to the page. `security code` alone is a login's
// one-time code, so only a card's is named; an expiry is left out for the same reason (a document has one). An IBAN or
// routing field is not here: the account a transfer goes to is read at the confirm click, not when it is typed.
const PAYMENT_FIELD = /\b(card\s*(number|no\.?)|(credit|debit)\s*card|cvv2?|cvc2?|cvn|card\s+security\s+code|numero\s+(di\s+)?carta|carta\s+di\s+(credito|debito)|codice\s+di\s+sicurezza\s+della\s+carta)\b/i;

// A page or form that is for writing something to someone: where a bare "Send" is a send in his name.
const COMPOSE = /\b(compose|new\s+message|nuovo\s+messaggio|new\s+e-?mail|nuova\s+(e-?)?mail|create\s+a\s+post|crea\s+(un\s+)?post|new\s+post|nuovo\s+post|write\s+a\s+(message|reply)|scrivi\s+un\s+messaggio|reply|rispondi)\b/i;
const SEND_LABEL = /^(send|send\s+now|invia|invia\s+ora|invio|manda|pubblica|publish|post|tweet|reply|rispondi)$/i;
// "Reply" opens a box as often as it sends from it, so a site alone does not make it a send; a composing page or dialog does.
const REPLY = /^(reply|rispondi)$/i;
// A button's name with the keys that press it: "Invia ‪(Ctrl-Invio)‬", "Send (⌘Enter)". A hint naming Enter is a composer's own.
const SHORTCUT_HINT = /\s*\((?:ctrl|cmd|command|control|shift|alt|option|meta|⌘|⌃|⇧|⌥)[^()]*\)\s*$/i;
const SENDS_ON_ENTER = /(enter|invio|return|⏎|↵)/i;
const BIDI = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
// Where messages are written: mail and chat apps, and the compose and message pages of the social sites (host and path).
const CHAT_APP = /^(web\.whatsapp\.com|web\.telegram\.org|(www\.)?messenger\.com|app\.slack\.com|teams\.(microsoft|live)\.com|teams\.cloud\.microsoft|chat\.google\.com|(www\.)?discord\.com\/channels|(www\.)?facebook\.com\/messages|(www\.)?instagram\.com\/direct|(www\.)?linkedin\.com\/messaging|(www\.)?(x|twitter)\.com\/(messages|i\/chat))(\/|$)/i;
const MAIL_APP = /^(mail\.google\.com|outlook\.(live|office|office365)\.com|outlook\.cloud\.microsoft|mail\.yahoo\.com|mail\.proton\.me|mail\.zoho\.(com|eu)|webmail\.aruba\.it|(web)?mail\.libero\.it|(www\.)?icloud\.com\/mail|app\.fastmail\.com|(www\.)?(x|twitter)\.com\/compose)(\/|$)/i;
// The social sites a bare "Post" or "Send" sends from, whatever the page.
const SOCIAL = /^([a-z0-9-]+\.)?(x\.com|twitter\.com|linkedin\.com|facebook\.com|instagram\.com)(\/|$)/i;
// A comment box of a social site, or Facebook's chat window ("Aa"): there Enter publishes.
const COMMENT_BOX = /\b(comment|commento)\b|^aa$/i;
// The boxes a chat names for a message, wherever the chat is drawn (LinkedIn's sits on every page of it).
const CHAT_BOX = /^(scrivi un messaggio|digita un messaggio|write a message|type a message|type to |scrivi a |start a new message|inizia un nuovo messaggio|message #|messaggio #)/i;
const SEARCH_NAME = /\b(search|cerca)/i;
// A box of a sign-in screen: Enter there signs in, on a chat's own address too.
const LOGIN_NAME = /e-?mail|phone|telefono|cellulare|password|numero di/i;
// A button that backs out of a dialog says nothing about what the dialog was for.
const BACK_OUT = /^(cancel|annulla|no|close|chiudi|back|indietro|dismiss|not\s+now|non\s+ora|ok|esc)$/i;

// The verbs of the click that commits. Whole words in a label, so "Conferma bonifico" counts and "Confirmation" or
// "Ordina per prezzo" (a sort menu) do not. "Prosegui", "Continua" and "Avanti" lead to a summary and are not here.
const COMMIT_VERB = /\b(confirm|conferma|authori[sz]e|autorizza|pay|paga|execute|esegui|send|invia|submit|acquista|buy|purchase|place\s+(your\s+)?order|ordina(?!\s+per\b)|complete|completa)\b/i;
// The roles a person clicks to commit; a field or a heading named "Invia a" is not a commit.
const COMMIT_ROLES = new Set(["button", "link", "menuitem"]);

// The words of a label that DO something. "Cronologia pagamenti", "Pagamenti" and "Bonifici" on a link, a tab, a menu entry or any
// element that is not a button are the name of a section: the six classes read `pagamenti` and `bonifici` bare, so there a class
// counts only when the label also carries action wording (a verb or an imperative: "Paga ora", "Conferma bonifico", "Elimina
// account", "Transfer"). On a button the classes count as they are, except a PLURAL noun that is the button's whole label
// (`SECTION_NOUN`: "Pagamenti", "Payments", "Fatture"), which is a section name too; a SINGULAR money noun that is the whole
// label ("Pagamento", "Payment", "Bonifico", "Ordine", "Order") is how a checkout labels its submit, so it asks (`SINGULAR_MONEY`).
const ACTION_WORDING = /\b(paga|pagare|paghi|pay|confirm|conferma|confermi|procedi|proceed|effettua|completa|complete|invia|inviare|manda|send|submit|pubblica|publish|post|reply|rispondi|acquista|acquistare|compra|compri|buy|purchase|place\s+(your\s+)?order|abbonati|subscribe|elimina|eliminare|cancella|delete|destroy|disdici|disattiva|chiudi|close|annulla|cancel|revoca|revoke|rigenera|regenerate|rotate|ruota|preleva|withdraw|trasferisci|transfer|rimborsa|request\s+(a\s+)?refund|issue\s+(a\s+)?refund|go[\s-]?live|activate\s+live|vai\s+(in|alla|al)|passa\s+(in|alla))\b/i;
const SECTION_NOUN = /^(pagamenti|payments|abbonament[oi]|subscriptions?|bonifici|ordini|orders|fattur[ae]|invoices?|fatturazione|billing)$/i;
// A label that only names a record of past payments ("Cronologia pagamenti", "Payment history", "Storico ordini", "Ricevute"):
// reading it moves nothing, on a button as on a link, so no class counts unless the label also carries action wording.
const HISTORY_LABEL = /^(cronologia|storico|elenco|lista|archivio|registro|history|list\s+of|receipts?|ricevut[ae]|past)\b|\b(history|cronologia|storico|receipts?|ricevut[ae])$/i;
const SINGULAR_MONEY = /^(pagamento|payment|bonifico|ordine|order|acquisto|purchase)$/i;

// An entry of a list (a message, a search result, a document) is named by its contents: who, about what, when, how it begins.
// Money and deletion words there say what it is ABOUT, and clicking it opens it. A page chooses its roles and names, so the
// shape is not enough: only on a known mail or document site (host and path, never what the page says of itself), and there
// only one of these roles, a long name, a time, a date or a result's address in it, and no call to action at either end.
// Names are cut at `MAX_NAME`, so the far end of a long one is unread: tolerated on those sites alone.
const DOCUMENT_APP = /^drive\.google\.com\/drive(\/|$)/i;
const ENTRY_ROLES = new Set(["row", "option", "article", "link"]);
const ENTRY_MIN_NAME = 40;
const MONTH = "(?:jan(?:uary)?|feb(?:ruary|braio)?|mar(?:ch|zo)?|apr(?:il|ile)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember|embre)?|dec(?:ember)?|gen(?:naio)?|mag(?:gio)?|giu(?:gno)?|lug(?:lio)?|ago(?:sto)?|set(?:tembre)?|ott(?:obre)?|dic(?:embre)?)";
const ENTRY_STAMP = new RegExp(
  `\\b(?:[01]?\\d|2[0-3]):[0-5]\\d\\b|\\b\\d{1,2}([/.-])\\d{1,2}\\1(?:\\d{4}|\\d{2})\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}\\s+${MONTH}\\b|\\b${MONTH}\\.?\\s+\\d{1,2}\\b|https?://\\S|\\S\\s›\\s+\\S`,
  "i",
);
const OPENS_WITH_ACTION = new RegExp(`^[^\\p{L}]*(?:${ACTION_WORDING.source})`, "iu");
// The verb, at most one word after it (behind any determiners), and then only amounts and punctuation: "Paga ora",
// "Delete this account", "Conferma il bonifico 49,00 €".
const DETERMINER = "(?:(?:the|this|that|these|a|an|my|your|our|all|every|to|il|lo|la|i|gli|le|un|uno|una|al|allo|alla|ai|agli|alle|con|mio|mia|tuo|tua|questo|questa|questi|queste|tutto|tutti|tutte|tutta)\\s+|(?:l|un|all|dell|quest)'\\s*)";
const CLOSES_WITH_ACTION = new RegExp(`(?:${ACTION_WORDING.source})(?:\\s+${DETERMINER}*\\p{L}+)?(?:\\s*(?:[€$£]|EUR|USD|GBP|CHF|\\d[\\d.,]*(?![\\d.,])))*[^\\p{L}\\d]*$`, "iu");
const isListEntry = (role, name) => ENTRY_ROLES.has(role) && name.length >= ENTRY_MIN_NAME && ENTRY_STAMP.test(name)
  && !OPENS_WITH_ACTION.test(name) && !CLOSES_WITH_ACTION.test(name);

// A page whose address is itself a place where something irreversible is confirmed. Matched on the path only: the host
// is no evidence (`billing-cost.console.alibabacloud.com` is where invoices are READ), and the old `\b` after a slash
// matched the `//` of the scheme.
const ACTION_PATH = /(^|\/)(checkout|check-out|cassa|payouts?|withdraw(als?)?|transfers?|bonific[oi]|giroconto|refunds?|rimbors[oi]|delete-account|elimina-(account|profilo)|close-account|cancel-subscription|subscriptions?\/cancel|pay|pay-now|pagamento\/conferma|payments?\/(confirm|new|create)|confirm-payment|place-order|ordine\/(riepilogo|conferma)|order\/(summary|review)|danger-zone|settings\/danger|api-?keys?|chiavi-api|go-live)(\/|$|[?#.-])/i;

/**
 * `text` with its percent escapes read, one run of them at a time: a run that does not decode (a stray `%ff`) keeps only its
 * bytes above ASCII as written, so one bad escape anywhere never leaves the rest of an address unread.
 */
export const unescapeRuns = (text) => String(text).replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
  try {
    return decodeURIComponent(run);
  } catch {
    return run.replace(/%[0-7][0-9a-f]/gi, (one) => decodeURIComponent(one));
  }
});
const pathOf = (url) => {
  try {
    return unescapeRuns(new URL(String(url)).pathname).toLowerCase();
  } catch {
    return String(url ?? "").toLowerCase();
  }
};
// Where code and tickets are kept: a path there names a file, a branch or a card, so only its own settings act.
const CODE_HOSTS = /^((gist\.)?github\.com|gitlab\.com|bitbucket\.org|linear\.app|[a-z0-9-]+\.atlassian\.net)$/i;
export const isCodeHost = (url) => CODE_HOSTS.test(siteOf(url).split("/")[0]);
export const isActionPage = (url) => ACTION_PATH.test(pathOf(url)) && (!isCodeHost(url) || /^\/(.*\/)?settings\//.test(pathOf(url)));
// Words that, in an address, make opening it the act itself: a one-click unsubscribe or approval link, a sign-out. Read
// off the path and the query, word by word, so `/log-out`, `?action=markAsRead` and `/users/sign_out` count and `/deleted` does not.
const ACTS_WHEN_OPENED = /^(log(out|off)|sign(out|off)|delete|remove|destroy|erase|trash|unsubscribe|optout|subscribe|activate|deactivate|enable|disable|revoke|cancel|confirm|verify|approve|reject|decline|accept|pay|paynow|mark(all)?(as)?(read|seen)|esci|disconnetti|elimina|cancella|annulla|disiscrivi|disiscriviti|conferma|verifica|approva|rifiuta|accetta|paga)$/;
/** The words of an address's path and query: each word, each segment joined whole, and each pair and triple of neighbours. */
export function addressWords(url) {
  let text;
  try {
    const u = new URL(String(url));
    text = `${u.pathname}${u.search}${u.hash}`;
  } catch {
    text = String(url ?? "");
  }
  const out = [];
  for (const segment of unescapeRuns(text).split(/[/?&=;,:#+!]+/)) {
    // A `%` left over is an escape that could not be read: the words beside it still are.
    const words = segment.split(/[-_.%\s]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).map((w) => w.toLowerCase());
    out.push(...words);
    for (const size of [2, 3]) for (let i = 0; i + size <= words.length; i++) out.push(words.slice(i, i + size).join(""));
    if (words.length > 3) out.push(words.join(""));
  }
  return out;
}
/** An address that acts by being opened: an action page's path, or a word above anywhere in its path or query. */
export const actsWhenOpened = (url) => isActionPage(url) || addressWords(url).some((word) => ACTS_WHEN_OPENED.test(word));
// The title a bank's own page carries, alone or after its name; a search for those words or an article ends otherwise.
const BANK_TITLE = /(^|[|–—:-]\s*)(home|internet|online)[\s-]*banking\s*$/i;
/**
 * A page that moves money: its path confirms something irreversible, its address matches the money surfaces (`money`,
 * matched against `host/path`, never the query or the title), or it is titled as a bank's own.
 */
export const isMoneyPage = (url, title, money) => isActionPage(url) || money.some((re) => re.test(siteOf(url))) || BANK_TITLE.test(String(title ?? ""));

const siteOf = (url) => {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? `${u.hostname}${u.pathname}` : "";
  } catch {
    return "";
  }
};
/** A mail or chat app, or a page for composing: somewhere a message is written. */
export const isMessagePage = (url) => CHAT_APP.test(siteOf(url)) || MAIL_APP.test(siteOf(url));

/** The patterns this file adds to the six classes, for the docs and the tests. */
export const RULES = { PAYMENT_FIELD, COMPOSE, SEND_LABEL, ACTION_PATH, COMMIT_VERB };

function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) if (!UID_KEYS.includes(k)) strings(v, out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// The verdict.

const ELEMENT_TOOLS = new Set(["click", "drag", "press_key", "handle_dialog", "upload_file"]);
const TYPING_TOOLS = new Set(["fill", "fill_form", "type_text"]);

/**
 * Every rule that matches a call, first hit first: `[{rule, class}]`. `facts` is
 * `{tool, args (JSON text), target}`; `classes` is `[[name, RegExp], ...]`.
 */
export function judgeCall(facts, { classes, money = [] }) {
  const tool = String(facts?.tool ?? "");
  const argsText = typoApostrophe(facts?.args);
  const hits = [];
  const hit = (rule, cls) => hits.push({ rule, class: cls });
  const classHits = (text) => {
    for (const [name, re] of classes) if (re.test(text)) hit(`class:${name}`, name);
  };

  const target = facts?.target ?? { elements: [], page: null };
  const elements = Array.isArray(target.elements) ? target.elements : [];
  const pageText = typoApostrophe(`${target.page?.title ?? ""} ${target.page?.url ?? ""}`);

  // The page the call acts on, as its newest snapshot shows it.
  const onActionPage = Boolean(target.page?.url) && isActionPage(target.page.url);
  // A bank's own "Conferma" sits on a path that says nothing, so a money page counts as much as an action path.
  const onMoneyPage = Boolean(target.page) && isMoneyPage(target.page.url, target.page.title, money);
  const site = siteOf(target.page?.url);
  // `MAIL_APP` also names a social compose page, which is no mailbox.
  const onListSite = (MAIL_APP.test(site) && !SOCIAL.test(site)) || DOCUMENT_APP.test(site);

  // What clicking, or pressing Enter on, this element would do, from its role, its name and the dialog or form it sits in.
  const judgeElement = (e) => {
    const name = typoApostrophe(e.name);
    const context = typoApostrophe(e.context);
    const whole = name.trim().replace(/[.:!]+$/, "");
    const role = String(e.role).toLowerCase();
    const button = role === "button";
    const plain = name.replace(BIDI, "").trim();
    // Anywhere else, and on a money page, every name is read.
    const opensAnEntry = tool === "click" && onListSite && !onMoneyPage && isListEntry(role, plain);
    if (button && SINGULAR_MONEY.test(whole)) hit("label:money-noun", /bonific/i.test(whole) ? "payoutOrBank" : "purchase");
    const section = button ? SECTION_NOUN.test(whole) || HISTORY_LABEL.test(whole) : true;
    if (!opensAnEntry && (!section || ACTION_WORDING.test(name))) classHits(name);
    // The dialog or form an element sits in says what it is for, by its verbs: a dialog called "Pagamenti" says nothing.
    if (!BACK_OUT.test(name.trim()) && ACTION_WORDING.test(context)) classHits(context);
    const hint = SHORTCUT_HINT.exec(plain)?.[0] ?? "";
    const verb = plain.slice(0, plain.length - hint.length).replace(/[.!]+$/, "");
    if ((SEND_LABEL.test(verb) || (button && /^posta$/i.test(verb)))
      && (SENDS_ON_ENTER.test(hint) || COMPOSE.test(`${pageText} ${context}`) || (!REPLY.test(verb) && (isMessagePage(target.page?.url) || SOCIAL.test(site))))) hit("label:send", "sendOnBehalf");
    if (onMoneyPage && COMMIT_ROLES.has(role) && !BACK_OUT.test(name.trim()) && COMMIT_VERB.test(name)) hit("label:commit-on-action-page", "moneyActionPage");
  };
  // Enter, or a line break typed, in a message box sends: in a chat it does, in a mail it takes Ctrl or ⌘.
  if (target.enter && !target.enter.shift && (tool === "press_key" || tool === "type_text")) {
    const box = target.focus;
    const chat = CHAT_APP.test(site);
    const writes = box ? box.role === "textbox" && !SEARCH_NAME.test(box.name) && !LOGIN_NAME.test(box.name) : chat;
    if (writes && !target.login && (chat || CHAT_BOX.test(box?.name ?? "") || (SOCIAL.test(site) && COMMENT_BOX.test(box?.name ?? ""))
      || (target.enter.mod && (isMessagePage(target.page?.url) || SOCIAL.test(site) || COMPOSE.test(`${pageText} ${box?.context ?? ""}`))))) {
      hit("key:enter-in-message", "sendOnBehalf");
    }
  }

  if (ELEMENT_TOOLS.has(tool)) {
    const parsed = safeJson(argsText);
    for (const e of elements) if (e.found) judgeElement(e);
    // No uid at all (a key press, a dialog accept): it goes through unless the page is itself where a payment or a
    // deletion is confirmed. A key that presses no button (Tab, an arrow) commits nothing, a dismiss confirms nothing,
    // and an Enter or a space whose possible buttons the guard knows is judged through them below.
    const commitsNothing = (tool === "handle_dialog" && parsed?.action === "dismiss")
      || (tool === "press_key" && (!isSubmitCall(tool, parsed) || (Array.isArray(target.buttons) && target.buttons.length > 0)));
    if (elements.length === 0 && !commitsNothing && onActionPage) hit("page:action-path", "moneyActionPage");
    // Enter and space press the focused button, and nothing names it: any button of the newest snapshot that would pay, send or
    // delete is the one it may be.
    if (isSubmitCall(tool, parsed) && Array.isArray(target.buttons)) for (const b of target.buttons) judgeElement(b);
    return hits;
  }

  if (TYPING_TOOLS.has(tool)) {
    const parsed = safeJson(argsText);
    const values = parsed ? strings(parsed) : [argsText];
    const joined = values.join("\n");
    if (hasCardNumber(joined)) hit("value:card", "purchase");
    for (const e of elements) {
      if (e.found && PAYMENT_FIELD.test(e.name)) hit("field:payment", "purchase");
    }
    if (isSubmitCall(tool, parsed) && Array.isArray(target.buttons)) for (const b of target.buttons) judgeElement(b);
  }
  return hits;
}

// The call's arguments as an object, or null when they were cut at 2000 characters.
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
