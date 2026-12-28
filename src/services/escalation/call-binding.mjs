// An answer belongs to the call it was given for.
//
// The browser gate used to remember "yes" for ten minutes and nothing at all about "no", so a
// declined click came back reworded (a different label, an extra word, a second snapshot uid
// spelling) and was simply a new question on his phone. This keeps two small in-memory tables,
// the same lifetime as the approvals they replace (a restart of the escalation service forgets
// both, which is the safe direction for an approval and an annoyance for a decline):
//
//   - declines, keyed by an *equivalence hash* of the action: tool, the page it acts on and the
//     arguments after normalisation (snapshot prefix of a uid, noise arguments and tracking
//     parameters dropped). A decline blocks the same hash for a window, so rewording does not
//     buy a second gate; a later yes for the same class on the same site lifts it;
//   - approvals, one-shot and keyed by the same hash: his yes in the chat is for that call and no
//     other, and the first `decide` that matches it uses it up. Stored with the names of the rules
//     that matched the call he said yes to. An approval is not authority: it is re-checked
//     against the rules matching the call that comes back, and a call matched by a rule the yes
//     was not given under is a new question (OpenBot's rule: re-validate against policy at
//     execution, never trust a remembered yes).
//
// Nothing here talks to a network or a disk, so the tests drive it with a fake clock.
import { createHash } from "node:crypto";

// Words that carry no identity in a label, in the two languages the profiles use. Dropping them
// is what makes "delete the repo" and "Delete repo!" the same action. They are dropped from
// labels and ordinary values only, never from a script body, where `a`, `e` and `i` are variable
// names.
const STOPWORDS = new Set([
  "a", "an", "the", "of", "to", "and", "or", "my", "your", "this", "that", "it", "is", "please", "now",
  "il", "lo", "la", "gli", "le", "un", "uno", "una", "di", "del", "della", "dei", "mio", "mia", "questo", "questa", "per", "favore", "ora",
]);

// Arguments that tune how a tool runs and say nothing about what it acts on: a retry that flips
// one is the same action.
const NOISE_KEYS = new Set(["includeSnapshot", "dblClick", "timeout", "timeoutMs", "ignoreCache", "verbose", "pageSize", "pageIdx"]);
// Strings that are code: order and every token matter.
const SCRIPT_KEYS = new Set(["function", "script", "expression", "code", "initScript"]);
// Query parameters that a retry changes without changing the request.
const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|mc_eid$|_ga$)/i;

// Latin accents only: NFD splits `é` into `e` and U+0301, and only that range is dropped.
function stripAccents(s) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
}

function normaliseUrl(raw) {
  try {
    const u = new URL(raw);
    // The fragment never reaches a server. The query does, and `?to=b&amt=99999` is not
    // `?to=a&amt=1`, so it stays: sorted, minus the parameters only trackers write.
    const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a, x], [b, y]) => (a + x).localeCompare(b + y));
    const query = params.map(([k, v]) => `${k}=${v}`).join("&");
    return `url:${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
  } catch {
    return null;
  }
}

// Letters and digits of any script, with their combining marks (the marks that make `ば` differ
// from `は` are not accents), and a number stays one token: `1.5` is not `5.1`. A string with no
// letter or digit at all (`!!!`, `?`) keeps its punctuation, so it is not the same as an empty one.
function tokens(text) {
  const folded = String(text).toLowerCase().normalize("NFC");
  const words = stripAccents(folded).match(/[\p{L}\p{M}\p{N}]+(?:[.,][\p{N}]+)*/gu) ?? [];
  return words.length > 0 ? words : folded.trim() ? [`~${folded.trim()}`] : [];
}

// A free-text string reduced to the set of words that identify it: lowercase, accents gone,
// punctuation and word order ignored, stopwords dropped. Not a similarity measure: two strings
// either reduce to the same set or they are different actions. Letters of any script count.
export function normaliseText(text) {
  const words = tokens(text).filter((w) => !STOPWORDS.has(w));
  return `t:${[...new Set(words)].sort().join(" ")}`;
}

// The same for code: every token, in order.
function normaliseScript(text) {
  return `s:${tokens(text).join(" ")}`;
}

// A uid is "<snapshot>_<n>": the snapshot that first saw the element and its place among the new ones there. An element
// that stays keeps its whole uid, so an approval is for that uid. A form drawn again gives its new elements numbers that
// repeat the old ones' second half, which only a decline goes by: there the loose match is the safe side.
function normaliseUid(uid, exact) {
  return exact ? String(uid) : String(uid).replace(/^\d+_/, "");
}

function normaliseValue(v, key = "", exact = false) {
  if (typeof v === "string") {
    if (/uid$/i.test(key)) return `uid:${normaliseUid(v, exact)}`;
    if (SCRIPT_KEYS.has(key)) return normaliseScript(v);
    return /^https?:\/\//i.test(v.trim()) ? (normaliseUrl(v.trim()) ?? normaliseText(v)) : normaliseText(v);
  }
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => normaliseValue(x, key, exact));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .filter((k) => !NOISE_KEYS.has(k))
        .sort()
        .map((k) => [k, normaliseValue(v[k], k, exact)]),
    );
  }
  return String(v);
}

/**
 * The equivalence hash of a call: tool, where it acts and what it says, after normalisation.
 * `origin` is the page the call acts on (the same origin the approval key uses); a navigation
 * names its own target, so the page it starts from is not part of it. `exact` keeps each uid whole, for an approval.
 */
export function callHash({ tool, args, origin = "", exact = false } = {}) {
  const name = String(tool ?? "");
  // A navigation that names a URL is its own target; reload, back and forward carry none, so the
  // page they act on stays part of the hash or one decline would block them on every site.
  const navigates = (name === "navigate_page" || name === "new_page") && typeof args?.url === "string";
  const canonical = JSON.stringify([name, navigates ? "" : String(origin).toLowerCase(), normaliseValue(args ?? {}, "", exact)]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * @param {{ now?: () => number, declineMs?: number, approvalMs?: number }} [opts]
 */
export function createCallBinding({ now = Date.now, declineMs = 30 * 60 * 1000, approvalMs = 10 * 60 * 1000 } = {}) {
  const declines = new Map(); // hash -> { until, key, tool, class }
  const approvals = new Map(); // hash -> { until, key, rules }

  // Whether the one-shot approval for `hash` still covers a call matched by `currentRules`. An
  // approval is not authority: a call matched by any rule the yes was not given under (another
  // class in the same text, another money page open) is a different question, so the approval is
  // dropped. A call matched by fewer rules is covered.
  function check(hash, currentRules) {
    const a = approvals.get(hash);
    if (!a) return { valid: false, why: "none" };
    if (a.until <= now()) {
      approvals.delete(hash);
      return { valid: false, why: "expired" };
    }
    const added = [...currentRules].filter((r) => !a.rules.has(r));
    if (added.length > 0) {
      approvals.delete(hash);
      return { valid: false, why: "wider", added };
    }
    return { valid: true };
  }

  return {
    /** `info.key` is the class-at-origin key, so a later approval of it can lift the decline. */
    recordDecline(hash, info = {}) {
      declines.set(hash, { until: now() + declineMs, ...info });
    },
    /** The live decline for this hash, or null. */
    declined(hash) {
      const d = declines.get(hash);
      if (!d) return null;
      if (d.until <= now()) {
        declines.delete(hash);
        return null;
      }
      return d;
    },
    /**
     * Remembers a ONE-SHOT yes for exactly this call (`hash`), with the names of every rule that
     * matched it, given in the chat (`chat-decision`). It is not a standing approval for a class
     * on a site: the next call, even the same one, asks again. His yes is also his word that an
     * earlier no on this class and site (`info.key`) no longer holds, so its declines are lifted.
     * @param {string} hash
     * @param {{ key?: string, rules?: Iterable<string> }} [info]
     */
    recordApproval(hash, { key = null, rules = [] } = {}) {
      approvals.set(hash, { until: now() + approvalMs, key, rules: new Set(rules) });
      if (key) for (const [h, d] of declines) if (d.key === key) declines.delete(h);
    },
    /**
     * Whether a one-shot approval for `hash` exists, without using it.
     * @returns {{ valid: true } | { valid: false, why: "none" | "expired" | "wider", added?: string[] }}
     */
    approval: check,
    /** Same check; a valid approval is used up by it, so the first matching call is the only one. */
    consumeApproval(hash, currentRules) {
      const got = check(hash, currentRules);
      if (got.valid) approvals.delete(hash);
      return got;
    },
  };
}
