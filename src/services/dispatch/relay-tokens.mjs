// Per-run tokens for the agents' model relay (LOR-811, `agent-relay.mjs`). A coding agent in a container of the compose install spends the accounts of the subscription pool
// its person holds, and the only thing it is given for that is one of these: a random token bound to the run, the person's user id and email, and nothing of the proxy.
//
// The dispatch service issues a token when the run starts and revokes it when the run ends (the same two moments as the run's memory token, `run-memory.mjs`). A token is a file
// `<dir>/<sha256(token)>.json` (0600) holding `{ runId, userId, email, expiresAt }`, so the file names on disk are not the credential. It is a store of its own, not the memory
// gate's `memory-runs`: a token that reaches the gate (an omp configuration file carries one) must never be a way to spend a plan, and the other way round.
//
// What a token cannot do: name another person. The identity the relay signs for the Settings service is built from the file, never from the request, so a token of person A can
// only ever ask for person A's accounts, and a revoked, expired or unknown token is refused before anything is asked.
import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN = /^[0-9a-f]{64}$/;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** A token outlives its run only until it is revoked; this is the cap for one whose end nobody records. */
export const RELAY_TOKEN_TTL_MS = 24 * 60 * 60_000;

/** `~/.local/state/assistant/<tenant id>/agent-relay-runs`: where the dispatch service writes the tokens and its relay reads them (one process family, one home). */
export const defaultRelayDir = (tenantId, home = homedir()) => join(home, ".local", "state", "assistant", tenantId, "agent-relay-runs");

/** A new token for `runId`, bound to the person it was issued for, valid for `ttlMs` from now. Throws on a person with no usable user id or email, which the identity the relay signs could not carry. */
export function issueRelayToken({ dir, runId, userId, email, ttlMs = RELAY_TOKEN_TTL_MS, now = Date.now() }) {
  if (!dir || !runId) throw new Error("relay token: dir and runId are required");
  if (typeof userId !== "string" || !UID.test(userId)) throw new Error("relay token: the run's person has no usable user id");
  if (typeof email !== "string" || !EMAIL.test(email.trim())) throw new Error("relay token: the run's person has no usable email address");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("relay token: ttlMs must be a positive number");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const file = join(dir, `${sha256(token)}.json`);
  writeFileSync(file, JSON.stringify({ runId, userId, email: email.trim().toLowerCase(), expiresAt: now + ttlMs }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

/** Deletes every token of `runId`. A missing directory is nothing to revoke. */
export function revokeRelayTokens({ dir, runId }) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      if (JSON.parse(readFileSync(join(dir, name), "utf8")).runId !== runId) continue;
      unlinkSync(join(dir, name));
      removed += 1;
    } catch {
      // Not ours, or already gone: leave it.
    }
  }
  return removed;
}

/** `{ runId, userId, email }` for a live token, null for an unknown, malformed, revoked or expired one (an expired file is removed). */
export function lookupRelayToken({ dir, token, now = Date.now() }) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const file = join(dir, `${sha256(token)}.json`);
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
  if (typeof entry.userId !== "string" || typeof entry.email !== "string") return null;
  return { runId: entry.runId, userId: entry.userId, email: entry.email };
}
