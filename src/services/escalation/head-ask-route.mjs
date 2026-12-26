// The questions the head answers in its own cards, for the signed-in person.
//
// A push opens the app on a question (`push-path.mjs`), and the card there reads and answers it through the head's
// tenant route (`api/server/routes/tenantAsks.js`), which calls THIS service with the key the head shares with it
// and the signed identity of the signed-in session (`server.mjs`). Three kinds of question are served here:
//
//   password   a request the browser shim made (`secret-route.mjs`): the card shows the site and the profile the
//              SERVICE pinned (never the page's or the model's word for it), takes one value and posts it here;
//              it goes into the secret store exactly as the phone form's value used to (`secret-store.mjs`), so
//              `fill_secret` is unchanged. The value is never logged, echoed, put in a gate, a run record or a push.
//   gate       a question in the gate store, asked with a form schema and answered `{ action, content }` (`shared/question.mjs`):
//              options to tap, or a line of text when it offered none. Answered once.
//
// What it refuses, and why:
//   - a question that is not the caller's: with several users a gate or a request belongs to the person it was
//     made for, and one that is not yours is "not found", never "forbidden" (`scope.mjs`);
//   - a password request that is not pending, and a value that is not 8 to 1024 characters on one line;
//   - an answer that does not fit the gate's schema (an option is one of the store's, never any text the browser sends);
//     `{ optionIndex }` and `{ text }`, what a head open since before the schema sends, are read into the same answer;
//   - a second answer: a retry with the same idempotency key
//     gets the first answer's receipt.
import { ownsRecord } from "../../tenant/scope.mjs";
import { decideGate } from "./approval-decisions.mjs";
import { MAX_ANSWER_TEXT, checkContent, cutMarked, isAbout, resolutionOf, schemaOfGate } from "../../shared/question.mjs";
import { MAX_QUESTION } from "./gate-store.mjs";

const GATE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const KEY = /^[A-Za-z0-9._:-]{1,80}$/;
/** A question that was just closed stays in the list for this long, so a second device sees it end instead of vanishing. */
const SETTLED_VISIBLE_MS = 60_000;

/** The key a lease's question is about, as the card says it: only the short strings the service wrote, never anything else the gate holds. */
function leaseOf(gate) {
  const lease = gate.form?.lease;
  if (lease === null || typeof lease !== "object" || Array.isArray(lease) || typeof lease.secret !== "string") return null;
  const text = (value) => (typeof value === "string" && value.length > 0 ? value.slice(0, 200) : null);
  return { secret: lease.secret.slice(0, 200), type: text(lease.type), class: text(lease.class), scope: text(lease.scope), asker: text(lease.asker) };
}

const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
const ok = (extra) => ({ status: 200, body: { ok: true, ...extra } });

/** A question Vera Code asked: its own flag, or the drafted card of a finding. */
const codeAsk = (gate) => Boolean(gate.form?.code || gate.form?.source === "finding");

/**
 * A question that is the person's whatever their role says: their own machine's, a key's their machine asked for, one of Vera Code about a card
 * they delegated (`code`, or the drafted card of a finding), or one of a plan they started. Whose it is, is checked apart from this.
 */
const ownAsk = (gate) => Boolean(gate.form?.ask || gate.form?.lease?.machine || gate.form?.plan) || codeAsk(gate);

/**
 * What was answered, for the head's ledger, when the question is one of Vera Code: its title, its card and the answer chosen, in the
 * words its button had. Words the person typed are not part of it. Null for any other question.
 */
function askedOf(gate, answer) {
  if (!codeAsk(gate)) return null;
  const about = isAbout(gate.form.about) ? gate.form.about : null;
  const label = about?.answers.find((each) => each.value === answer)?.label ?? (gate.options?.includes(answer) ? answer : undefined);
  return {
    title: about?.title ?? String(gate.question).split("\n")[0].slice(0, 500),
    ...(about?.card ? { card: about.card } : {}),
    ...(label ? { answer: label } : {}),
  };
}

const passwordStatus = (status) => ({ pending: "pending", submitted: "answered", filled: "answered", cancelled: "cancelled", expired: "expired", refused: "expired" })[status] ?? "expired";

/**
 * @param {object} deps
 * @param {() => object|null} deps.tenant - the tenant file (an access change shows without a restart)
 * @param {ReturnType<import("./secret-store.mjs").createSecretStore>} deps.secrets
 * @param {() => Promise<object[]>} deps.listGates - every gate in the store (pending and recently answered), as the broker shapes them
 * @param {(gateId: string) => Promise<object|null>} deps.getGate
 * @param {(gateId: string, resolution: string, answer: object) => Promise<void>} deps.resolveGate
 * @param {{ postedGates: Record<string, object> }} deps.state
 * @param {Set<string>} deps.claims
 * @param {() => void} deps.save
 * @param {(...args: string[]) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
export function createHeadAsks({ tenant, secrets, listGates, getGate, resolveGate, state, claims, save, log = () => {}, now = Date.now }) {
  const mine = (caller, userId) => ownsRecord(tenant(), caller, userId);
  const recent = (at) => at !== null && at !== undefined && now() - Number(at) < SETTLED_VISIBLE_MS;

  /**
   * The caller's open questions (and ones closed in the last minute, so another device sees them end).
   * `can` says which kinds the caller's role may see: `{ password, gate }`. A question of their own (`ownAsk`) is theirs whatever it says.
   */
  async function list(caller, can = { password: true, gate: true }) {
    const asks = [];
    if (can.password) {
      for (const e of secrets.list()) {
        if (!mine(caller, e.userId)) continue;
        const status = passwordStatus(e.status);
        if (status !== "pending" && !recent(e.settledAt)) continue;
        asks.push({
          id: e.gateId, kind: "password", status, profile: e.profile, host: e.host, origin: e.origin,
          label: e.label, reason: e.reason, title: e.title, initiator: e.initiator, createdAt: new Date(e.createdAt).toISOString(), expiresAt: new Date(e.expiresAt).toISOString(),
        });
      }
    }
    for (const gate of await listGates()) {
        if (gate.kind !== "gate" || !(can.gate || ownAsk(gate))) continue;
        if (gate.status !== "pending" && !recent(Date.parse(gate.resolvedAt ?? ""))) continue;
        if (!mine(caller, gate.userId)) continue;
        // A machine's question says it was closed by its flag, so a person's own words are never read as that.
        const lapsed = gate.form?.ask ? Boolean(gate.closed) : String(gate.resolution ?? "").startsWith("expired");
        // One its asker took back was answered by nobody.
        const ended = gate.closed === "withdrawn" ? "cancelled" : lapsed ? "expired" : "answered";
        const status = gate.status === "pending" ? "pending" : ended;
        asks.push({
          id: gate.id, kind: "gate", status, question: cutMarked(String(gate.question ?? ""), MAX_QUESTION), options: gate.options ?? [], profile: null,
          requestedSchema: schemaOfGate(gate),
          ...(codeAsk(gate) ? { code: true } : {}), ...(isAbout(gate.form?.about) ? { about: gate.form.about } : {}),
          createdAt: gate.createdAt, ...(leaseOf(gate) ? { lease: leaseOf(gate) } : {}), ...(gate.form?.ask?.name ? { from: String(gate.form.ask.name).slice(0, 60) } : {}),
        });
    }
    asks.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return ok({ asks });
  }

  /** The request announced under this gate, if it is the caller's. */
  const requestOf = (gateId, caller) => {
    const found = secrets.byGate(gateId);
    return found && mine(caller, found.userId) ? found : null;
  };

  /** A password typed in the card. The value is handed to the store and to nothing else: it is not logged, not returned, not kept. */
  function submitSecret(payload, caller) {
    const { gateId, value } = payload ?? {};
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    if (typeof value !== "string") return refuse(400, "invalid", "a password is a string");
    const found = requestOf(gateId, caller);
    if (!found) return refuse(404, "no-ask", "there is no such request for you");
    const result = secrets.submit(found.id, value);
    if (result.ok) {
      log(`password request ${found.id.slice(0, 8)} answered from the head`);
      return ok({ length: result.length });
    }
    if (result.code === "badValue") return refuse(422, "badValue", "that value cannot be used: it must be 8 to 1024 characters, on one line");
    if (result.code === "auditUnavailable") return refuse(503, "busy", "this could not be recorded safely, so nothing was kept");
    return refuse(409, result.code === "alreadySubmitted" ? "answered" : "closed", "this request is closed");
  }

  function cancelSecret(payload, caller) {
    const { gateId } = payload ?? {};
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    const found = requestOf(gateId, caller);
    if (!found) return refuse(404, "no-ask", "there is no such request for you");
    if (!secrets.cancel(found.id, "the person cancelled in the app")) return refuse(409, "closed", "this request is closed");
    log(`password request ${found.id.slice(0, 8)} cancelled from the head`);
    return ok({});
  }

  /** A gate answered `{ action: "accept", content }`, or the older `{ optionIndex }` or `{ text }`. */
  async function answerGate(payload, caller, { machineOnly = false } = {}) {
    const { gateId, optionIndex, text, action, content } = payload ?? {};
    const key = payload?.idempotencyKey === undefined || payload?.idempotencyKey === null ? null : String(payload.idempotencyKey);
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    if (key !== null && !KEY.test(key)) return refuse(400, "invalid", "malformed idempotency key");
    const hasOption = optionIndex !== undefined && optionIndex !== null;
    const hasText = text !== undefined && text !== null;
    const enveloped = action !== undefined && action !== null;
    if (Number(hasOption) + Number(hasText) + Number(enveloped) !== 1) return refuse(400, "invalid", "send one answer");
    if (enveloped && action !== "accept") return refuse(400, "invalid", "this question is answered, not turned down");
    if (hasOption && (!Number.isInteger(optionIndex) || optionIndex < 0)) return refuse(400, "invalid", "an option is chosen by position");
    if (hasText && (typeof text !== "string" || !text.trim() || text.length > MAX_ANSWER_TEXT)) return refuse(400, "invalid", `an answer is some text of at most ${MAX_ANSWER_TEXT} characters`);

    const gate = await getGate(gateId);
    if (!gate || gate.kind !== "gate") return refuse(404, "no-ask", "there is no such question for you");
    if (!mine(caller, gate.userId) || (machineOnly && !ownAsk(gate))) return refuse(404, "no-ask", "there is no such question for you");
    const posted = (state.postedGates[gateId] ??= { runId: gate.runId ?? null, postedAt: new Date(now()).toISOString() });
    /** A retry of an answer that landed says again what was answered: the head's record of it may be the thing that was lost. */
    const replay = () => {
      if (!key || posted.resolvedKey !== key) return refuse(409, "answered", "this question was already answered");
      const asked = askedOf(gate, gate.answer?.content?.answer ?? content?.answer ?? gate.options?.[optionIndex] ?? text?.trim());
      return ok({ replay: true, gateId, ...(asked ? { asked } : {}) });
    };
    if (posted.resolvedAt || gate.status !== "pending") return replay();
    const options = gate.options ?? [];
    if (options.length > 0 && hasText) return refuse(400, "invalid", "this question is answered with one of its options");
    if (options.length === 0 && hasOption) return refuse(400, "invalid", "this question offered no options: answer with a line of text");
    if (hasOption && optionIndex >= options.length) return refuse(400, "invalid", "that option does not exist on this question");
    /** A line of text is trimmed however it was sent, so a blank one answers nothing; an option is taken as the store writes it. */
    const typed = options.length === 0 && typeof content?.answer === "string" ? { ...content, answer: content.answer.trim() } : content;
    const given = enveloped ? typed : { answer: hasOption ? options[optionIndex] : text.trim() };
    const why = checkContent(schemaOfGate(gate), given);
    if (why !== null) return refuse(400, "invalid", why);
    // An answer that carries the person's words is nothing without them, and the question stays open.
    const chosen = isAbout(gate.form?.about) ? gate.form.about.answers.find((each) => each.value === given.answer) : null;
    if (chosen?.text?.required && !String(given[chosen.text.name] ?? "").trim()) return refuse(400, "invalid", "this answer says what to change");
    // Words typed for another answer would be lost with a yes.
    if (chosen && !chosen.text && gate.form.about.answers.some((each) => each.text && String(given[each.text.name] ?? "").trim())) return refuse(400, "invalid", "this answer takes no words: ask for the correction, or clear them");
    const answer = { action: "accept", content: given };

    const verdict = await decideGate({
      gateId,
      record: posted,
      claims,
      resolve: async () => {
        await resolveGate(gateId, resolutionOf(answer), answer);
        posted.resolvedBy = "head";
        if (key) posted.resolvedKey = key;
      },
      save,
      now: () => new Date(now()).toISOString(),
    });
    if (verdict !== "resolved") return replay();
    log(`gate ${gateId} answered from the head`);
    const asked = askedOf(gate, given.answer);
    return ok({ replay: false, gateId, ...(asked ? { asked } : {}) });
  }

  return { list, submitSecret, cancelSecret, answerGate };
}
