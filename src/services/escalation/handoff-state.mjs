// The lifecycle of a handoff record (one per browser profile, `handoff-lock.mjs`) as an
// explicit, small state machine instead of status strings scattered across its writers.
//
//   open        the screen is exposed and nobody has closed it. Covers both "waiting for him to
//               open the link" and "he is driving": nothing here can tell the two apart, so
//               every rule that cares treats them as one.
//   resumed     he answered; the link was revoked and the run went on.
//   closed      closed without his answer (Vera's `end_handoff`, or a setup failure).
//   expired     the deadline passed with no answer; the link was revoked.
//   interrupted the process that asked for it is gone (a restart, a kill, a reboot), so nothing
//               is left to wait for his answer; the link was revoked by whoever noticed.
//
// Only `open` is active. Every other state is terminal, and a terminal record is never moved
// again, which is what `updateRecord` in handoff.mjs already relied on implicitly.
import { readFileSync, readlinkSync } from "node:fs";

export const HANDOFF_STATUS = Object.freeze({
  OPEN: "open",
  RESUMED: "resumed",
  CLOSED: "closed",
  EXPIRED: "expired",
  INTERRUPTED: "interrupted",
});

const TERMINAL = new Set([
  HANDOFF_STATUS.RESUMED,
  HANDOFF_STATUS.CLOSED,
  HANDOFF_STATUS.EXPIRED,
  HANDOFF_STATUS.INTERRUPTED,
]);

export function isOpen(record) {
  return record?.status === HANDOFF_STATUS.OPEN;
}

/** open -> any terminal state; a terminal state never moves. */
export function canTransition(from, to) {
  return from === HANDOFF_STATUS.OPEN && TERMINAL.has(to);
}

// A PID alone does not identify a process across a reboot or a long uptime: after a reboot the
// numbers restart low, and the dispatch service's old PID is quite likely to be handed to some
// unrelated process, which `kill -0` would then report as "the owner is alive" and the link
// would stay exposed to its deadline. The kernel's boot id plus the process start time (field 22
// of /proc/<pid>/stat, in clock ticks since boot) name one process for good.
//
// A compose install runs the process that asks for a handoff (dispatch) and the one that reaps it (escalation) in containers of
// their own, each with its own PID namespace: the asker's PID means nothing to the reaper, and `/proc/<pid>` there is some other
// process or none. The record therefore carries the PID namespace it was written in, and a reader in another one cannot tell
// whether the owner lives: it leaves the handoff to its deadline instead of closing it for an owner it cannot see.
const pidNamespaceOf = (procRoot) => {
  try {
    return readlinkSync(`${procRoot}/self/ns/pid`);
  } catch {
    return null;
  }
};

/** False when the record was written in another PID namespace than this process's: whether its owner lives is not something this process can see. */
export function ownerVisible(record, { procRoot = "/proc" } = {}) {
  const written = record?.owner?.pidNs;
  if (!written) return true;
  const mine = pidNamespaceOf(procRoot);
  return !mine || mine === written;
}

export function ownerIdentity(pid, { procRoot = "/proc" } = {}) {
  if (!pid) return null;
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    // Fields after the comm, which can itself hold spaces and parens: state is index 0 here,
    // so field 22 (starttime) is index 19.
    const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
    const bootId = readFileSync(`${procRoot}/sys/kernel/random/boot_id`, "utf8").trim();
    return { bootId, start: rest[19] ?? null, pidNs: pidNamespaceOf(procRoot) };
  } catch {
    return null;
  }
}

/** True when `record.owner` was captured and the process now behind `record.pid` differs. A
 * record with no captured identity (written before this field existed) never mismatches. */
export function ownerReplaced(record, opts) {
  if (!record?.owner) return false;
  const now = ownerIdentity(record.pid, opts);
  return !now || now.bootId !== record.owner.bootId || now.start !== record.owner.start;
}

/** The open ones of these records: at most one a profile. */
export function openHandoffs(records) {
  return records.filter(isOpen);
}

/** What the panel shows of an open handoff somebody asked the person for: its reason and steps. A screen they took themselves says nothing. */
export const askedOf = (record) => (record.requestedBy === "person" ? {} : { asked: { reason: record.reason, steps: record.steps ?? [] } });
