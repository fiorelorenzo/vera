const { createHash } = require('crypto');

/**
 * Product patch: a decision the resume route has already applied is answered the same way when it
 * arrives again (docs/develop/head/approvals.md, "Answering once").
 *
 * The first submit of a card consumes the paused action (a one-way CAS), so a second submit of the
 * same decision (a retry after a timed-out acknowledgement, a second tab, a card re-rendered from a
 * replayed pause) finds the action spent and was answered 409, which the client shows as "expired or
 * already handled" although the person's own answer had just been applied. This remembers, per
 * paused action, a digest of what was decided; a repeat of exactly that decision is acknowledged as
 * the success it already was, and anything else (another decision, another action, an expired
 * action nobody answered) still gets the 409.
 *
 * In memory and bounded, like the escalation service's own record of the same answers: a restart
 * forgets it, which only brings back the 409 for a repeat that crosses the restart.
 */

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;

/** key -> { digest, at } */
const applied = new Map();

const keyOf = ({ userId, streamId, createdAt, actionId }) =>
  `${userId}\u0000${streamId}\u0000${createdAt}\u0000${actionId}`;

/** Key-sorted JSON, so two bodies that say the same thing digest the same however the client ordered them. */
const canonical = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value != null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

/** What the person decided; only the digest is kept, never the decision or its text. */
const digestOf = (body) =>
  createHash('sha256')
    .update(
      canonical({
        decisions: body?.decisions ?? null,
        answer: body?.answer ?? null,
        answers: body?.answers ?? null,
        /** TENANT-ONLY: a message is also decided by writing, in part, or by its card's button. */
        typed: body?.typed ?? null,
        partial: body?.partial ?? null,
        card: body?.card ?? null,
        note: body?.note ?? null,
      }),
    )
    .digest('hex');

const sweep = (now) => {
  for (const [key, entry] of applied) {
    if (entry.at + TTL_MS <= now) {
      applied.delete(key);
    }
  }
  while (applied.size > MAX_ENTRIES) {
    applied.delete(applied.keys().next().value);
  }
};

/** Remember that this decision was applied to this paused action. Never throws. */
function recordApplied(identity, body, now = Date.now()) {
  if (!identity?.actionId) {
    return;
  }
  sweep(now);
  applied.set(keyOf(identity), { digest: digestOf(body), at: now });
}

/** Whether exactly this decision was already applied to this paused action. */
function wasApplied(identity, body, now = Date.now()) {
  if (!identity?.actionId) {
    return false;
  }
  const entry = applied.get(keyOf(identity));
  return entry != null && entry.at + TTL_MS > now && entry.digest === digestOf(body);
}

/** The decision was claimed but the run did not start (a stale schedule): it was not applied after all. */
function forgetApplied(identity) {
  if (identity?.actionId) {
    applied.delete(keyOf(identity));
  }
}

/** Test seam. */
function clearApplied() {
  applied.clear();
}

module.exports = { recordApplied, forgetApplied, wasApplied, clearApplied, TTL_MS };
