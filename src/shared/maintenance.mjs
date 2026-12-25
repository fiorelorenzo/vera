// What is changing the installation right now: an update, a `veractl up` or `apply`, a restore, a Settings job. Each holds a file of its own under
// `<state>/maintenance/` with a heartbeat while it works and marks when it ended; the installation's own check (`services/self-monitor`) tells no
// fault while one works, and counts a failure only from when the last one ended. A holder that died stops beating, and one that beats for hours
// is stuck: neither keeps the check quiet.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BEAT_MS = 20_000;
const DEAD_AFTER_MS = 2 * 60_000;
const LONGEST_MS = 3 * 3600_000;
const FORGET_AFTER_MS = 24 * 3600_000;

export const maintenanceDir = (stateDir) => join(stateDir, "maintenance");

const read = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const marks = (dir) => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => ({ file: join(dir, name), mark: read(join(dir, name)) })).filter((each) => each.mark);
  } catch {
    return [];
  }
};

/**
 * Says `what` is changing the installation whose state is `stateDir`, until the returned function is called. A state directory that cannot be
 * written stops nothing: the change goes on, and the check is only not told of it.
 */
export function holdMaintenance(stateDir, what, { now = Date.now } = {}) {
  const dir = maintenanceDir(stateDir);
  const file = join(dir, `${what}-${randomUUID()}.json`);
  const startedAt = new Date(now()).toISOString();
  const write = (more) => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify({ startedAt, heartbeat: new Date(now()).toISOString(), ...more }), { mode: 0o644 });
      renameSync(`${file}.tmp`, file);
    } catch {
      /* see above */
    }
  };
  for (const each of marks(dir)) if (now() - Date.parse(each.mark.heartbeat ?? 0) > FORGET_AFTER_MS) rmSync(each.file, { force: true });
  write();
  const timer = setInterval(write, BEAT_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    write({ endedAt: new Date(now()).toISOString() });
  };
}

/**
 * Until when the check stays quiet, in ms: `now` while something is changing the installation, else when the last change ended (or was last
 * heard of), and 0 when none is known.
 *
 * @param {string} dir - `maintenanceDir(stateDir)`, as the check sees it.
 */
export function quietUntil(dir, now = Date.now()) {
  let until = 0;
  for (const { mark } of marks(dir)) {
    const beat = Date.parse(mark.heartbeat ?? "");
    if (!mark.endedAt && now - beat < DEAD_AFTER_MS && now - Date.parse(mark.startedAt ?? "") < LONGEST_MS) return now;
    const last = Date.parse(mark.endedAt ?? mark.heartbeat ?? "");
    if (Number.isFinite(last)) until = Math.max(until, Math.min(last, now));
  }
  return until;
}
