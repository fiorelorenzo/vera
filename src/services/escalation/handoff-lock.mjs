// The one handoff slot of the box: where its record lives and the critical section that takes it.
//
// `handoff.mjs` runs this file as a child of `flock` (`runLocked`), so the check-and-write is atomic across every process on the box that can ask. It is a file of its
// own, importing nothing but the state machine and Node, because that child starts on every handoff and the person is waiting for the screen: when it was `handoff.mjs`
// itself it loaded the tenant and every module the request path needs before it read one file, which was most of its time. What needs the tenant (the wording of a
// refusal, whether an open handoff was opened for this very person) stays in `handoff.mjs`, which decides it from what this answers.
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { HANDOFF_STATUS, isOpen, ownerIdentity, ownerReplaced, ownerVisible } from "./handoff-state.mjs";
import { redactLink } from "./handoff-link.mjs";

export const STATE_DIR = join(homedir(), ".local/state/agent-handoff");
export const LOCK = join(STATE_DIR, "handoff.lock");
const CURRENT_FILE = join(STATE_DIR, "current.json");
const LOG_FILE = join(STATE_DIR, "handoff.log");
// The slot holds one record, so the previous profile's last handoff is overwritten by the next profile's. The browser shim still has to know, per profile, that a
// handoff ended after its last snapshot, so every write is mirrored under the profile's name.
const BY_PROFILE_DIR = join(STATE_DIR, "by-profile");

export function log(...args) {
  mkdirSync(STATE_DIR, { recursive: true });
  // Whatever is logged, a gated link in it is logged without its token (an error text from the gate broker echoes the task spec, which holds the full link).
  appendFileSync(LOG_FILE, `${new Date().toISOString()} ${redactLink(args.join(" "))}\n`);
}

export function readCurrent() {
  if (!existsSync(CURRENT_FILE)) return null;
  try {
    return JSON.parse(readFileSync(CURRENT_FILE, "utf8"));
  } catch {
    return null;
  }
}

// Write-then-rename: a concurrent reader (a status check, the escalation service's reaper) must never observe a half-written record.
function writeAtomic(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
}

// The screen's own address is one loopback port the handoff's record keeps (`screen`, cleared the moment the handoff reaches a terminal state); nothing outside this
// box is ever handed a link to it (`screen-route.mjs`).
export const profileFile = (profile) => join(BY_PROFILE_DIR, `${encodeURIComponent(profile)}.json`);

export function writeCurrentAtomic(record) {
  writeAtomic(CURRENT_FILE, record);
  writeAtomic(profileFile(record.profile), record);
}

// `process.kill(pid, 0)` alone is not enough: it succeeds against a zombie (already exited, waiting for its parent to `wait()` it) exactly as it does against a running
// process, because the kernel keeps the PID slot until the parent reaps it. Measured 2026-09-15: a handoff's process was `kill -9`'d and `kill -0` still reported it alive
// a full second later, which would have refused every reclaim until something else happened to reap the parent's zombie table. `/proc/<pid>/stat`'s state field is `Z` for
// exactly that case and nothing else, so reading it is the only check that actually answers "is anything still doing this handoff's work", which is the question that
// matters here, not "does this PID number still exist".
export function pidAlive(pid) {
  if (!pid) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field (2nd, in parens) can itself contain spaces or parens, so the state field is found relative to the LAST `)`, not by splitting on spaces from the start.
    const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim();
    const state = afterComm[0];
    return state !== "Z";
  } catch {
    // No /proc entry at all: gone outright, reaped or never existed.
    return false;
  }
}

/**
 * The critical section: read the current record, decide whether it still holds the box, write the new one before the lock is released. Runs inside `flock -x`, so two
 * callers on the box can never both see "nothing open" at once. An open handoff that still holds the box is answered as `{ ok: false, held }` and nothing is written: what
 * to say to the asker (or whether it is theirs to take) is `handoff.mjs`'s.
 * @returns {{ ok: true, record: object } | { ok: false, held: object }}
 */
export function acquireSlot({ profile, reason, requestedBy, timeoutMs, pid, userId }) {
  const existing = readCurrent();
  if (isOpen(existing)) {
    const expired = Date.now() > Date.parse(existing.deadline);
    const ownerGone = ownerVisible(existing) && (!pidAlive(existing.pid) || ownerReplaced(existing));
    if (!expired && !ownerGone) return { ok: false, held: existing };
    const why = expired ? `its deadline (${existing.deadline}) passed` : `its owner process ${existing.pid} is gone`;
    writeCurrentAtomic({ ...existing, screen: null, status: expired ? HANDOFF_STATUS.EXPIRED : HANDOFF_STATUS.INTERRUPTED, resolvedAt: new Date().toISOString(), note: `reclaimed on next request: ${why}` });
    log(`reclaiming stale handoff lock for ${existing.profile}: ${why}`);
  }
  const now = new Date();
  const record = {
    id: randomUUID(),
    profile,
    reason,
    requestedBy,
    ...(userId ? { userId } : {}),
    pid: pid ?? null,
    status: HANDOFF_STATUS.OPEN,
    exposed: false,
    gateId: null,
    runId: null,
    requestedAt: now.toISOString(),
    deadline: new Date(now.getTime() + timeoutMs).toISOString(),
    resolvedAt: null,
    note: null,
    owner: ownerIdentity(pid),
  };
  writeCurrentAtomic(record);
  return { ok: true, record };
}

// The child `flock` runs: the payload is the one argument, the answer the last line of stdout.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(acquireSlot(JSON.parse(process.argv[2])))}\n`);
  } catch (e) {
    process.stderr.write(`${String(e.message || e)}\n`);
    process.exit(1);
  }
}
