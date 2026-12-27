// The handoff records, one per browser profile, and the critical section that opens one.
//
// A profile has one display, one deadline and one control state, so it holds at most one open handoff; any number of profiles can
// hold one each. `handoff.mjs` runs this file as a child of `flock` (`runLocked`), so the check-and-write is atomic across every
// process on the box that can ask. It is a file of its own, importing nothing but the state machine and Node, because that child
// starts on every handoff and the person is waiting for the screen: when it was `handoff.mjs` itself it loaded the tenant and
// every module the request path needs before it read one file, which was most of its time. What needs the tenant (the wording of a
// refusal, whether an open handoff was opened for this very person) stays in `handoff.mjs`, which decides it from what this answers.
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ownedBy } from "../../tenant/scope.mjs";
import { HANDOFF_STATUS, isOpen, ownerIdentity, ownerReplaced, ownerVisible } from "./handoff-state.mjs";
import { redactLink } from "./handoff-link.mjs";

export const STATE_DIR = join(homedir(), ".local/state/agent-handoff");
export const LOCK = join(STATE_DIR, "handoff.lock");
// What a release before the per-profile records wrote. It is never read for a decision: every write of it was mirrored under the
// profile's name, which is the record now, and the file itself goes once its own deadline has passed (`retireLegacyRecord`).
const LEGACY_FILE = join(STATE_DIR, "current.json");
const LOG_FILE = join(STATE_DIR, "handoff.log");
const BY_PROFILE_DIR = join(STATE_DIR, "by-profile");

export function log(...args) {
  mkdirSync(STATE_DIR, { recursive: true });
  // Whatever is logged, a gated link in it is logged without its token (an error text from the gate broker echoes the task spec, which holds the full link).
  appendFileSync(LOG_FILE, `${new Date().toISOString()} ${redactLink(args.join(" "))}\n`);
}

export const profileFile = (profile) => join(BY_PROFILE_DIR, `${encodeURIComponent(profile)}.json`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** The latest record on a profile, whatever state it is in; null when it has none that can be read. */
export const readRecord = (profile) => readJson(profileFile(profile));

/** The latest record of every profile that ever had one. */
export function listRecords() {
  let names;
  try {
    names = readdirSync(BY_PROFILE_DIR);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".json")).map((name) => readJson(join(BY_PROFILE_DIR, name))).filter(Boolean);
}

// Write-then-rename: a concurrent reader (a status check, the escalation service's reaper) must never observe a half-written record.
// The screen's own address is one loopback port the handoff's record keeps (`screen`, cleared the moment the handoff reaches a
// terminal state); nothing outside this box is ever handed a link to it (`screen-route.mjs`).
export function writeRecord(record) {
  const file = profileFile(record.profile);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Removes a leftover single record once it is past its deadline, or unreadable. */
export function retireLegacyRecord(now = Date.now()) {
  if (Date.parse(readJson(LEGACY_FILE)?.deadline) > now) return;
  try {
    unlinkSync(LEGACY_FILE);
  } catch {
    // None there, which is the usual case.
  }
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
 * The critical section: read the profile's record, decide whether it still holds the profile, write the new one before the lock is released. Runs inside `flock -x`, so two
 * callers on the box can never both see "nothing open" at once. An open handoff that still holds the profile is answered as `{ ok: false, held }` and nothing is written: what
 * to say to the asker (or whether it is theirs to take) is `handoff.mjs`'s.
 * @returns {{ ok: true, record: object } | { ok: false, held: object }}
 */
export function acquireSlot({ profile, reason, steps, requestedBy, timeoutMs, pid, userId }) {
  const existing = readRecord(profile);
  if (isOpen(existing)) {
    const expired = Date.now() > Date.parse(existing.deadline);
    const ownerGone = ownerVisible(existing) && (!pidAlive(existing.pid) || ownerReplaced(existing));
    if (!expired && !ownerGone) return { ok: false, held: existing };
    const why = expired ? `its deadline (${existing.deadline}) passed` : `its owner process ${existing.pid} is gone`;
    writeRecord({ ...existing, screen: null, status: expired ? HANDOFF_STATUS.EXPIRED : HANDOFF_STATUS.INTERRUPTED, resolvedAt: new Date().toISOString(), note: `reclaimed on next request: ${why}` });
    log(`reclaiming stale handoff for ${existing.profile}: ${why}`);
  }
  const now = new Date();
  const record = {
    id: randomUUID(),
    profile,
    reason,
    ...(steps ? { steps } : {}),
    requestedBy,
    ...ownedBy(userId),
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
  writeRecord(record);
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
