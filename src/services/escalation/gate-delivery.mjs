// How a pending gate reaches the owner's phone. The question goes out as a Web Push to
// every subscribed device and a tap opens the installed app on the question, inside the head, where it is
// answered by the signed-in session (`head-ask-route.mjs`). Nothing here mints a link,
// a token or an address of another origin: the push carries a path of the app (`push-path.mjs`), so there is
// no credential in it to leak or to revoke, and nothing is answered outside the app.
//
// Where the tap lands:
//   - a password request: `/c/new?browser=<profile>&ask=<gateId>`, the browser panel on the request;
//   - a screen handoff: whatever `handoffPath` says (the browser panel with its screen control open);
//   - any other gate: `/c/new?ask=<gateId>`, the question card.
import { plainPreview } from "../../render/chat-strings.mjs";
import { appPath } from "../../shared/push-path.mjs";
import { gateTag } from "../../shared/push-tags.mjs";

/** The question as a notification line: its first paragraph (the details below it are for the card),
 * as plain text, with every address removed. */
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
 * @param {(payload: object, opts?: { userId: string }) => Promise<{ sent: number, failed?: string[], reason?: string }>} deps.push - `pushToEveryDevice`; given `{ userId }` it reaches that person's devices only
 * @param {() => string} deps.from - the push title (the persona's name)
 * @param {(name: string) => string} [deps.fromMachine] - the words a connected machine's question opens with
 * @param {(gate: object) => { profile: string }|null} [deps.askOf] - the password request a gate stands for: the profile it is about
 * @param {() => boolean} [deps.browserPanel] - `features.browserPanel`: with no panel, a password request opens the question card instead (`?ask=` alone)
 * @param {(gate: object, reason: string) => Promise<void>} [deps.expire] - closes a gate that can never be answered (a password request this service no longer remembers, a screen handoff that is not open)
 * @param {(gate: object) => string|null} [deps.handoffPath] - the path a screen handoff's push opens (`handoff.mjs`)
 * @param {() => number} [deps.now]
 */
export function createGateDelivery({ push, from, fromMachine = (name) => `From ${name}`, askOf = () => null, handoffPath = () => null, browserPanel = () => true, expire = async () => {}, now = Date.now }) {
  // A push goes to the person the gate is for and to nobody else. Without one (an unstamped gate) the call
  // has no recipient argument and the transport picks the owner.
  const pushFor = (userId, payload) => (userId ? push(payload, { userId }) : push(payload));

  /** The path the tap opens and the tag the notification lives under, for a gate that is not a screen handoff. */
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
    const userId = gate.userId ?? null;
    // A gate the person is looking at already (a screen they took from the panel) is recorded as delivered and pushes nothing.
    if (gate.silent === true) return { delivered: true, decisionId: HEAD_DELIVERY, silent: true, ...(userId ? { userId } : {}) };
    let target;
    if (gate.kind === "handoff") {
      // A screen handoff opens the browser panel on the profile it hands over (`handoffPath`).
      const path = handoffPath(gate);
      target = path ? { path, tag: gateTag(gate.id) } : null;
      if (!target) {
        // `handoff.mjs` creates the gate a moment before its record names it, so a young one is retried on the next poll. An older
        // one belongs to no open handoff (it ended, or it never named a profile) and nobody can ever take that screen.
        const age = now() - Date.parse(gate.createdAt ?? "");
        if (Number.isFinite(age) && age < HANDOFF_LINK_GRACE_MS) throw new Error("this screen handoff names no profile yet, so the push has nowhere to open");
        target = { gone: true, why: "the screen it hands over is not open" };
      }
    } else {
      target = standalone(gate);
    }
    if (target.gone) {
      await expire(gate, target.why ?? "the request is gone");
      return { delivered: true, decisionId: HEAD_DELIVERY, tag: gateTag(gate.id), expired: true, ...(userId ? { userId } : {}) };
    }
    let sent;
    try {
      // A machine's question leads with the machine's name, so it cannot pass for the assistant's own however long it is.
      const machine = gate.form?.ask?.name;
      const preview = previewOf(gate.question);
      sent = await pushFor(userId, { from: from(), text: machine ? `${fromMachine(machine)}: ${preview}` : preview, path: target.path, tag: target.tag });
    } catch (err) {
      throw new Error(`push failed (${err.message})`);
    }
    if (!(sent?.sent > 0)) {
      const why = sent?.reason ?? (sent?.failed?.length ? `every device refused (${sent.failed.join("; ")})` : "no device was reached");
      throw new Error(`no device took the push (${why})`);
    }
    return { delivered: true, decisionId: HEAD_DELIVERY, tag: target.tag, ...(userId ? { userId } : {}) };
  };
}
