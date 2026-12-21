// How often each browser profile met a bot challenge, for Settings, Browsers: the owner of a profile that is challenged too often sets it headed (`containerBrowser.headed`).
//
// The browser gate raises one handoff per wall (`browser-gate-route.mjs`, `challenge`: a detection while that profile's handoff is open or cooling down is the same wall and is not
// counted again) and writes each one here, one JSON line `{ ts, profile }` per detection. The decision log is not the source: it rotates by size and holds every browser call, so a busy
// week would push the challenges out of it. This file holds nothing else and is cut down to the last `WINDOW_MS`, and to the newest `KEEP_ROWS` rows, whenever it grows past `PRUNE_BYTES`, so it stays a few tens of kilobytes. The gate counts a profile at most once per cooldown window. The
// escalation service is the only writer; the Settings service reads it, from the same state directory (the decision log is shared the same way).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** What Settings shows: the detections of the last 7 days. */
export const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_BYTES = 64 * 1024;
// What a prune keeps at most (the newest rows): the file stays a few tens of kilobytes however fast the detections come, and a prune that leaves it under `PRUNE_BYTES` is not run again at the next record.
const KEEP_ROWS = 500;

export function defaultChallengeFile() {
  return process.env.BROWSER_CHALLENGE_LOG || join(homedir(), ".local/state/agent-escalation/browser-challenges.jsonl");
}

function rowsOf(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row?.profile === "string" && Number.isFinite(Date.parse(row.ts))) rows.push({ ts: Date.parse(row.ts), profile: row.profile });
    } catch {
      // a torn line is skipped: this is read to answer a question
    }
  }
  return rows;
}

/**
 * The detections of the last `windowMs`, per profile: `{ <profile>: <count> }` (a profile with none is absent). A file that does not exist is no detections.
 * @param {string} file
 * @param {{ now?: () => number, windowMs?: number }} [opts]
 */
export function challengeCounts(file, { now = Date.now, windowMs = WINDOW_MS } = {}) {
  const since = now() - windowMs;
  const counts = {};
  for (const { ts, profile } of rowsOf(file)) if (ts >= since) counts[profile] = (counts[profile] ?? 0) + 1;
  return counts;
}

/**
 * The writer. `record` never throws: a detection that could not be counted is no reason to refuse the handoff it raises.
 * @param {{ file?: string, now?: () => number, windowMs?: number }} [opts]
 */
export function createChallengeLog({ file = defaultChallengeFile(), now = Date.now, windowMs = WINDOW_MS } = {}) {
  return {
    file,
    /** @param {string} profile @returns {boolean} whether it was written */
    record(profile) {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        appendFileSync(file, `${JSON.stringify({ ts: new Date(now()).toISOString(), profile: String(profile).slice(0, 80) })}\n`, { mode: 0o600 });
        if (statSync(file).size > PRUNE_BYTES) {
          const since = now() - windowMs;
          const kept = rowsOf(file).filter((row) => row.ts >= since).slice(-KEEP_ROWS).map((row) => `${JSON.stringify({ ts: new Date(row.ts).toISOString(), profile: row.profile })}\n`).join("");
          const tmp = `${file}.${process.pid}.tmp`;
          writeFileSync(tmp, kept, { mode: 0o600 });
          renameSync(tmp, file);
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}
