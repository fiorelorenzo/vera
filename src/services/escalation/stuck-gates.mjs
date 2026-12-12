// LOR-493: a gate the escalation service cannot deliver used to fail silently. The anchor
// issue behind every handoff (and, then, browser confirmation) was auto-archived on 2026-09-17, after
// which each pending gate logged `Linear issue not found` every 7 seconds (about 149,000 lines)
// while no notification reached his phone and `doctor` stayed green. This remembers which
// gates are failing to deliver and since when, so `/health` can say so and `doctor` can fail on it
// (LOR-585: the failures are now a push no device took, or a gate the service cannot route).
//
// A gate that fails once is noise (a blip); one still failing after `afterMs` is a
// route that is broken, which is what `report()` returns.

export function createStuckGates({ afterMs = 60_000, now = Date.now } = {}) {
  const failing = new Map();
  return {
    /** Returns true when this is worth a log line: the first failure of a gate, or a new reason. */
    failed(gateId, error) {
      const known = failing.get(gateId);
      if (known?.error === error) return false;
      failing.set(gateId, { since: known?.since ?? now(), error });
      return true;
    },
    cleared(gateId) {
      failing.delete(gateId);
    },
    /** Forgets every gate not in `pendingIds`: a resolved or expired gate is no longer stuck. */
    prune(pendingIds) {
      for (const id of failing.keys()) if (!pendingIds.has(id)) failing.delete(id);
    },
    report() {
      const t = now();
      return [...failing]
        .filter(([, f]) => t - f.since >= afterMs)
        .map(([gate, f]) => ({ gate, since: new Date(f.since).toISOString(), error: f.error }));
    },
  };
}
