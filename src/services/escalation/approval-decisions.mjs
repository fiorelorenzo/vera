// LOR-515: a gate that reached the phone is answered once.
//
// Nothing spent the answer, so a duplicate delivery (or a second tap racing the first) could resolve
// a gate twice. The first valid answer claims the decision synchronously, before any await, so two
// concurrent requests cannot both pass, and the record carries `resolvedAt` so a later one is refused.
//
// LOR-585, LOR-673: who may answer is no longer decided here. The answer is given in the head's own card
// (`head-gate-route.mjs`, `head-ask-route.mjs`), behind the signed-in session and the signed identity, so
// there is no actor to compare any more.
//
// A resolve that throws releases the claim, so he can answer again, except `ALREADY_RESOLVED`
// (somebody else's answer already landed), which is reported as "already-answered".

/** Pure: is the gate still unanswered. `claimed` is true while another answer for the same gate is
 * being resolved. */
export function authorizeDecision({ record, claimed }) {
  if (record.resolvedAt || claimed) return { ok: false, reason: "already-answered" };
  return { ok: true };
}

/**
 * Runs one answer against a gate record. `claims` is the process's in-flight set (memory only: a
 * claim that outlived a crash would leave the gate unanswerable); `resolve()` performs the gate
 * resolution and `save()` persists the record. Returns "resolved" or "already-answered"; a resolve
 * that throws releases the claim and rethrows.
 */
export async function decideGate({ gateId, record, claims, resolve, save, now = () => new Date().toISOString() }) {
  const verdict = authorizeDecision({ record, claimed: claims.has(gateId) });
  if (!verdict.ok) return verdict.reason;
  claims.add(gateId); // synchronous: the claim lands before the first await below
  try {
    await resolve();
    record.resolvedAt = now();
    save();
  } catch (e) {
    // Another process answered the gate first (the store's exclusive create lost the race): that
    // is an answer given, not a failure. It is recorded so the gate is not offered again, and the
    // caller reports it exactly as it reports a second tap.
    if (e?.code !== "ALREADY_RESOLVED") throw e;
    record.resolvedAt = now();
    save();
    return "already-answered";
  } finally {
    claims.delete(gateId);
  }
  return "resolved";
}
