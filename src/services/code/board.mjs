// The queue of delegated cards and the claims on them (docs/servers/code.md, "Claims"). A claim is a stored record with an epoch and a lease:
// a runner heartbeats it, one that goes quiet past the lease is presumed lost and its card queued again, and the epoch refuses everything that
// runner says afterwards. Everything a runner says is stored in the outbox in the same write that accepts it.
import { createHash, randomBytes } from "node:crypto";
import { add } from "./outbox.mjs";

export const HEARTBEAT_MS = 30_000;
export const leaseMs = (heartbeatMs) => Math.max(60_000, 3 * heartbeatMs);
/** A runner not heard from for this long is offline: it asks for work or heartbeats every `HEARTBEAT_MS`. */
export const RUNNER_OFFLINE_MS = 3 * 60_000;
const DONE_TTL_MS = 30 * 24 * 3600_000;

/** Linear's priority: 1 is urgent, 4 is low, 0 is none, which goes last. */
const rank = (priority) => priority || 5;
/** Ends a card's work: done, or queued again when it was delegated anew while it was being delivered. */
export function endCard(card, at) {
  delete card.claim;
  delete card.delivery;
  if (card.again) {
    Object.assign(card, card.again, { state: "queued" });
    delete card.again;
  } else {
    card.state = "done";
    card.doneAt = at;
  }
}
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
const order = (a, b) => rank(a.priority) - rank(b.priority) || a.createdAt.localeCompare(b.createdAt);

export function createBoard({ store, tracker, now = Date.now, heartbeatMs = HEARTBEAT_MS, log = () => {} }) {
  const lease = leaseMs(heartbeatMs);
  const held = (state, runner) => Object.values(state.cards).filter((card) => card.claim?.runner === runner).length;
  /** The card when `runner` still holds it under `epoch`, else null. A lease that ran out is not held, whether or not anybody noticed yet. */
  const claimed = (state, { key, runner, epoch }) => {
    const card = state.cards[key];
    return card?.claim && card.claim.runner === runner && card.epoch === epoch && card.claim.until > now() ? card : null;
  };

  /** Queues again the cards of runners whose lease ran out, and forgets the cards done a month ago. */
  function expire() {
    const at = now();
    const stale = ([, card]) => (card.claim && card.claim.until <= at) || (card.state === "done" && at - card.doneAt > DONE_TTL_MS);
    if (!Object.entries(store.state.cards).some(stale)) return;
    store.update((state) => {
      for (const [key, card] of Object.entries(state.cards).filter(stale)) {
        if (card.state === "done") delete state.cards[key];
        else {
          log({ level: "warn", msg: "lease ran out, card queued again", card: key, runner: card.claim.runner });
          card.state = "queued";
          delete card.claim;
        }
      }
    });
  }

  const seen = (runner) => store.update((state) => (state.runners[runner] = now()));

  return {
    expire,

    /** A runner removed on purpose is no longer missed. */
    forget(runner) {
      store.update((state) => delete state.runners[runner]);
    },

    /**
     * A card was delegated. `delivery` names the event that said so: the same one again, however late, starts nothing. A card already in
     * hand stays as it is.
     *
     * @param {{ installation: string, project?: string, delivery: string, sessionId?: string, person?: string, card: { id: string, identifier?: string, priority: number, createdAt: string } }} event
     */
    enqueue({ installation, project, delivery, sessionId, person, card: { id, identifier, priority, createdAt } }) {
      const key = `${installation}:${id}`;
      return store.update((state) => {
        const known = state.cards[key];
        if (known?.deliveries.includes(delivery)) return { key, queued: false };
        if (known && known.state !== "done") {
          known.deliveries.push(delivery);
          // A card being delivered has no run to hand the new session to: the delegation waits for the delivery to end.
          if (known.state === "delivering") known.again = { run: delivery, sessionId: sessionId ?? known.sessionId, person: person ?? known.person };
          else known.sessionId = sessionId ?? known.sessionId;
          return { key, queued: false };
        }
        // One branch per card, the same for every run of it.
        const branch = `vera/${(identifier ?? id).toLowerCase()}`;
        state.cards[key] = { installation, project, person, id, identifier, branch, priority, createdAt, sessionId, state: "queued", epoch: known?.epoch ?? 0, run: delivery, deliveries: [...(known?.deliveries ?? []), delivery] };
        return { key, queued: true };
      });
    },

    /**
     * The next card for a runner with room, or null: by priority, then age, each read again from the tracker first, so a card that was
     * closed or taken back while it waited is dropped and not worked.
     *
     * @param {{ runner: string, capacity: number }} who
     */
    async assign({ runner, capacity }) {
      seen(runner);
      expire();
      if (held(store.state, runner) >= capacity) return null;
      const waiting = Object.entries(store.state.cards).filter(([, card]) => card.state === "queued" && !(card.notBefore > now())).sort(([, a], [, b]) => order(a, b));
      for (const [key, { installation, id }] of waiting) {
        let fresh;
        try {
          fresh = await tracker(installation).readCard(id);
        } catch (error) {
          log({ level: "warn", msg: "card not read, left in the queue", card: key, error: error.message });
          continue;
        }
        // The run's token for its model calls, good while the claim is: only its hash is kept.
        const token = `vr_${randomBytes(32).toString("hex")}`;
        const claim = store.update((state) => {
          const card = state.cards[key];
          if (card?.state !== "queued" || held(state, runner) >= capacity) return null;
          if (!fresh.delegated || fresh.closed) {
            endCard(card, now());
            return null;
          }
          card.state = "claimed";
          card.epoch += 1;
          card.claim = { runner, until: now() + lease, tokenHash: hashOf(token) };
          return { key, runner, installation, id, project: card.project, branch: card.branch, epoch: card.epoch, run: card.run, sessionId: card.sessionId, token, leaseMs: lease };
        });
        if (claim) return claim;
      }
      return null;
    },

    /** False: the claim is no longer the runner's, which must stop working the card. */
    heartbeat(claim) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        state.cards[claim.key].claim.until = now() + lease;
        state.runners[claim.runner] = now();
      });
      return true;
    },

    /**
     * Something the run says to the tracker. `event` names it within the run: a runner that sends it again after a lost answer, or a second
     * runner resuming the same session, posts nothing twice.
     *
     * @returns {boolean} false when the claim is no longer the runner's.
     */
    say(claim, event, write) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        const card = state.cards[claim.key];
        add(state, { ...write, key: `${claim.key}/${card.run}/${event}`, installation: card.installation, card: card.id, sessionId: card.sessionId }, now());
      });
      return true;
    },

    /** The run a token is of, while its claim lasts; else null. */
    runOf(token) {
      const hash = hashOf(token);
      const found = Object.entries(store.state.cards).find(([, card]) => card.claim?.tokenHash === hash && card.claim.until > now());
      if (!found) return null;
      const [key, card] = found;
      return { key, machine: card.claim.runner, person: card.person ?? null, project: card.project ?? null };
    },

    /** A run that met a usage limit: its claim ends, and its card waits until the reset before a runner is given it again. False: the token is of no run. */
    park(token, until) {
      const run = this.runOf(token);
      if (!run) return false;
      store.update((state) => {
        const card = state.cards[run.key];
        card.state = "queued";
        card.notBefore = until;
        delete card.claim;
      });
      return true;
    },

    /** The card `claim` still holds, or null. */
    holds: (claim) => claimed(store.state, claim),

    /** The run's work passed its handoff: the claim ends and the card is the service's to deliver (`delivery.mjs`). */
    handOff(claim, delivery) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        const card = state.cards[claim.key];
        card.state = "delivering";
        card.delivery = delivery;
        delete card.claim;
      });
      return true;
    },

    release(claim) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => endCard(state.cards[claim.key], now()));
      return true;
    },
  };
}
