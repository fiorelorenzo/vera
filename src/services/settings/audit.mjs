// The audit trail of the Settings service: who did what, when, to what, and how it ended. One JSON object per
// line, appended only, mode 0600, outside the tenant's repository (a credential change has no commit to show it, and a
// refused attempt has no commit at all). A value is never recorded: not a credential's, not a changed setting's (the commit
// holds those); the detail of an entry is names, paths and counts.
//
// The chain. Each entry carries the MAC of the one before it and its own MAC, `HMAC-SHA256(key, entry)`, with a key kept in a
// file of its own (`keyFile`, 0600, created with the first entry) that is not the audit file: rewriting the file, or truncating it
// and starting over, cannot be hidden by someone who can write the file but not read the key. An entry written before the key
// existed (`v` absent) is checked with a plain hash, as it was written.
//
// Writers. The service and `veractl config` both append. Every append takes a lock on the file and reads the last line under
// it, so two writers produce one chain; nothing is kept in memory between appends.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { withLock, writeFileAtomic } from "../../secrets/vault.mjs";

const SECRETISH = /value|secret|password|token|key|bearer|authorization/i;
const GENESIS = "0".repeat(64);
const VERSION = 2;

function safeDetail(detail, depth = 0) {
  if (detail === null || typeof detail !== "object" || depth > 3) return typeof detail === "string" ? detail.slice(0, 300) : detail;
  if (Array.isArray(detail)) return detail.slice(0, 50).map((d) => safeDetail(d, depth + 1));
  return Object.fromEntries(Object.entries(detail).filter(([k]) => !SECRETISH.test(k) || k === "keyFile").map(([k, v]) => [k, safeDetail(v, depth + 1)]));
}

const plain = (entry) => createHash("sha256").update(JSON.stringify(entry)).digest("hex");

function loadKey(keyFile) {
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile, "utf8").trim();
    if (key.length >= 32) return key;
  }
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  // Whole to a temp file, linked into place: a racing process ends with the same key.
  const key = randomBytes(32).toString("hex");
  const tmp = `${keyFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${key}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, keyFile);
    return key;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    return readFileSync(keyFile, "utf8").trim();
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** @param {{ file: string, keyFile: string, now?: () => Date }} options `keyFile` is not inside the audit file's directory by default in the service (`wire.mjs`). */
export function openAudit({ file, keyFile, now = () => new Date() }) {
  if (!keyFile) throw new Error("audit: a key file is required: the chain is keyed");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);

  const readLines = () => readFileSync(file, "utf8").split("\n").filter(Boolean);
  const mac = (entry) => createHmac("sha256", loadKey(keyFile)).update(JSON.stringify(entry)).digest("hex");
  const last = () => {
    const lines = readLines();
    if (lines.length === 0) return { seq: 0, hash: GENESIS };
    const entry = JSON.parse(lines.at(-1));
    return { seq: entry.seq, hash: entry.hash };
  };

  /**
   * @param {{ actor?: {email?: string, userId?: string, uid?: string, role?: string}, action: string, target?: string, outcome: "ok"|"denied"|"refused"|"failed", detail?: object }} event
   */
  function record({ actor, action, target, outcome, detail }) {
    return withLock(file, () => {
      const before = last();
      const entry = {
        v: VERSION,
        seq: before.seq + 1,
        at: now().toISOString(),
        actor: actor ? { email: actor.email ?? null, uid: actor.userId ?? actor.uid ?? null, role: actor.role ?? null } : null,
        action,
        target: target ?? null,
        outcome,
        detail: safeDetail(detail ?? {}),
        prev: before.hash,
      };
      entry.hash = mac(entry);
      const fd = openSync(file, "a", 0o600);
      try {
        writeSync(fd, `${JSON.stringify(entry)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return entry;
    });
  }

  /**
   * Replaces the fields of every entry that `replace` changes (a person being erased: a field that is exactly their address or id becomes an opaque
   * one, `../../erasure`) and seals the chain again from the first change on, under the same lock as an append. The entries, their order and their
   * times stay. Returns how many changed. A chain that does not verify is left exactly as it is, and throws: sealing it again would hide where it was
   * broken.
   * @param {(entry: object) => object} replace answers the same object when nothing in it changes
   */
  function redact(replace) {
    return withLock(file, () => {
      const before = verify();
      if (!before.ok) throw new Error(`the audit chain does not verify at entry ${before.brokenAt}: it is left as it is`);
      let prev = GENESIS;
      let changed = 0;
      const lines = readLines().map((line) => {
        const { hash: _hash, ...body } = JSON.parse(line);
        const said = replace(body);
        if (said !== body) changed += 1;
        const next = { ...said, prev };
        next.hash = next.v === VERSION ? mac(next) : plain(next);
        prev = next.hash;
        return JSON.stringify(next);
      });
      if (changed > 0) writeFileAtomic(file, lines.map((line) => `${line}\n`).join(""));
      return changed;
    });
  }

  /** The newest entries first. */
  function list({ limit = 50, before } = {}) {
    const entries = readLines().map((l) => JSON.parse(l));
    const older = before ? entries.filter((e) => e.seq < before) : entries;
    return older.slice(-limit).reverse();
  }

  /** `{ ok: true }` when every entry's MAC and back-link hold and the sequence has no gap, else the first sequence number that does not. */
  function verify() {
    let prev = GENESIS;
    let seq = 0;
    for (const line of readLines()) {
      const entry = JSON.parse(line);
      const { hash, ...body } = entry;
      const expected = entry.v === VERSION ? mac(body) : plain(body);
      seq += 1;
      if (entry.seq !== seq || entry.prev !== prev || expected !== hash) return { ok: false, brokenAt: entry.seq };
      prev = hash;
    }
    return { ok: true };
  }

  return { record, redact, list, verify, file };
}
