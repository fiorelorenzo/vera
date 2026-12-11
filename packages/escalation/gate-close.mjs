// LOR-600: when a gate's notification is taken off his devices.
//
// A gate reaches his phone and his desktop as a push under `gate-<id>` (`gate-delivery.mjs`). It
// is answered in the head, or it expires with its run; whichever it was,
// the notification has no reason to stay on the other devices. `server.mjs` keeps a record per
// pushed gate (`postedGates`); this file decides, from that record, which ones are due a close and
// sends it. Pure but for the `close` it is handed, so the rules are testable without the service.
import { MAX_TAGS_PER_CLOSE, gateTag } from "@assistant/core/push-tags.mjs";

/**
 * The `closedAt` a record loaded from disk should start with. Only a record from before the close
 * existed (no `tag`) is judged here: it was either answered (`resolvedAt`: its notification was
 * closed by hand or is long gone) or is older than `windowMs` (a phone has dropped it by itself),
 * and neither is chased with a close on the first poll after the upgrade. A record that carries a
 * `tag` is from this version on and keeps only the `closedAt` it was given: an answered gate whose
 * close failed (the push service was down) is retried after a restart, not forgotten.
 * Returns undefined for a record that stays open.
 */
export function closedAtOnLoad(rec, now, windowMs) {
  if (rec.closedAt) return rec.closedAt;
  if (rec.tag) return undefined;
  if (rec.resolvedAt) return rec.resolvedAt;
  const postedAt = Date.parse(rec.postedAt);
  return Number.isFinite(postedAt) && now - postedAt > windowMs ? rec.postedAt : undefined;
}

/**
 * The pushed gates whose close is due: delivered (a record without a `decisionId` never reached a
 * device), not yet closed, and not in `seen`, the gates still pending this pass. The caller passes
 * a `seen` from a pass where every run listed cleanly; otherwise a run whose listing failed would
 * look like all its gates had resolved.
 */
export function gatesDueForClose(postedGates, seen) {
  return Object.entries(postedGates).filter(([gateId, rec]) => rec.decisionId && !rec.silent && !rec.closedAt && !seen.has(gateId));
}

/**
 * Sends the close for `entries` (`[gateId, record]` pairs), `MAX_TAGS_PER_CLOSE` tags to a push, one person's
 * gates at a time (a record's `userId`, LOR-637: the close goes to the devices the gate was pushed to), and stamps `closedAt` on the records that went out so it is sent once. A close that throws leaves
 * its records open for the next pass. `save` persists the records after each chunk.
 * Resolves with how many gates were closed.
 */
export async function closeGates(entries, { close, save, log = () => {}, now = () => new Date().toISOString() }) {
  // Grouped by recipient, in the order each first appears.
  const groups = new Map();
  for (const entry of entries) {
    const userId = entry[1].userId ?? null;
    groups.set(userId, [...(groups.get(userId) ?? []), entry]);
  }
  let closed = 0;
  for (const [userId, group] of groups) {
    for (let i = 0; i < group.length; i += MAX_TAGS_PER_CLOSE) {
      const chunk = group.slice(i, i + MAX_TAGS_PER_CLOSE);
      try {
        const tags = chunk.map(([gateId, rec]) => rec.tag ?? gateTag(gateId));
        await (userId ? close(tags, { userId }) : close(tags));
      } catch (e) {
        log(`could not close the notification of ${chunk.length} gate(s): ${e.message}`);
        continue;
      }
      const closedAt = now();
      for (const [, rec] of chunk) rec.closedAt = closedAt;
      save();
      closed += chunk.length;
    }
  }
  return closed;
}
