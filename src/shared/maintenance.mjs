// What is changing the installation right now: an update, a `veractl up` or `apply`, a restore, a Settings job. Each holds a file of its own under
// `<state>/maintenance/` with a heartbeat while it works and marks when it ended; the installation's own check (`services/self-monitor`) tells no
// fault while one works, and counts a failure only from when the last one ended. A holder that died stops beating, and one that beats for hours
// is stuck: neither keeps the check quiet.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const BEAT_MS = 20_000;
const DEAD_AFTER_MS = 2 * 60_000;
const LONGEST_MS = 3 * 3600_000;
const FORGET_AFTER_MS = 24 * 3600_000;

/** The heartbeat runs on a thread of its own: `up` and `apply` wait for their commands without letting a timer of theirs fire. */
const BEATING = `
const { workerData: { file, every } } = require("node:worker_threads");
const { writeFileSync } = require("node:fs");
setInterval(() => { try { writeFileSync(file, new Date().toISOString()); } catch {} }, every);
`;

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

/** When a holder was last heard of: its mark's own time, or its thread's later beat. */
const beatOf = (file, mark) => {
  let beat = Date.parse(mark.heartbeat ?? "");
  try {
    const later = Date.parse(readFileSync(`${file}.beat`, "utf8"));
    if (later > beat) beat = later;
  } catch {
    /* no beat yet */
  }
  return beat;
};

const forget = (file) => {
  for (const name of [file, `${file}.beat`]) {
    try {
      rmSync(name, { force: true });
    } catch {
      /* another user's: it expired long ago and counts for nothing */
    }
  }
};

/**
 * Says `what` is changing the installation whose state is `stateDir`, until the returned function is called. A state directory that cannot be
 * written stops nothing: the change goes on, and the check is only not told of it.
 */
export function holdMaintenance(stateDir, what, { now = Date.now, every = BEAT_MS } = {}) {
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
  for (const each of marks(dir)) if (now() - beatOf(each.file, each.mark) > FORGET_AFTER_MS) forget(each.file);
  write();
  const beating = new Worker(BEATING, { eval: true, workerData: { file: `${file}.beat`, every } });
  beating.unref();
  beating.on("error", () => {});
  return () => {
    void beating.terminate();
    write({ endedAt: new Date(now()).toISOString() });
  };
}

/**
 * Until when the check stays quiet, in ms: `now` while something is changing the installation, else when the last change ended (or was last
 * heard of, or gave up its claim), and 0 when none is known.
 *
 * @param {string} dir - `maintenanceDir(stateDir)`, as the check sees it.
 */
export function quietUntil(dir, now = Date.now()) {
  let until = 0;
  for (const { file, mark } of marks(dir)) {
    const beat = beatOf(file, mark);
    const limit = Date.parse(mark.startedAt ?? "") + LONGEST_MS;
    if (!mark.endedAt && now - beat < DEAD_AFTER_MS && now < limit) return now;
    const last = mark.endedAt ? Date.parse(mark.endedAt) : Math.min(beat, limit);
    if (Number.isFinite(last)) until = Math.max(until, Math.min(last, now));
  }
  return until;
}
