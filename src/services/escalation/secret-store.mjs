// A password the person types OUTSIDE the chat (in the head's question card, which posts it
// here through the head's own route), held here until the browser path fills it.
//
// Vera needs to log into a client portal and must not be handed the password: whatever
// it reads goes into the transcript, the provider's logs and its memory. So the value travels
// the person's app -> the head's route -> this process -> the page, and the model only ever holds a request
// id and a status. This file is the whole life of one request, with nothing but a clock and an audit sink
// injected:
//
//   pending    the request exists, the person has not answered;
//   submitted  the person typed the value; it is held here, in memory, until claimed or expired;
//   filled     the value was released to the browser path once, and dropped;
//   cancelled / expired / refused  nothing was released, and any value was dropped.
//
// The stored value is a Buffer in the entry below, zeroed on every drop. It is never written to a
// file, never put in a log line or an error message, never in `/health` (`report()` counts) and
// never in the decision log (a row says a secret was supplied and how long it was). That is the
// claim, and no more: a JavaScript string cannot be zeroed, so the copies made on the way (the
// request body chunks and the string parsed out of them, the claim's string, the JSON response
// to the shim) live until the garbage collector takes them, and a core dump of this process
// during those few minutes would hold the value (docs/develop/servers/browser.md).
//
// The request is bound, at creation, to the page ORIGIN (scheme, host, port) the field was on, to
// the browser profile (the CDP port, from which the service knows the profile's name), to the run
// that asked and to a CLAIM KEY the asking shim generated and kept in its own memory: only the
// key's hash is stored here. `status` and `claim` need all four, so neither the model (which
// knows the request id and can reach this port with a same-origin fetch from a page it drives)
// nor any other local caller can have the value released to it. A claim whose current origin
// differs from the pinned one is refused and the value is dropped with it: a page that moved to
// another site must never receive a password typed for the first.
import { randomUUID } from "node:crypto";
import { tokenHash, tokenMatches } from "./handoff-link.mjs";

export const SECRET_STATUS = {
  PENDING: "pending",
  // (no `opened`: there is no link to open any more, the person answers in the head's question card)
  SUBMITTED: "submitted",
  FILLED: "filled",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
  REFUSED: "refused",
};
const LIVE = new Set([SECRET_STATUS.PENDING]);
const ASKERS = ["person", "worker"];
const MAX_VALUE_CHARS = 1024;
// The egress filter looks for the value in what the model is shown; one shorter than this would match
// half of every page (and a person who typed "Sign" would find the login page withheld from the model),
// so a password this short is refused at the form. A PIN is for the screen handoff.
const MIN_VALUE_CHARS = 8;
const NONCE = /^[0-9a-f]{32}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const KEY_CHARS = /^[A-Za-z0-9_-]{32,128}$/;

/** The origin when it is one a password may be typed for: https, or, only when `loopback` is on
 * (tests, a local app), http on a loopback host. Anything else (a file, a data URL, an opaque
 * `null`, plain http to a real host, an origin with a path or credentials in it) is null:
 * refused, never normalised into one. */
export function allowedOrigin(origin, { loopback = false } = {}) {
  if (typeof origin !== "string") return null;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if (u.origin !== origin) return null;
  if (u.protocol === "https:") return u.origin;
  if (loopback && u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) return u.origin;
  return null;
}

// The model chooses these strings; they are shown to the person next to what the service knows,
// and never in a log row. Control and format characters (bidi overrides, zero-width joiners) and
// line breaks are dropped so a label cannot lay out a fake second line or reorder the text around
// it in a phone notification.
function clean(text, max) {
  return String(text ?? "")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * @param {object} deps
 * @param {{ append: (row: object) => string }} deps.audit - the decision log; `append` throws when the row was not written
 * @param {() => number} [deps.now]
 * @param {number} [deps.requestTtlMs] - how long the person has to submit
 * @param {number} [deps.valueTtlMs] - how long a submitted value waits to be claimed
 * @param {number} [deps.keepMs] - how long a finished entry still answers a status query
 * @param {boolean} [deps.allowLoopback] - accept http on a loopback host (off in production)
 * @param {number} [deps.maxAsks] - how many requests one browser profile may make per `askWindowMs`
 * @param {{ hold: (a: {profile: string, key: string, kind: "secret", ttlMs: number}) => unknown, release: (a: {profile: string, key: string}) => unknown }} [deps.holds] - tells the browser broker that the profile has a password asked for or held (the fact and its expiry, never the value), so it is not stopped under it
 * @param {(line: string) => void} [deps.log]
 */
export function createSecretStore({
  audit,
  now = Date.now,
  requestTtlMs = Number(process.env.SECRET_REQUEST_TTL_MS ?? 10 * 60 * 1000),
  valueTtlMs = Number(process.env.SECRET_VALUE_TTL_MS ?? 5 * 60 * 1000),
  keepMs = 10 * 60 * 1000,
  allowLoopback = process.env.SECRET_ALLOW_LOOPBACK === "1",
  maxAsks = Number(process.env.SECRET_MAX_ASKS ?? 3),
  askWindowMs = 10 * 60 * 1000,
  maxLive = 10,
  maxLivePerProfile = 3,
  holds = { hold: () => {}, release: () => {} },
  log = () => {},
}) {
  const entries = new Map();
  const listeners = new Map();
  const waiters = new Map();
  const asks = new Map(); // cdpPort -> timestamps of the requests that reached the person

  const wipe = (e) => {
    if (e.value) e.value.fill(0);
    e.value = null;
  };

  function settle(e, status) {
    e.status = status;
    e.settledAt = now();
    wipe(e);
    holds.release({ profile: e.profile, key: e.id });
    for (const fn of listeners.get(e.id) ?? []) {
      try {
        fn(status);
      } catch (err) {
        log(`secret request ${e.id.slice(0, 8)}: listener failed (${err.name})`);
      }
    }
    listeners.delete(e.id);
    for (const wake of waiters.get(e.id) ?? []) wake();
    waiters.delete(e.id);
  }

  // Not an action, so a write failure here costs the record only.
  // Every row names its request by the first eight characters of its id (what a log line already carries),
  // so a supplied, a released and a dropped row of the same request can be paired when one field was asked
  // for twice.
  function note(e, tool, verdict, text, cls = "secret") {
    try {
      return audit.append({
        event: "secret", tool, verdict, class: cls, note: `${text} (request ${e.id.slice(0, 8)})`,
        args: { uid: e.uid }, pages: [{ url: e.origin }], initiator: e.initiator, runId: e.runId,
      });
    } catch (err) {
      log(`secret request ${e.id.slice(0, 8)}: decision log write failed (${err.message})`);
      return null;
    }
  }

  function sweep() {
    const t = now();
    for (const e of entries.values()) {
      if (e.status === SECRET_STATUS.SUBMITTED && t > e.valueExpiresAt) {
        settle(e, SECRET_STATUS.EXPIRED);
        note(e, "request_secret", "refused", "secret expired unused");
      } else if (LIVE.has(e.status) && t > e.expiresAt) {
        settle(e, SECRET_STATUS.EXPIRED);
        note(e, "request_secret", "refused", "request expired, nothing supplied");
      }
      if (!LIVE.has(e.status) && e.status !== SECRET_STATUS.SUBMITTED && t > e.expiresAt + keepMs) {
        entries.delete(e.id);
        listeners.delete(e.id);
        waiters.delete(e.id);
      }
    }
  }

  // The asking shim's binding: profile, run and the claim key only it holds. A wrong key is
  // indistinguishable from an unknown request, so the answer is no oracle for a guessed id.
  const bound = (e, binding) =>
    Boolean(e)
    && e.cdpPort === Number(binding?.cdpPort)
    && e.runId === (binding?.runId ? String(binding.runId).slice(0, 80) : null)
    && typeof binding?.claimKey === "string"
    && KEY_CHARS.test(binding.claimKey)
    && tokenMatches(e.claimKeyHash, binding.claimKey);

  function create({ origin, nonce, fieldType, label, reason, title, profile, cdpPort, uid, initiator, runId, claimKey, userId }) {
    sweep();
    const refuse = (code, why) => {
      try {
        audit.append({ event: "call", tool: "request_secret", verdict: "refused", class: "secretRequest", note: why, args: { uid }, pages: origin ? [{ url: String(origin).slice(0, 200) }] : [], initiator, runId });
      } catch (err) {
        log(`request_secret: decision log write failed for a refusal (${err.message})`);
      }
      return { ok: false, code, reason: why };
    };
    const pinned = allowedOrigin(origin, { loopback: allowLoopback });
    if (!pinned) return refuse("originNotAllowed", `a password is only requested for an https page${allowLoopback ? " (or http on localhost)" : ""}, and this page's origin is not one`);
    if (fieldType !== "password") return refuse("notAPasswordField", "only a password field can be filled from outside the chat: a text field's value shows in a page snapshot");
    if (!NONCE.test(String(nonce))) return refuse("badRequest", "the field reference is malformed");
    if (!ASKERS.includes(initiator)) return refuse("initiatorNotAllowed", "only a person's conversation or a dispatched worker may ask for a password, never a scheduled, memory or unidentified run");
    if (!profile) return refuse("unknownProfile", "the browser profile could not be identified");
    if (typeof userId !== "string" || !userId) return refuse("unknownProfile", "nobody is known to own this browser profile, so nobody can be asked for its password");
    if (!Number.isInteger(cdpPort)) return refuse("badRequest", "no browser profile was named");
    if (typeof claimKey !== "string" || !KEY_CHARS.test(claimKey)) return refuse("badRequest", "the request carries no claim key");
    const text = { label: clean(label, 80), reason: clean(reason, 200), title: clean(title, 100) };
    if (!text.label) return refuse("badRequest", "a label naming the credential is required");

    // A model that loops on request_secret must not be able to ring his phone without end: the
    // replaced ask below is cancelled, but it still counts here.
    const t0 = now();
    const recent = (asks.get(cdpPort) ?? []).filter((at) => t0 - at < askWindowMs);
    if (recent.length >= maxAsks) {
      asks.set(cdpPort, recent);
      return refuse("tooManyAsks", `this browser profile already asked ${recent.length} times in the last ${Math.round(askWindowMs / 60000)} minutes; wait, or tell the person you need the password`);
    }
    // The same field asked for again replaces the earlier ask: one question on his phone per field.
    for (const e of entries.values()) {
      if (LIVE.has(e.status) && e.cdpPort === cdpPort && e.origin === pinned && e.uid === uid) settle(e, SECRET_STATUS.CANCELLED);
    }
    const live = [...entries.values()].filter((e) => LIVE.has(e.status) || e.status === SECRET_STATUS.SUBMITTED);
    if (live.length >= maxLive) return refuse("tooMany", "too many password requests are open on this box");
    if (live.filter((e) => e.cdpPort === cdpPort).length >= maxLivePerProfile) return refuse("tooMany", "this browser profile already has its share of password requests open");

    const id = randomUUID();
    const t = now();
    const e = {
      id, claimKeyHash: tokenHash(claimKey), gateId: null, userId, origin: pinned, nonce, uid: typeof uid === "string" ? uid.slice(0, 40) : null,
      ...text, profile, cdpPort, initiator, runId: runId ? String(runId).slice(0, 80) : null,
      status: SECRET_STATUS.PENDING, createdAt: t, expiresAt: t + requestTtlMs, valueExpiresAt: null, value: null, length: 0,
    };
    // Audit before act: with no row there is no request.
    try {
      audit.append({ event: "call", tool: "request_secret", verdict: "allowed", class: "secretRequest", note: `asked the person, ${profile} profile (request ${id.slice(0, 8)})`, args: { uid: e.uid }, pages: [{ url: pinned }], initiator, runId: e.runId });
    } catch (err) {
      log(`request_secret: decision log write failed (${err.message}), refusing`);
      return { ok: false, code: "auditUnavailable", reason: "the decision log could not be written, and nothing runs that cannot be recorded" };
    }
    entries.set(id, e);
    holds.hold({ profile, key: id, kind: "secret", ttlMs: requestTtlMs });
    asks.set(cdpPort, [...recent, t]);
    return { ok: true, id, expiresAt: e.expiresAt };
  }

  /**
   * The value the person typed in the head's question card, for the request announced under `id` (the head route
   * has already proved who is asking and that the request is theirs). The value is checked, audited and held
   * exactly as before; only the way it arrives changed.
   */
  function submit(id, value) {
    sweep();
    const e = entries.get(id);
    if (!e) return { ok: false, code: "closed" };
    if (e.status !== SECRET_STATUS.PENDING) return { ok: false, code: e.status === SECRET_STATUS.SUBMITTED || e.status === SECRET_STATUS.FILLED ? "alreadySubmitted" : "closed" };
    if (typeof value !== "string") return { ok: false, code: "badValue" };
    const chars = [...value].length;
    if (chars < MIN_VALUE_CHARS || chars > MAX_VALUE_CHARS || /[\r\n\0]/.test(value)) return { ok: false, code: "badValue" };
    const buf = Buffer.from(value, "utf8");
    // The row says that a secret was supplied and how long it was. Written before the value is
    // kept: with no row there is nothing held.
    try {
      audit.append({ event: "secret", tool: "request_secret", verdict: "approved", class: "secret", note: `secret supplied, length ${chars} (request ${e.id.slice(0, 8)})`, args: { uid: e.uid }, pages: [{ url: e.origin }], initiator: e.initiator, runId: e.runId });
    } catch (err) {
      buf.fill(0);
      log(`secret request ${e.id.slice(0, 8)}: decision log write failed (${err.message}), value not kept`);
      return { ok: false, code: "auditUnavailable" };
    }
    e.value = buf;
    e.length = chars;
    e.valueExpiresAt = now() + valueTtlMs;
    e.status = SECRET_STATUS.SUBMITTED;
    holds.hold({ profile: e.profile, key: e.id, kind: "secret", ttlMs: valueTtlMs });
    e.settledAt = now();
    for (const fn of listeners.get(e.id) ?? []) fn(e.status);
    for (const wake of waiters.get(e.id) ?? []) wake();
    waiters.delete(e.id);
    return { ok: true, length: chars };
  }

  /** The person declined from the form, or the caller cancels for a reason of its own. */
  function cancel(id, why) {
    const e = entries.get(id);
    if (!e || !LIVE.has(e.status)) return false;
    settle(e, SECRET_STATUS.CANCELLED);
    note(e, "request_secret", "declined", why, "secretRequest");
    return true;
  }


  const asked = (id, binding) => {
    sweep();
    const e = entries.get(id);
    return bound(e, binding) ? e : null;
  };

  /** The requests waiting for this account id. */
  function waitingFor(userId) {
    sweep();
    return [...entries.values()].filter((e) => e.userId === userId && LIVE.has(e.status));
  }

  /** Cancels every request waiting for this account id (a person being erased); how many. */
  function cancelFor(userId) {
    const theirs = waitingFor(userId);
    for (const e of theirs) cancel(e.id, "the person was erased");
    return theirs.length;
  }

  /** What the asking shim is told: a status and the facts it pinned, never the value or the link. */
  function status(id, binding) {
    const e = asked(id, binding);
    if (!e) return { ok: false, code: "unknownRequest", reason: "no such password request for this browser and run" };
    return { ok: true, status: e.status, nonce: e.nonce, origin: e.origin, profile: e.profile, expiresAt: e.expiresAt };
  }

  /** Resolves when the request leaves pending/opened, or after `ms`. */
  function wait(id, binding, ms) {
    const e = asked(id, binding);
    if (!e || !LIVE.has(e.status) || !(ms > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const set = waiters.get(id);
        if (set) set.delete(wake);
        resolve();
      }, ms);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      if (!waiters.has(id)) waiters.set(id, new Set());
      waiters.get(id).add(wake);
    });
  }

  /**
   * Releases the value, once, to the browser path. `currentOrigin` is what the page reports now
   * and `fieldOk` whether the pinned element still resolves to an editable password input there.
   * Every refusal drops the value with it: a password that could not be placed where it was typed
   * for is not kept for a later try, the person is asked again.
   */
  function claim({ id, cdpPort, runId, claimKey, currentOrigin, fieldOk }) {
    const e = asked(id, { cdpPort, runId, claimKey });
    if (!e) return { ok: false, code: "unknownRequest", reason: "no such password request for this browser and run" };
    if (e.status !== SECRET_STATUS.SUBMITTED) {
      const why = {
        [SECRET_STATUS.PENDING]: "the person has not answered yet",
        [SECRET_STATUS.FILLED]: "this password was already filled once and is gone; ask again if it is needed again",
        [SECRET_STATUS.CANCELLED]: "the request was cancelled",
        [SECRET_STATUS.EXPIRED]: "the request expired before the password was filled",
        [SECRET_STATUS.REFUSED]: "the request was refused and its password dropped",
      }[e.status];
      return { ok: false, code: e.status, reason: why };
    }
    if (currentOrigin !== e.origin) {
      settle(e, SECRET_STATUS.REFUSED);
      // Where the page went, as a host (never a path or a query: the address can carry anything).
      let went = "somewhere that is not a web page";
      try {
        went = new URL(currentOrigin).host || went;
      } catch {
        // an origin that does not parse is reported as such
      }
      note(e, "fill_secret", "refused", `page origin changed to ${went.slice(0, 80)}, secret dropped`);
      return { ok: false, code: "originChanged", reason: `the page is no longer on ${e.origin} (it reports ${allowedOrigin(currentOrigin, { loopback: allowLoopback }) ?? "an origin that is not a web page"}); the password was dropped` };
    }
    if (fieldOk !== true) {
      settle(e, SECRET_STATUS.REFUSED);
      note(e, "fill_secret", "refused", "field no longer resolves to a password input, secret dropped");
      return { ok: false, code: "fieldGone", reason: "the password field is no longer on the page as an editable password input (it was removed, the page reloaded, or another tab is selected); the password was dropped" };
    }
    // The row first: with no record the value is not released.
    let row;
    try {
      row = audit.append({ event: "secret", tool: "fill_secret", verdict: "approved", class: "secret", note: `secret released to the browser, length ${e.length} (request ${e.id.slice(0, 8)})`, args: { uid: e.uid }, pages: [{ url: e.origin }], initiator: e.initiator, runId: e.runId });
    } catch (err) {
      log(`secret request ${e.id.slice(0, 8)}: decision log write failed (${err.message}), value dropped`);
      settle(e, SECRET_STATUS.REFUSED);
      return { ok: false, code: "auditUnavailable", reason: "the decision log could not be written, and nothing runs that cannot be recorded; the password was dropped" };
    }
    const value = e.value.toString("utf8");
    const length = e.length;
    settle(e, SECRET_STATUS.FILLED);
    return { ok: true, value, length, origin: e.origin, nonce: e.nonce, rowId: row };
  }

  /** Counts only: this is what `/health` serves. */
  function report() {
    sweep();
    const counts = {};
    for (const e of entries.values()) counts[e.status] = (counts[e.status] ?? 0) + 1;
    return counts;
  }

  /** Called when the status changes; used to close the phone notification. */
  function onChange(id, fn) {
    if (!listeners.has(id)) listeners.set(id, new Set());
    listeners.get(id).add(fn);
  }

  /** What the question card may show: facts the service holds (the site and profile it pinned), then the model's words
   * (marked as its own by the card). `userId` is whom the request is for, for the head route's ownership check. */
  const describe = (id) => {
    const e = entries.get(id);
    return e ? { id: e.id, gateId: e.gateId, userId: e.userId, status: e.status, origin: e.origin, host: new URL(e.origin).host, profile: e.profile, label: e.label, reason: e.reason, title: e.title, createdAt: e.createdAt, expiresAt: e.expiresAt, settledAt: e.settledAt ?? null, initiator: e.initiator } : null;
  };

  /** Names the gate the request was announced under, so the head's card and its answer find the request by it. */
  function bindGate(id, gateId) {
    const e = entries.get(id);
    if (e && !e.gateId) e.gateId = gateId;
  }

  /** The request announced under this gate, as `describe` shows it, or null. */
  function byGate(gateId) {
    sweep();
    for (const e of entries.values()) if (e.gateId === gateId) return describe(e.id);
    return null;
  }

  /** Every request this process still remembers (open ones and recently closed ones), as `describe` shows them. */
  function list() {
    sweep();
    return [...entries.values()].filter((e) => e.gateId).map((e) => describe(e.id));
  }

  /**
   * What the broker was told pins a profile and has not been released: a request waiting for the person (until it expires) and a submitted value waiting to be claimed
   * (until it lapses). The broker keeps holds in memory only, so the service says them again on a timer. No value, nothing but the fact and its time left.
   * @returns {{ profile: string, key: string, kind: "secret", ttlMs: number }[]}
   */
  function openHolds() {
    const t = now();
    const out = [];
    for (const e of entries.values()) {
      const until = e.status === SECRET_STATUS.PENDING ? e.expiresAt : e.status === SECRET_STATUS.SUBMITTED ? e.valueExpiresAt : 0;
      if (until > t) out.push({ profile: e.profile, key: e.id, kind: "secret", ttlMs: until - t });
    }
    return out;
  }

  return { create, bindGate, openHolds, byGate, list, submit, cancel, cancelFor, waitingFor, status, wait, claim, report, sweep, onChange, describe, MAX_VALUE_CHARS, MIN_VALUE_CHARS };
}
