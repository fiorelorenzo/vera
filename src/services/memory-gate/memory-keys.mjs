// A person's memory keys (LOR-900): the bearer their own coding agents (omp, Claude Code, Codex), on this machine or another one, present to reach
// that person's archive and nothing else. Made and revoked on the head's memory page, which asks the gate (`gate.mjs`, `/keys/<bank>`) on the
// person's behalf; the gate is the one holder and the one checker.
//
// A key is `mk_` + 32 random bytes as hex. It is stored as `<dir>/<sha256(key)>.json` (0600) holding `{ id, bank, name, prefix, createdAt }`,
// written once and never rewritten, and its last use as `<sha256(key)>.used` (an ISO time), a separate file so that recording a use can never bring a
// revoked key back (rewriting the key's own file could, racing its deletion). A file name is not the credential and the key itself is never written anywhere: the person sees it once, when it is made. Like a run token
// (`run-tokens.mjs`) it is bound to one bank and adds no tags; unlike one it does not expire, it is revoked by deleting it.
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const KEY_PATTERN = /^mk_[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{12}$/;
export const MAX_KEYS_PER_BANK = 20;
const MAX_NAME = 60;
/** How often a key's `lastUsedAt` is written: a recall in a loop must not rewrite a file per request. */
const TOUCH_EVERY_MS = 60_000;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** `~/.local/state/assistant/<tenant id>/memory-keys`, beside the cleanup's state (both are the gate's, and a backup carries the directory). */
export const defaultKeysDir = (tenantId, home = homedir()) => join(home, ".local", "state", "assistant", tenantId, "memory-keys");

export class KeyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const usedFile = (keyFile) => keyFile.replace(/\.json$/, ".used");

function lastUse(keyFile) {
  try {
    return readFileSync(usedFile(keyFile), "utf8").trim() || null;
  } catch {
    return null;
  }
}

const publicView = ({ id, name, prefix, createdAt }, lastUsedAt) => ({ id, name, prefix, createdAt, lastUsedAt: lastUsedAt ?? null });

/** The keys under `dir`, as `{ file, entry }`; a missing directory is none, an unreadable file is skipped. */
function entries(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    try {
      out.push({ file: join(dir, name), entry: JSON.parse(readFileSync(join(dir, name), "utf8")) });
    } catch {
      // Half-written by a crash, or not ours: not a key.
    }
  }
  return out;
}

/** The keys that reach `bank`, newest first, without their secret. */
export function listKeys({ dir, bank }) {
  return entries(dir)
    .filter(({ entry }) => entry.bank === bank)
    .map(({ file, entry }) => publicView(entry, lastUse(file)))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** A new key for `bank` named `name`: `{ key, token }`, the token returned this once. 400 for a bad name, 409 at the limit. */
export function createKey({ dir, bank, name, now = Date.now() }) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (clean === "" || clean.length > MAX_NAME || /[\u0000-\u001f\u007f]/.test(clean)) throw new KeyError(400, `a key's name is 1 to ${MAX_NAME} characters`);
  if (listKeys({ dir, bank }).length >= MAX_KEYS_PER_BANK) throw new KeyError(409, `an archive has at most ${MAX_KEYS_PER_BANK} keys: revoke one first`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = `mk_${randomBytes(32).toString("hex")}`;
  const entry = { id: randomBytes(6).toString("hex"), bank, name: clean, prefix: token.slice(0, 11), createdAt: new Date(now).toISOString() };
  writeFileSync(join(dir, `${sha256(token)}.json`), JSON.stringify(entry), { mode: 0o600, flag: "wx" });
  return { key: publicView(entry), token };
}

/** Revokes the key `id` of `bank`; 404 when `bank` has no such key (another bank's key is not found either). */
export function revokeKey({ dir, bank, id }) {
  if (!ID.test(String(id))) throw new KeyError(404, "no such key");
  const found = entries(dir).find(({ entry }) => entry.bank === bank && entry.id === id);
  if (!found) throw new KeyError(404, "no such key");
  unlinkSync(found.file);
  try {
    unlinkSync(usedFile(found.file));
  } catch {
    // Never used.
  }
}

/** `{ bank }` for a live key, null for anything else. Writes `lastUsedAt` at most once a minute. */
export function lookupKey({ dir, token, now = Date.now() }) {
  if (typeof token !== "string" || !KEY_PATTERN.test(token)) return null;
  const file = join(dir, `${sha256(token)}.json`);
  let entry;
  try {
    entry = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (typeof entry.bank !== "string" || entry.bank === "") return null;
  const last = Date.parse(lastUse(file) ?? "");
  if (!(last > now - TOUCH_EVERY_MS)) {
    try {
      writeFileSync(usedFile(file), new Date(now).toISOString(), { mode: 0o600 });
    } catch {
      // A key revoked in between, or a read-only directory: the request is still answered.
    }
  }
  return { bank: entry.bank };
}
