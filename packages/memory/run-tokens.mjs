// Per-run bearer tokens for a dispatched worker's memory (docs/design/design-memory-per-person.md, "Coding agents").
//
// The dispatch service issues one token per run, bound to the bank of the person who dispatched it and to the tags the run's writes
// carry (`project:<repo>`), and revokes it when the run is reaped. The gate looks it up by the SHA-256 of the token, so the file
// names on disk are not the credential. A token is a file `<runsDir>/<sha256(token)>.json` (0600) holding
// `{ runId, bank, tags, expiresAt }`; the gate and the dispatch service share the directory, nothing else.
import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN = /^[0-9a-f]{64}$/;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** `~/.local/state/assistant/<tenant id>/memory-runs`: where the dispatch service writes run tokens and the gate reads them. */
export const defaultRunsDir = (tenantId, home = homedir()) => join(home, ".local", "state", "assistant", tenantId, "memory-runs");

/** A new token for `runId`, valid for `ttlMs` from now, reaching `bank` only and adding `tags` to every write. */
export function issueRunToken({ runsDir, runId, bank, tags = [], ttlMs, now = Date.now() }) {
  if (!runsDir || !runId || !bank) throw new Error("run token: runsDir, runId and bank are required");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("run token: ttlMs must be a positive number");
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const file = join(runsDir, `${sha256(token)}.json`);
  writeFileSync(file, JSON.stringify({ runId, bank, tags, expiresAt: now + ttlMs }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

/** Deletes every token of `runId`. A missing directory is nothing to revoke. */
export function revokeRunTokens({ runsDir, runId }) {
  let names;
  try {
    names = readdirSync(runsDir);
  } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      if (JSON.parse(readFileSync(join(runsDir, name), "utf8")).runId !== runId) continue;
      unlinkSync(join(runsDir, name));
      removed += 1;
    } catch {
      // Not ours, or already gone: leave it.
    }
  }
  return removed;
}

/** `{ bank, tags }` for a live token, null for an unknown, malformed, revoked or expired one (an expired file is removed). */
export function lookupRunToken({ runsDir, token, now = Date.now() }) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const file = join(runsDir, `${sha256(token)}.json`);
  let entry;
  try {
    entry = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!(entry.expiresAt > now)) {
    try {
      unlinkSync(file);
    } catch {
      // Another process removed it first.
    }
    return null;
  }
  return { bank: entry.bank, tags: Array.isArray(entry.tags) ? entry.tags : [] };
}
