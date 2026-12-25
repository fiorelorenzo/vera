// The broker's record of what it has handed out: leases and the tokens of sandbox jobs. One small JSON file (0600, written whole by a temp file and a rename after every
// change), read once when the broker starts, so a restart of the broker (an `up` that recreates its container in the middle of a run) loses no lease and, above all, forgets no
// revocation. It holds no secret value and no secret token: a lease is named by an id the principal that holds it must still prove itself for, and a job token is kept as the
// SHA-256 of the token, never the token.
//
// A lease that ended (expired, revoked or released) stays listed for `KEEP_ENDED_MS`, so the Settings area can say what happened, and is dropped after that. What happened over the
// long run is the audit chain's to say (`access` in `leases.mjs` reads it), not this file's. An approval (a person's yes to a lease, once or standing for 30 days) is kept the same way.
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../../secrets/vault.mjs";

export const KEEP_ENDED_MS = 24 * 60 * 60_000;

/** @param {{ file: string, now?: () => number }} options */
export function openLedger({ file, now = Date.now }) {
  let state = { leases: {}, jobs: {}, approvals: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    state = { leases: parsed.leases ?? {}, jobs: parsed.jobs ?? {}, approvals: parsed.approvals ?? {} };
  } catch (err) {
    if (err?.code !== "ENOENT") throw new Error(`broker: the ledger ${file} does not read (${err.message}); it is not replaced, because it holds the revocations`);
  }

  const prune = () => {
    const horizon = now() - KEEP_ENDED_MS;
    for (const [id, lease] of Object.entries(state.leases)) if ((lease.endedAt ?? Infinity) < horizon) delete state.leases[id];
    for (const [id, approval] of Object.entries(state.approvals)) if ((approval.endedAt ?? Infinity) < horizon) delete state.approvals[id];
    for (const [id, job] of Object.entries(state.jobs)) if ((job.endedAt ?? job.expiresAt) < horizon) delete state.jobs[id];
  };
  const save = () => {
    prune();
    writeFileAtomic(file, JSON.stringify(state));
  };

  return {
    lease: (id) => state.leases[id] ?? null,
    leases: () => Object.values(state.leases),
    putLease(lease) {
      state.leases[lease.id] = lease;
      save();
      return lease;
    },
    /** Merges `patch` into a lease and saves; the lease, or null when there is none. */
    patchLease(id, patch) {
      const lease = state.leases[id];
      if (!lease) return null;
      Object.assign(lease, patch);
      save();
      return lease;
    },
    /** Several leases at once, in one write. */
    patchLeases(ids, patch) {
      for (const id of ids) if (state.leases[id]) Object.assign(state.leases[id], patch);
      save();
    },
    approval: (id) => state.approvals[id] ?? null,
    approvals: () => Object.values(state.approvals),
    putApproval(approval) {
      state.approvals[approval.id] = approval;
      save();
      return approval;
    },
    patchApproval(id, patch) {
      const approval = state.approvals[id];
      if (!approval) return null;
      Object.assign(approval, patch);
      save();
      return approval;
    },
    /** Drops every lease, approval and job token of one person (being erased); how many records. The audit chain keeps what happened, without their name. */
    forget(person) {
      let count = 0;
      for (const [set, who] of [[state.leases, (lease) => lease.holder?.person], [state.approvals, (approval) => approval.person], [state.jobs, (job) => job.person]]) {
        for (const [id, record] of Object.entries(set)) {
          if (who(record) !== person) continue;
          delete set[id];
          count += 1;
        }
      }
      if (count > 0) save();
      return count;
    },
    job: (id) => state.jobs[id] ?? null,
    jobs: () => Object.values(state.jobs),
    jobByHash: (hash) => Object.values(state.jobs).find((job) => job.hash === hash) ?? null,
    putJob(job) {
      state.jobs[job.job] = job;
      save();
      return job;
    },
    patchJob(id, patch) {
      const job = state.jobs[id];
      if (!job) return null;
      Object.assign(job, patch);
      save();
      return job;
    },
  };
}
