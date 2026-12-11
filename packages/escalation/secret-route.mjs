// LOR-522: the decisions behind `POST /browser-gate/secret/{request,status,claim}`, lifted out of
// `server.mjs` the way `browser-gate-route.mjs` is, so they can be driven without an HTTP
// listener, a gate or a phone.
//
// The browser shim (`browser-guard/mcp-shim.mjs`, inside the LibreChat container) is the only
// caller. It posts facts it read from the page; this answers with a request id and a status, and
// with the value exactly once, on `claim`, to the same shim that asked.
//
// LOR-672: the person answers in the head. A request is announced as a gate of `kind: "password"` (whose push
// opens the browser panel on it, `gate-delivery.mjs`), and the head's own route (`head-ask-route.mjs`) reads the
// request's facts and posts the typed value back by the gate's id. No response to the shim carries anything the
// person's answer could be forged from, and no link exists: the model never holds a credential that opens a form.
import { chatStrings } from "@assistant/core/chat-strings.mjs";

const ID = /^[0-9a-f-]{36}$/;
const MAX_WAIT_MS = 55_000;
// The gate's question is read on a lock screen and in the card, where an address or an `@mention` the
// model smuggled in next to the real request would look like part of it: the model's label must not
// become a link or an emphasis, and it sits inside quotes the sentence writes. Brackets, parentheses,
// angle brackets, emphasis marks, backticks, backslashes, pipes and quotes go; so does anything a reader could
// take for an address: a scheme (`https://x`, `mailto:a@b`, `tel:`), a dotted host (`evil.example/login`), a
// `www.` word and an @mention. What is left reads as a plain word or two.
const markdownSafe = (text) =>
  String(text)
    .replace(/\b[a-z][a-z0-9+.-]*:\S+/gi, " ")
    .replace(/(^|\s)@\S*/g, " ")
    .replace(/\S+@\S+/g, " ")
    .replace(/\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+\S*/gu, " ")
    .replace(/[\[\]()<>*_`\\|#~"\u201c\u201d]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const safeRun = (r) => (typeof r === "string" && r ? r.slice(0, 80) : null);
const SETTLED = new Set(["submitted", "filled", "cancelled", "expired", "refused"]);

/**
 * @param {object} deps
 * @param {ReturnType<import("./secret-store.mjs").createSecretStore>} deps.store
 * @param {(port: number) => Promise<string|null>} deps.profileForPort
 * @param {(profile: string) => Promise<{ok: boolean, userId?: string, reason?: string}>|{ok: boolean, userId?: string, reason?: string}} deps.recipientOf - whose the profile is (`profile-recipient.mjs`)
 * @param {{ create: Function, resolve: Function }} deps.notifier - the gate the push is made from (`secret-notify.mjs`)
 * @param {() => string} [deps.locale]
 * @param {(line: string) => void} [deps.log]
 */
export function createSecretRoute({ store, profileForPort, recipientOf, notifier, locale = () => "en", log = () => {} }) {
  // Once the request settles (answered, cancelled in the head, expired) its gate is closed so it does not sit
  // pending in the store.
  function watch(id, made) {
    store.onChange(id, (status) => {
      if (!SETTLED.has(status)) return;
      notifier.resolve({ ...made, text: status }).catch((err) => log(`secret request ${id.slice(0, 8)}: could not close the gate (${err.name})`));
    });
  }

  async function request(payload) {
    const cdpPort = Number(payload?.cdpPort);
    if (!Number.isInteger(cdpPort)) return { ok: false, code: "badRequest", reason: "no browser profile was named" };
    const profile = await profileForPort(cdpPort).catch(() => null);
    // LOR-637: the password is asked of the person whose profile it is, and of nobody else.
    const to = profile ? await Promise.resolve(recipientOf(profile)).catch((err) => ({ ok: false, reason: err.message })) : { ok: true };
    if (!to.ok) return { ok: false, code: "noRecipient", reason: to.reason };
    const created = store.create({
      origin: payload?.origin, nonce: payload?.nonce, fieldType: payload?.fieldType, label: payload?.label, reason: payload?.reason,
      title: payload?.title, uid: payload?.uid, claimKey: payload?.claimKey, profile, cdpPort, initiator: payload?.initiator, runId: safeRun(payload?.runId),
      userId: to.userId,
    });
    if (!created.ok) return created;
    const info = store.describe(created.id);
    const strings = chatStrings(locale());
    let made;
    try {
      made = await notifier.create({
        question: strings.secretAsk(info.profile, info.host, markdownSafe(info.label) || "?"),
        ...(to.userId ? { userId: to.userId } : {}),
      });
    } catch (err) {
      store.cancel(created.id, "the question could not be created");
      return { ok: false, code: "notifyFailed", reason: `the person could not be reached (${err.message})` };
    }
    store.bindGate(created.id, made.gateId);
    watch(created.id, made);
    log(`secret request ${created.id.slice(0, 8)} for ${info.host} on ${info.profile}: asked the person`);
    return { ok: true, requestId: created.id, status: "pending", origin: info.origin, profile: info.profile, expiresAt: new Date(created.expiresAt).toISOString() };
  }

  async function status(payload) {
    const id = String(payload?.requestId ?? "");
    if (!ID.test(id)) return { ok: false, code: "unknownRequest", reason: "no such password request for this browser and run" };
    const binding = { cdpPort: Number(payload?.cdpPort), runId: safeRun(payload?.runId), claimKey: payload?.claimKey };
    const waitMs = Math.min(Math.max(Number(payload?.waitMs) || 0, 0), MAX_WAIT_MS);
    await store.wait(id, binding, waitMs);
    return store.status(id, binding);
  }

  function claim(payload) {
    const id = String(payload?.requestId ?? "");
    if (!ID.test(id)) return { ok: false, code: "unknownRequest", reason: "no such password request for this browser and run" };
    return store.claim({ id, cdpPort: Number(payload?.cdpPort), runId: safeRun(payload?.runId), claimKey: payload?.claimKey, currentOrigin: payload?.currentOrigin, fieldOk: payload?.fieldOk === true });
  }

  return { request, status, claim };
}
