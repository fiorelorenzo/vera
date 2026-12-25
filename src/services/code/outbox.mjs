// What the service owes the tracker. An entry is stored before the runner is answered, sent in order within its card, and removed only once
// the tracker has it, so a restart loses none. It is never posted twice: its `id` is derived from its `key`, the tracker creates the object
// under that id, and an entry that was already tried is looked up before it is sent again.
import { createHash } from "node:crypto";

/** Writes a tracker's workspace takes from the service in an hour, under Linear's own limit so that a person's tools keep room. */
export const HOURLY_BUDGET = 3000;
const BURST = 30;
const MAX_BACKOFF_MS = 5 * 60_000;
const SENT_TTL_MS = 7 * 24 * 3600_000;
const MAX_FAILURES = 50;
const AUTH_RETRY_MS = 60_000;
const CREATES = new Set(["comment", "activity"]);

/** A UUID v4 derived from the key, so that the same thing has the same id after any restart. */
export function idOf(key) {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${(8 | (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Adds one write to `state.outbox`, inside a store's `update`. A key already waiting or sent adds nothing. An `ephemeral` activity replaces
 * the ones of its card that were never tried: only the latest is worth a request. An `urgent` write goes ahead of every other card's, with
 * what its own card already waits to say before it.
 *
 * @param {{ key: string, installation: string, card: string, kind: "comment" | "activity" | "state" | "archive", ephemeral?: boolean, urgent?: boolean }} write - plus the kind's own fields.
 */
export function add(state, write, now) {
  if (Object.hasOwn(state.sent, write.key) || state.outbox.some((entry) => entry.key === write.key)) return;
  if (write.ephemeral) state.outbox = state.outbox.filter((entry) => !(entry.ephemeral && entry.tried === 0 && entry.card === write.card && entry.installation === write.installation));
  // An adapter that writes sentences of its own (Jira's status comment) says them in the card's language.
  const language = write.language ?? state.cards?.[`${write.installation}:${write.card}`]?.language;
  const entry = { ...write, ...(language ? { language } : {}), id: idOf(write.key), at: now, tried: 0, notBefore: 0 };
  if (!write.urgent) return void state.outbox.push(entry);
  const own = (other) => other.card === write.card && other.installation === write.installation;
  state.outbox = [...state.outbox.filter(own), entry, ...state.outbox.filter((other) => !own(other))];
}

export function createOutbox({ store, tracker, now = Date.now, log = () => {}, hourlyBudget = HOURLY_BUDGET }) {
  const buckets = new Map();
  const spend = (installation) => {
    const at = now();
    const bucket = buckets.get(installation) ?? { tokens: BURST, at };
    bucket.tokens = Math.min(BURST, bucket.tokens + (Math.max(0, at - bucket.at) * hourlyBudget) / 3600_000);
    bucket.at = at;
    buckets.set(installation, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  const settle = (key, change) =>
    store.update((state) => {
      const index = state.outbox.findIndex((entry) => entry.key === key);
      if (index !== -1) change(state, state.outbox[index], index);
    });
  const sent = (key) =>
    settle(key, (state, entry, index) => {
      state.outbox.splice(index, 1);
      state.sent[key] = now();
      delete state.trackers[entry.installation];
      for (const [old, at] of Object.entries(state.sent)) if (now() - at > SENT_TTL_MS) delete state.sent[old];
    });

  /** Sends one entry; false when nothing more of its installation may be sent in this pass. */
  async function send(entry) {
    const { key, installation } = entry;
    const to = tracker(installation);
    const retried = entry.tried > 0;
    // Written down before the call: if the process dies during it, the next one asks before sending again.
    settle(key, (_state, stored) => (stored.tried += 1));
    try {
      if (!(retried && CREATES.has(entry.kind) && (await to.exists(entry)))) await to.write(entry);
      sent(key);
    } catch (error) {
      const kind = error.kind ?? "transient";
      log({ level: "warn", msg: "tracker write failed", installation, kind, write: entry.kind, error: error.message });
      if (kind === "permanent") {
        settle(key, (state, stored, index) => {
          state.outbox.splice(index, 1);
          state.sent[key] = now();
          state.failures = [...state.failures.slice(1 - MAX_FAILURES), { at: now(), installation, card: stored.card, write: stored.kind, error: error.message }];
        });
        return true;
      }
      // A refused token or a spent budget stops the whole installation, not this entry alone.
      if (kind === "auth" || kind === "rate-limited") {
        store.update((state) => (state.trackers[installation] = { problem: kind, until: error.resetAt ?? now() + AUTH_RETRY_MS, since: state.trackers[installation]?.since ?? now(), error: error.message }));
        return false;
      }
      settle(key, (_state, stored) => (stored.notBefore = now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** stored.tried)));
    }
    return true;
  }

  let running = false;
  return {
    /** One pass over what is due. A card's writes go in order: one that waits holds back the later ones of that card only. */
    async flush() {
      if (running) return;
      running = true;
      try {
        const held = new Set();
        const stopped = new Set(Object.entries(store.state.trackers).filter(([, problem]) => problem.until > now()).map(([id]) => id));
        // The next one is picked from the outbox as it is now, so an urgent write added during a pass is sent next.
        const taken = new Set();
        for (let entry; (entry = store.state.outbox.find((waiting) => !taken.has(waiting.key))); ) {
          taken.add(entry.key);
          const card = `${entry.installation}:${entry.card}`;
          if (stopped.has(entry.installation) || held.has(card)) continue;
          if (entry.notBefore > now()) {
            held.add(card);
            continue;
          }
          // An installation the tenant no longer has keeps its writes until it is back.
          if (!tracker(entry.installation)) continue;
          if (!spend(entry.installation)) {
            stopped.add(entry.installation);
            continue;
          }
          if (!(await send(entry))) stopped.add(entry.installation);
          else if (store.state.outbox.some((waiting) => waiting.key === entry.key)) held.add(card);
        }
      } finally {
        running = false;
      }
    },
  };
}
