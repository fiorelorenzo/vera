// Erasing a person from Vera Code (`../../erasure`): the cards they delegated (with their claims, linked sessions and open questions), their machines as
// runners, what was filed or proposed for them and their preferences. A card with no person is the owner's and is never matched. What is already written
// on the tracker is the tracker's.
import { outcome } from "../../erasure/route.mjs";

const lower = (text) => String(text ?? "").toLowerCase();

/**
 * @param {{ store: { state: object, update: (change: (state: object) => unknown) => unknown } }} deps
 * @param {{ userId: string, email: string }} person `email` lowercase, as the head signs it
 */
export function eraseCodePerson({ store }, { userId, email }) {
  const theirs = (record) => lower(record?.person) === email;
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
      if (lower(card.again?.person) === email) delete card.again.person;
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
    if (state.intake?.inbox) state.intake.inbox = keep(state.intake.inbox, (event) => lower(event.email) === email || lower(event.person) === email);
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
    if (state.prefs && Object.hasOwn(state.prefs, email)) {
      delete state.prefs[email];
      removed += 1;
    }
    return removed;
  });
  return { "delegated-work": outcome(count) };
}
