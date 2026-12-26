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
//
// What the push says is worded by the gate's kind (`services/notify/notifications.mjs`), from the facts the gate and the service hold:
// the site of a password, the browser and reason of a handoff, the machine that asks, what a question of Vera Code is about.
import { appPath } from "../../shared/push-path.mjs";
import { gateTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

/** The first paragraph of a gate's question: the details below it are for the card. */
const leadOf = (question) => String(question ?? "").trim().split(/\n[ \t]*\n/)[0];

/** What `decisionId` holds for a delivered gate. The field kept its name from the days a link was minted (an id naming a
 * link file); a record that has any value there is "already delivered", and the poller reads only that. */
export const HEAD_DELIVERY = "head";
/** How long a handoff gate may wait for its handoff record to name it before it counts as nobody's (`deliver`). */
export const HANDOFF_LINK_GRACE_MS = 30_000;

/**
 * @param {object} deps
 * @param {(payload: object, opts?: { userId: string }) => Promise<{ sent: number, failed?: string[], reason?: string }>} deps.push - `pushToEveryDevice`; given `{ userId }` it reaches that person's devices only
 * @param {() => string} [deps.persona] - the name the product goes by
 * @param {() => string} [deps.locale]
 * @param {(gate: object) => { profile: string, host: string }|null} [deps.askOf] - the password request a gate stands for: the profile and site it is about
 * @param {(gate: object) => Promise<{ label: string, reason: string }|null>} [deps.handoffOf] - the browser a handoff gate hands over, by its name, and why
 * @param {() => boolean} [deps.browserPanel] - `features.browserPanel`: with no panel, a password request opens the question card instead (`?ask=` alone)
 * @param {(gate: object, reason: string) => Promise<void>} [deps.expire] - closes a gate that can never be answered (a password request this service no longer remembers, a screen handoff that is not open)
 * @param {(gate: object) => string|null} [deps.handoffPath] - the path a screen handoff's push opens (`handoff.mjs`)
 * @param {() => number} [deps.now]
 */
export function createGateDelivery({ push, persona = () => "Vera", locale = () => "en", askOf = () => null, handoffOf = async () => null, handoffPath = () => null, browserPanel = () => true, expire = async () => {}, now = Date.now }) {
  // A push goes to the person the gate is for and to nobody else. Without one (an unstamped gate) the call
  // has no recipient argument and the transport picks the owner.
  const pushFor = (userId, payload) => (userId ? push(payload, { userId }) : push(payload));

  /** The two lines of a gate's push. */
  async function wordsOf(gate) {
    const say = notificationsIn(locale());
    if (gate.kind === "password") return say.password({ host: askOf(gate).host, persona: persona() });
    if (gate.kind === "handoff") return say.screen((await handoffOf(gate)) ?? { label: persona(), reason: "" });
    const { ask, lease, code, source, about, plan } = gate.form ?? {};
    // A plan's proposal asks as Vera Code's plans did (`about.kind` "plan"); its other questions are titled by the plan.
    if (plan) return about.kind === "plan" ? say.codeQuestion({ about, question: leadOf(gate.question) }) : say.planQuestion({ about, count: plan.count });
    if (ask) return say.machineQuestion({ machine: ask.name, question: leadOf(gate.question) });
    if (lease) return say.machineKey({ machine: lease.asker, secret: lease.secret, minutes: (Date.parse(lease.expiresAt) - now()) / 60_000 });
    if (code === true || source === "finding") return say.codeQuestion({ about, question: leadOf(gate.question) });
    return say.question({ question: leadOf(gate.question) });
  }

  /** The path the tap opens and the tag the notification lives under, for a gate that is not a screen handoff. */
  function standalone(gate) {
    // A plan's proposal is read and approved where the plan is drawn: in its chat.
    const chat = gate.form?.plan && gate.form.about?.kind === "plan" ? gate.form.about.facts.find((fact) => fact.type === "plan")?.chat : null;
    if (chat) return { path: appPath({ conversationId: chat }), tag: gateTag(gate.id) };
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
      sent = await pushFor(userId, { ...(await wordsOf(gate)), path: target.path, tag: target.tag });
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
