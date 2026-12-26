// Erasing a person from Vera Code (`../../erasure`): the cards they delegated (with their claims, linked sessions and open questions), their machines as
// runners, what was filed or proposed for them and their preferences. A card with no person is the owner's and is never matched. What is already written
// on the tracker is the tracker's. While the erasure runs, no new card is taken for their address (`isBeingErased`).
import { createHash } from "node:crypto";
import { outcome } from "../../erasure/route.mjs";

const lower = (text) => String(text ?? "").toLowerCase();
const fingerprint = (address) => createHash("sha256").update(lower(address)).digest("hex");

/** Whether a card may not be taken for `person` (an address): their erasure is running. */
export const isBeingErased = (state, person) => Boolean(person) && Object.values(state.erasing ?? {}).some((held) => held.includes(fingerprint(person)));

/**
 * Stops cards being taken for their addresses, or (`release`) lets them again. The hold is the account's, and goes whole: by then the head may
 * send fewer addresses than it was taken for. Only fingerprints are kept.
 */
export function holdPerson({ store }, { userId, addresses }, { release = false } = {}) {
  store.update((state) => {
    const held = { ...state.erasing };
    if (release) delete held[userId];
    else if (addresses.length > 0) held[userId] = [...new Set([...(held[userId] ?? []), ...addresses.map(fingerprint)])];
    if (Object.keys(held).length > 0) state.erasing = held;
    else delete state.erasing;
  });
}

/** How much of them is still here: what erasing again, on a copy, would find. */
export function codeRemaining({ store }, person) {
  const copy = structuredClone(store.state);
  const found = eraseCodePerson({ store: { state: copy, update: (change) => change(copy) } }, person)["delegated-work"];
  return { "delegated-work": found.count ?? 0 };
}

/**
 * @param {{ store: { state: object, update: (change: (state: object) => unknown) => unknown } }} deps
 * @param {{ userId: string, addresses: string[] }} person `addresses` lowercase, as the head signs them
 */
export function eraseCodePerson({ store }, { userId, addresses }) {
  const mine = new Set(addresses.map(lower));
  const theirs = (record) => mine.has(lower(record?.person));
  const count = store.update((state) => {
    let removed = 0;
    const withdraw = (gate) => gate && (state.withdrawn ??= []).push(gate);
    const gone = new Set();
    // A runner is one of their machines: `<account id>/<machine id>`, and it says who it works for.
    const runners = new Set([...Object.keys(state.reports ?? {}), ...Object.keys(state.runners ?? {}), ...Object.keys(state.left ?? {})].filter((id) => id.startsWith(`${userId}/`) || theirs(state.reports?.[id])));
    for (const [key, card] of Object.entries(state.cards ?? {})) {
      if (theirs(card)) {
        if (card.ask && card.ask.answer === undefined) withdraw(card.ask.gate);
        withdraw(card.pr?.waiting?.gate);
        delete state.cards[key];
        gone.add(`${card.installation}\0${card.id}`);
        removed += 1;
        continue;
      }
      // Another person's card one of their machines holds goes back to the queue, with nothing of theirs on it.
      if (runners.has(card.claim?.runner)) {
        card.state = "queued";
        delete card.claim;
        removed += 1;
      }
      if (runners.has(card.holder)) {
        delete card.pinned;
        delete card.holder;
        delete card.session;
        removed += 1;
      }
      if (mine.has(lower(card.again?.person))) delete card.again.person;
    }
    for (const runner of runners) {
      delete state.reports?.[runner];
      delete state.runners?.[runner];
      delete state.left?.[runner];
      removed += 1;
    }
    const keep = (list, test) => {
      const kept = (list ?? []).filter((entry) => !test(entry));
      removed += (list ?? []).length - kept.length;
      return kept;
    };
    if (state.filed) state.filed = keep(state.filed, theirs);
    if (state.outbox) state.outbox = keep(state.outbox, (entry) => gone.has(`${entry.installation}\0${entry.card}`));
    if (state.intake?.inbox) state.intake.inbox = keep(state.intake.inbox, (event) => mine.has(lower(event.email)) || mine.has(lower(event.person)));
    for (const [key, finding] of Object.entries(state.findings ?? {})) {
      if (!theirs(finding)) continue;
      delete state.findings[key];
      removed += 1;
    }
    for (const [key, plan] of Object.entries(state.plans ?? {})) {
      if (!theirs(plan)) continue;
      withdraw(plan.gate);
      delete state.plans[key];
      removed += 1;
    }
    for (const address of mine) {
      if (!state.prefs || !Object.hasOwn(state.prefs, address)) continue;
      delete state.prefs[address];
      removed += 1;
    }
    return removed;
  });
  return { "delegated-work": outcome(count) };
}
