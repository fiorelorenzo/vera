// LOR-585, LOR-673: how a pending gate reaches the owner's phone. The question goes out as a Web Push to
// every subscribed device and a tap opens the installed app on the question, inside the head, where it is
// answered by the signed-in session (`head-gate-route.mjs`, `head-ask-route.mjs`). Nothing here mints a link,
// a token or an address of another origin: the push carries a path of the app (`push-path.mjs`), so there is
// no credential in it to leak or to revoke, and nothing is answered outside the app.
//
// Where the tap lands:
//   - a dispatched run's gate the head's task panel can answer: `/c/<conversation>?task=<run>`
//     (`/c/new?task=<run>` when the run has no conversation);
//   - a password request: `/c/new?browser=<profile>&ask=<gateId>`, the browser panel on the request;
//   - a screen handoff: whatever `handoffPath` says (the browser panel with its screen control open);
//   - any other gate (no run, one the run's record does not hold, or a choice or a question of a run with no conversation, LOR-1196): `/c/new?ask=<gateId>`, the question card.
import { plainPreview } from "@assistant/core/chat-strings.mjs";
import { appPath } from "@assistant/core/push-path.mjs";
import { gateTag, runTag } from "@assistant/core/push-tags.mjs";

/** The question as a notification line: its first paragraph (the details below it are for the card,
 * LOR-590), as plain text, with every address removed. */
export function previewOf(question) {
  const lead = String(question ?? "").trim().split(/\n[ \t]*\n/)[0];
  const text = lead.replace(/https?:\/\/\S+/g, "").replace(/\s*(?:->|→)\s*$/gm, "");
  return plainPreview(text);
}

/** What `decisionId` holds for a delivered gate. The field kept its name from the days a link was minted (an id naming a
 * link file); a record that has any value there is "already delivered", and the poller reads only that. */
export const HEAD_DELIVERY = "head";
/** How long a handoff gate may wait for its handoff record to name it before it counts as nobody's (`deliver`). */
export const HANDOFF_LINK_GRACE_MS = 30_000;

/**
 * @param {object} deps
 * @param {(gate: object) => Promise<{ kind: string, run: string|null, conversationId: string|null, headAnswerable?: boolean }>} deps.route - `gate-routing.mjs`
 * @param {(payload: object, opts?: { userId: string }) => Promise<{ sent: number, failed?: string[], reason?: string }>} deps.push - `pushToEveryDevice`; given `{ userId }` it reaches that person's devices only
 * @param {() => string} deps.from - the push title (the persona's name)
 * @param {(run: string, gate: object) => void} [deps.recordGate] - puts the gate on its dispatch run's record (`dispatch.mjs`'s `attachGate`)
 * @param {(gate: object) => { profile: string }|null} [deps.askOf] - the password request a gate stands for: the profile it is about
 * @param {() => boolean} [deps.browserPanel] - `features.browserPanel`: with no panel, a password request opens the question card instead (`?ask=` alone)
 * @param {(gate: object, reason: string) => Promise<void>} [deps.expire] - closes a gate that can never be answered (a password request this service no longer remembers, a screen handoff that is not open)
 * @param {(gate: object) => string|null} [deps.handoffPath] - the path a screen handoff's push opens (`handoff.mjs`)
 * @param {() => number} [deps.now]
 */
export function createGateDelivery({ route, push, from, recordGate = () => {}, askOf = () => null, handoffPath = () => null, browserPanel = () => true, expire = async () => {}, now = Date.now }) {
  // A push goes to the person the gate is for and to nobody else (LOR-637). Without one (an unstamped gate) the call
  // has no recipient argument and the transport picks the owner.
  const pushFor = (userId, payload) => (userId ? push(payload, { userId }) : push(payload));

  /** The path the tap opens and the tag the notification lives under, for a gate that is not a run's to answer. */
  function standalone(gate) {
    if (gate.kind === "password") {
      const ask = askOf(gate);
      // The secret store is in memory: after a restart of this service the request is gone, and nobody could answer it.
      if (!ask?.profile) return { gone: true };
      return { path: browserPanel() ? appPath({ browser: ask.profile, ask: gate.id }) : appPath({ ask: gate.id }), tag: gateTag(gate.id) };
    }
    return { path: appPath({ ask: gate.id }), tag: gateTag(gate.id) };
  }

  /**
   * Delivers one gate. Resolves `{ delivered: true, decisionId, tag }` once at least one device took the push, and throws
   * when it could not be delivered, so the caller records it as stuck.
   */
  return async function deliver(gate) {
    const routed = await route(gate);
    const userId = routed.userId ?? gate.userId ?? null;
    // A gate the person is looking at already (a screen they took from the panel) is recorded as delivered and pushes nothing.
    if (gate.silent === true) return { delivered: true, decisionId: HEAD_DELIVERY, kind: routed.kind, run: routed.run, silent: true, ...(userId ? { userId } : {}) };
    // The run keeps the gate (its id, options and kind) from the moment the service sees it, even when the push
    // below cannot be sent: the head's task panel reads it from the run (LOR-598). The panel can only answer a gate
    // the run's record holds, so the run's path below needs this to have worked (a run that already holds another
    // open gate, or one whose record is gone, gets the question card instead).
    let held = false;
    if (routed.kind === "dispatch") {
      try {
        held = recordGate(routed.run, gate)?.id === gate.id;
      } catch {
        held = false;
      }
    }
    // The tap opens the chat on the run, whose panel (`?task=<run>`) answers it. The tag is the run's, so one
    // run's questions replace each other on the lock screen.
    const runTarget = held && routed.headAnswerable ? { path: appPath({ conversationId: routed.conversationId, task: routed.run }), tag: runTag(routed.run), conversationId: routed.conversationId } : null;
    let target;
    if (gate.kind === "handoff") {
      // A screen handoff opens the browser panel on the profile it hands over (`handoffPath`); with no profile to name, the run's panel.
      const path = handoffPath(gate);
      target = path ? { path, tag: gateTag(gate.id) } : runTarget;
      if (!target) {
        // `handoff.mjs` creates the gate a moment before its record names it, so a young one is retried on the next poll. An older
        // one belongs to no open handoff (it ended, or it never named a profile) and nobody can ever take that screen (LOR-685).
        const age = now() - Date.parse(gate.createdAt ?? "");
        if (Number.isFinite(age) && age < HANDOFF_LINK_GRACE_MS) throw new Error("this screen handoff names no profile yet, so the push has nowhere to open");
        target = { gone: true, why: "the screen it hands over is not open" };
      }
    } else {
      target = runTarget ?? standalone(gate);
    }
    if (target.gone) {
      await expire(gate, target.why ?? "the request is gone");
      return { delivered: true, decisionId: HEAD_DELIVERY, kind: routed.kind, run: routed.run, tag: gateTag(gate.id), expired: true, ...(userId ? { userId } : {}) };
    }
    let sent;
    try {
      sent = await pushFor(userId, { from: from(), text: previewOf(gate.question), path: target.path, tag: target.tag, ...(target.conversationId ? { conversationId: target.conversationId } : {}) });
    } catch (err) {
      throw new Error(`push failed (${err.message})`);
    }
    if (!(sent?.sent > 0)) {
      const why = sent?.reason ?? (sent?.failed?.length ? `every device refused (${sent.failed.join("; ")})` : "no device was reached");
      throw new Error(`no device took the push (${why})`);
    }
    return { delivered: true, decisionId: HEAD_DELIVERY, kind: routed.kind, run: routed.run, tag: target.tag, ...(userId ? { userId } : {}) };
  };
}
