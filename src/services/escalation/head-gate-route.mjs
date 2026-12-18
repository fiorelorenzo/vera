// A gate a dispatched worker is blocked on, answered from the head.
//
// The head's task tray shows a run that waits on a gate (`waitingOn.gate`) with the gate's options
// as buttons; his tap reaches the head's tenant route, which asks THIS service to resolve it, with
// the key the head shares with it (`browser-gate-key.mjs`, the same one the browser card's chat
// routes use). The chat voice never reaches this: it is a route the head calls on behalf of the
// signed-in person, and that voice knows the ids but not the key. A dispatch worker is another
// matter: it is a model running as the same user, which can read the key file and the dispatch
// bearer, so this adds no barrier against a worker (it could already write the gate store's
// answer file itself, and answer through `/mcp`); what it adds is a path that does not go through
// the chat voice's model.
//
// What it refuses, and why:
//   - a screen handoff asked of an account without `browser.use`, and any other gate asked of one without `settings.write`
//     (the route's door lets in either capability; the gate's kind decides which one is needed);
//   - a gate the named run's record does not hold: the head names a run AND a gate, and they must be
//     each other's, so a request cannot resolve some other gate by guessing its id;
//   - a password request: its answer is a typed value, not a choice, and it is answered in its own card
//     (`head-ask-route.mjs`); a plain gate and a worker's screen handoff ("I'm done") are choices and are answered here;
//   - free text: a gate is answered with one of the options it offered, by position, read back from
//     the gate store here, never from the browser;
//   - a second answer: the claim set is shared with the question cards (`head-ask-route.mjs`), so two taps
//     cannot both resolve, and a retry with the same idempotency key gets the first answer's receipt,
//     not a second resolution.
import { decideGate } from "./approval-decisions.mjs";
import { askResolution, planResolution } from "../../tenant/gate-form.mjs";

const ALL = { dispatch: true, browser: true };

/** A screen handoff is a browser question (`browser.use`); every other gate of a run is the run's (`settings.write`: `dispatch.use` is retired, LOR-1280, and the runs still finishing are the administrators'). */
const allowed = (kind, can) => (kind === "handoff" ? can.browser === true : can.dispatch === true);

const IDENTIFIER = /^[A-Za-z0-9._-]{1,64}$/;
const GATE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const KEY = /^[A-Za-z0-9._:-]{1,80}$/;

/**
 * @param {object} deps
 * @param {(identifier: string, caller?: object) => object|null} deps.runGate - dispatch.mjs's `readRunGate` for that caller: a run that is not the caller's holds no gate
 * @param {(args: { gateId: string }) => Promise<{ status: string, options: string[] } | null>} deps.lookupGate - the gate as the store reports it now
 * @param {(gateId: string, resolution: string) => Promise<void>} deps.resolveGate
 * @param {(identifier: string, gateId: string, opts: { by: string }) => boolean} deps.settle - dispatch.mjs's `settleGate`
 * @param {{ postedGates: Record<string, object> }} deps.state
 * @param {Set<string>} deps.claims - the in-flight set every head answer shares
 * @param {() => void} deps.save
 * @param {(...args: string[]) => void} [deps.log]
 * @param {() => string} [deps.now]
 */
export function createHeadGateRoute({ runGate, lookupGate, resolveGate, settle, state, claims, save, log = () => {}, now = () => new Date().toISOString() }) {
  const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
  const ok = (extra) => ({ status: 200, body: { ok: true, ...extra } });

  return async function resolveFromHead(payload, caller, can = ALL) {
    const { identifier, gateId, optionIndex } = payload ?? {};
    const key = payload?.idempotencyKey === undefined || payload?.idempotencyKey === null ? null : String(payload.idempotencyKey);
    if (typeof identifier !== "string" || !IDENTIFIER.test(identifier)) return refuse(400, "invalid", "malformed run identifier");
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    if (!Number.isInteger(optionIndex) || optionIndex < 0) return refuse(400, "invalid", "a gate is answered with one of its options, by position");
    if (key !== null && !KEY.test(key)) return refuse(400, "invalid", "malformed idempotency key");

    const gate = runGate(identifier, caller);
    if (!gate || gate.id !== gateId) return refuse(404, "no-gate", `${identifier} holds no such gate`);
    if (gate.kind !== "gate" && gate.kind !== "handoff") return refuse(409, "not-resolvable", `a ${gate.kind} is not a choice the head can make`);
    if (!allowed(gate.kind, can)) return refuse(403, "forbidden", "this account cannot answer this question");

    const posted = (state.postedGates[gateId] ??= { runId: identifier, postedAt: now() });
    const replay = () => (key && posted.resolvedKey === key ? ok({ replay: true, identifier, gateId }) : refuse(409, "answered", "this gate was already answered"));
    if (posted.resolvedAt || gate.resolvedAt) return replay();

    const live = await lookupGate({ gateId });
    if (!live) {
      settle(identifier, gateId, { by: "gone" });
      return refuse(404, "gone", "that gate is no longer there");
    }
    if (live.status !== "pending") {
      settle(identifier, gateId, { by: "gone" });
      return refuse(409, "answered", "this gate was already answered");
    }
    if (optionIndex >= live.options.length) return refuse(400, "invalid", "that option does not exist on this gate");
    const resolution = live.options[optionIndex];

    const verdict = await decideGate({
      gateId,
      record: posted,
      claims,
      resolve: async () => {
        // The receipt is written only once the resolve landed: when another answer won the race
        // (`ALREADY_RESOLVED`, caught by `decideGate`) this tap has no receipt, so its retry is
        // told the gate was answered, never that its own answer took effect.
        await resolveGate(gateId, resolution);
        posted.resolvedBy = "head";
        if (key) posted.resolvedKey = key;
      },
      save,
      now,
    });
    if (verdict === "already-answered" && !posted.resolvedBy) settle(identifier, gateId, { by: "gone" });
    if (verdict !== "resolved") return replay();
    settle(identifier, gateId, { by: "user" });
    log(`gate ${gateId} (run ${identifier}) resolved from the head`);
    return ok({ replay: false, identifier, gateId, resolution });
  };
}

/**
 * The profile whose screen a worker's handoff opens, for the head's "open" button (2026-10-15; it is a profile and no
 * longer an address). The screen is shown inside the head (`screen-route.mjs`) and the page asks for it with the session, so what
 * the head needs from here is only which profile to open the browser panel on, in control mode. Only a `handoff` gate is served
 * (a password's form is the phone's), only one the run's record says is a handoff, and only while its handoff is open.
 *
 * @param {object} deps - `runGate` and `lookupGate` as for `createHeadGateRoute`, and `handoffOfGate(gateId)`: the
 *   open handoff record that gate belongs to, or null
 */
export function createHeadGateLink({ runGate, lookupGate, handoffOfGate }) {
  const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
  return async function linkFromHead(payload, caller, can = ALL) {
    const { identifier, gateId } = payload ?? {};
    if (typeof identifier !== "string" || !IDENTIFIER.test(identifier)) return refuse(400, "invalid", "malformed run identifier");
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    const gate = runGate(identifier, caller);
    if (!gate || gate.id !== gateId || gate.resolvedAt) return refuse(404, "no-gate", `${identifier} holds no such open gate`);
    if (gate.kind !== "handoff") return refuse(409, "not-resolvable", "this gate has no screen to open");
    if (!allowed(gate.kind, can)) return refuse(403, "forbidden", "this account cannot answer this question");
    const live = await lookupGate({ gateId });
    if (!live || live.status !== "pending") return refuse(409, "answered", "this gate is no longer pending");
    const record = handoffOfGate(gateId);
    if (!record) return refuse(404, "no-screen", "this handoff has no open screen");
    return { status: 200, body: { ok: true, profile: record.profile } };
  };
}

/**
 * What the agent's plan or its own question looks like, for the task panel to draw. The plan an agent proposed in plan mode, and the form its `ask` tool put, are gates of the gate store
 * (`kind: "plan"` and `kind: "ask"`) that carry what the person is shown in the gate's file (`form`: `{ title, plan }` or `{ html }`), so they are read from there, on demand, and not copied onto the run's
 * record that the panel lists every few seconds. As for `createHeadGateRoute`: the named run and gate must be each other's and the run the caller's, and a gate that is no longer pending is not shown.
 *
 * @param {object} deps - `runGate` and `lookupGate` as for `createHeadGateRoute`; the gate `lookupGate` returns carries `kind` and `form`.
 */
export function createHeadGateForm({ runGate, lookupGate }) {
  const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
  return async function formFromHead(payload, caller) {
    const { identifier, gateId } = payload ?? {};
    if (typeof identifier !== "string" || !IDENTIFIER.test(identifier)) return refuse(400, "invalid", "malformed run identifier");
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    const gate = runGate(identifier, caller);
    if (!gate || gate.id !== gateId) return refuse(404, "no-gate", `${identifier} holds no such gate`);
    if (gate.kind !== "plan" && gate.kind !== "ask") return refuse(409, "not-resolvable", `a ${gate.kind} has no form to show`);
    const live = await lookupGate({ gateId });
    if (!live || live.status !== "pending") return refuse(409, "answered", "this question is no longer pending");
    if (!live.form || typeof live.form !== "object") return refuse(404, "no-form", "this question carries nothing to show");
    return { status: 200, body: { ok: true, kind: live.kind, question: live.question, form: live.form } };
  };
}

/**
 * The person's answer to the agent's plan (`{ action: "approve" }` or `{ action: "refine", feedback }`) or to its form (`{ data }`, or `{ cancel: true }`), from the task panel. The shape is
 * `../../tenant/gate-form.mjs`'s and nothing else is accepted: the gate is resolved with that text, which the run's supervisor reads. As for `createHeadGateRoute`: the run and the gate are each other's
 * and the caller's, the answer lands once (the claim set the panel and the cards share) and a retry with the same key gets the first answer's receipt. The answer is the signed-in person's tap: it is
 * never a value of the agent, the chat voice or a body field that names who answers.
 */
export function createHeadGateAnswer({ runGate, lookupGate, resolveGate, settle, state, claims, save, log = () => {}, now = () => new Date().toISOString() }) {
  const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
  const ok = (extra) => ({ status: 200, body: { ok: true, ...extra } });
  return async function answerFromHead(payload, caller) {
    const { identifier, gateId, answer } = payload ?? {};
    const key = payload?.idempotencyKey === undefined || payload?.idempotencyKey === null ? null : String(payload.idempotencyKey);
    if (typeof identifier !== "string" || !IDENTIFIER.test(identifier)) return refuse(400, "invalid", "malformed run identifier");
    if (typeof gateId !== "string" || !GATE_ID.test(gateId)) return refuse(400, "invalid", "malformed gate id");
    if (key !== null && !KEY.test(key)) return refuse(400, "invalid", "malformed idempotency key");
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return refuse(400, "invalid", "an answer is an object");

    const gate = runGate(identifier, caller);
    if (!gate || gate.id !== gateId) return refuse(404, "no-gate", `${identifier} holds no such gate`);
    if (gate.kind !== "plan" && gate.kind !== "ask") return refuse(409, "not-resolvable", `a ${gate.kind} is not answered with a form`);
    const resolution = gate.kind === "plan" ? planResolution(answer) : askResolution(answer);
    if (resolution === null) return refuse(400, "invalid", gate.kind === "plan" ? "a plan is approved, or refined with what to change" : "a form is answered with its values, or dismissed");

    const posted = (state.postedGates[gateId] ??= { runId: identifier, postedAt: now() });
    const replay = () => (key && posted.resolvedKey === key ? ok({ replay: true, identifier, gateId }) : refuse(409, "answered", "this question was already answered"));
    if (posted.resolvedAt || gate.resolvedAt) return replay();

    const live = await lookupGate({ gateId });
    if (!live) {
      settle(identifier, gateId, { by: "gone" });
      return refuse(404, "gone", "that question is no longer there");
    }
    if (live.status !== "pending") {
      settle(identifier, gateId, { by: "gone" });
      return refuse(409, "answered", "this question was already answered");
    }
    if (live.kind !== gate.kind) return refuse(409, "not-resolvable", "that is not the question the run holds");

    const verdict = await decideGate({
      gateId,
      record: posted,
      claims,
      resolve: async () => {
        // The receipt is written only once the resolve landed, as for a choice.
        await resolveGate(gateId, resolution);
        posted.resolvedBy = "head";
        if (key) posted.resolvedKey = key;
      },
      save,
      now,
    });
    if (verdict === "already-answered" && !posted.resolvedBy) settle(identifier, gateId, { by: "gone" });
    if (verdict !== "resolved") return replay();
    settle(identifier, gateId, { by: "user" });
    log(`${gate.kind} gate ${gateId} (run ${identifier}) answered from the head`);
    return ok({ replay: false, identifier, gateId });
  };
}
