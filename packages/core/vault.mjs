// LOR-635: the credential vault. A credential an admin types in the head is stored encrypted, in the file the
// renderer already reads credentials from (`<credentials dir>/<tenant>/<ref>`, `resolveCredentialPath`), under a key
// that lives beside the box's own config and never in the head's database or in a tenant's git history.
//
// What the file holds. A hand-made credential file is the bare value (what every deployment already has, and what the
// services that read their own token file expect). A credential written through the vault is one line, an ENVELOPE:
// `assistant-vault:v2:<key id>:<base64url(iv | tag | ciphertext)>` (LOR-1148), AES-256-GCM with a fresh 96-bit IV and the
// additional authenticated data `<tenant id>/<ref>`: the ciphertext of one credential cannot be copied under another name or
// another tenant and still open. The envelope names the key it was sealed with, so more than one key can be held and each value
// opens with its own. `assistant-vault:v1:<base64url>` (no key id) is what every release before wrote: it keeps opening (with the
// active key, else a retired one), and is replaced by a v2 envelope when its value is written again or the vault is rekeyed.
// `readCredential` reads a bare file or either envelope, so the renderer needs no flag day.
//
// The key. `ASSISTANT_VAULT_KEY_FILE`, else `<config home>/vault.key`: 32 random bytes, base64, mode 0600, created the
// first time a value is sealed (exclusive create, so two processes cannot disagree). A key file readable by group or
// others is refused. Its id is a hash of it (`keyId`). Losing the key loses the vault's credentials, which are then typed
// again; nothing else breaks.
//
// Rekeying (`rotateVaultKey`, then `secret-rekey.mjs` moves the values). The ring is `vault.key`, the active key every new value is sealed with, and
// `<its directory>/vault-keys/<key id>.key`, the keys retired by a rotation and kept until the owner says they are no longer needed. A rotation writes the new
// key and the old one into the ring before it makes the new one active, so a value sealed under either opens at every moment: an interrupted rekey loses nothing.
//
// What this does not do. A rendered `secrets.env` and the head container's environment hold the value in the clear (the
// head needs it), exactly as they did before; the vault protects the stored copy against a backup, a copied directory or
// a read of the database, not against a process that already runs as the box's user with the key file in reach.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { configHome } from "./install.mjs";

export const ENVELOPE_V1 = "assistant-vault:v1:";
export const ENVELOPE_V2 = "assistant-vault:v2:";
const KEY_ID = /^[0-9a-f]{16}$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const MAX_CREDENTIAL_BYTES = 16 * 1024;

/** The additional authenticated data that binds a sealed value to one tenant's one credential. */
export const credentialAad = (tenantId, ref) => `${tenantId}/${ref}`;

/** Where the master key lives: `ASSISTANT_VAULT_KEY_FILE`, else `<config home>/vault.key`. */
export function vaultKeyFile(env = process.env) {
  return env.ASSISTANT_VAULT_KEY_FILE || join(configHome(env), "vault.key");
}

/** The id of a key: a hash of it (the key is not recoverable from it), 16 hex characters. The same key has the same id in every installation and every backup. */
export const keyId = (key) => createHash("sha256").update("assistant-vault-key-id\0").update(key).digest("hex").slice(0, 16);

/** True when `text` is a vault envelope (either version) rather than a bare credential value. */
export const isEnvelope = (text) => typeof text === "string" && (text.trimStart().startsWith(ENVELOPE_V1) || text.trimStart().startsWith(ENVELOPE_V2));

/**
 * What an envelope says about itself: `{ version, kid, body }`, `kid` null for a v1 envelope (which names no key). Null when `text` is not an envelope, or is a
 * v2 one whose key id is not well formed.
 */
export function envelopeInfo(text) {
  if (!isEnvelope(text)) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith(ENVELOPE_V1)) return { version: 1, kid: null, body: trimmed.slice(ENVELOPE_V1.length) };
  const rest = trimmed.slice(ENVELOPE_V2.length);
  const colon = rest.indexOf(":");
  const kid = colon === -1 ? "" : rest.slice(0, colon);
  return KEY_ID.test(kid) ? { version: 2, kid, body: rest.slice(colon + 1) } : null;
}

const decode = (file) => Buffer.from(readFileSync(file, "utf8").trim(), "base64");

function readKey(file) {
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) throw new Error(`vault: the key file ${file} is readable by group or others (mode ${mode.toString(8)}); run chmod 600 on it`);
  const key = decode(file);
  if (key.length !== KEY_BYTES) throw new Error(`vault: the key file ${file} does not hold a ${KEY_BYTES}-byte key`);
  return key;
}

/** Writes a complete key to a private temp file next to `file` (fsynced), and returns the temp path and the key. */
function stageKey(file) {
  const key = randomBytes(KEY_BYTES);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${key.toString("base64")}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { tmp, key };
}

const LOCK_STALE_MS = 30_000;

/** Runs `fn` holding an exclusive lock (a directory made with mkdir, which is atomic); a lock older than 30 s is a dead holder's. */
export function withLock(file, fn) {
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone already
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      if (attempt === 49) throw new Error(`vault: could not take the lock on ${file}`);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * The master key. With `create`, generates the file when it is missing. The key is written whole to a temp file and linked into
 * place (`link` fails when the name exists), so a reader or a racing process never sees an empty or half-written key. A file that
 * exists but holds less than a whole key (what an interrupted write of an older version left) is replaced, but only under an
 * exclusive lock and only after looking again, so two processes cannot each replace the other's key. Without `create`, a missing
 * or unusable file is an error.
 */
export function loadVaultKey({ env = process.env, create = false } = {}) {
  const file = vaultKeyFile(env);
  if (existsSync(file) && decode(file).length === KEY_BYTES) return readKey(file);
  if (!create) {
    if (!existsSync(file)) throw new Error(`vault: there is no key file at ${file}, so a vault credential cannot be read (restore it from your backup, or type the credentials again)`);
    return readKey(file); // throws: it is there but is not a key
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    const { tmp, key } = stageKey(file);
    try {
      linkSync(tmp, file);
      return key;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  // It exists. Whole: use it. Less than whole: replace it, once, under the lock.
  return withLock(file, () => {
    if (existsSync(file) && decode(file).length === KEY_BYTES) return readKey(file);
    const { tmp, key } = stageKey(file);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
    return key;
  });
}

/** Encrypts `value` for one credential under `key`. Returns the one-line v2 envelope, which names the key. */
export function seal(value, { key, aad }) {
  const bytes = Buffer.from(String(value), "utf8");
  if (bytes.length === 0) throw new Error("vault: an empty credential cannot be sealed");
  if (bytes.length > MAX_CREDENTIAL_BYTES) throw new Error(`vault: a credential is at most ${MAX_CREDENTIAL_BYTES} bytes`);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return `${ENVELOPE_V2}${keyId(key)}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

/** Decrypts an envelope with `key`. Throws, naming nothing secret, when the key or the binding is wrong. Use `openSealed` to open with whichever key of the ring the envelope names. */
export function open(envelope, { key, aad }) {
  const info = envelopeInfo(envelope);
  if (info === null) throw new Error("vault: this is not a vault envelope");
  if (info.kid !== null && info.kid !== keyId(key)) throw new Error(`vault: the credential was sealed with key ${info.kid}, not the key given`);
  const body = Buffer.from(info.body, "base64url");
  if (body.length <= IV_BYTES + TAG_BYTES) throw new Error("vault: the stored credential is truncated");
  const decipher = createDecipheriv("aes-256-gcm", key, body.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(body.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(body.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("vault: the stored credential does not open with this key for this tenant and name (wrong key, or the file was moved)");
  }
}

/** Where the retired keys are kept: `vault-keys` beside the key file. */
export const vaultRingDir = (env = process.env) => join(dirname(vaultKeyFile(env)), "vault-keys");

/** The retired keys of the ring, `Map<key id, key>`: a file that is not a whole key is skipped, a key readable by group or others is refused like the active one. */
export function loadRetiredKeys({ env = process.env } = {}) {
  const dir = vaultRingDir(env);
  const keys = new Map();
  if (!existsSync(dir)) return keys;
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{16}\.key$/.test(name)) continue;
    const file = join(dir, name);
    if (decode(file).length !== KEY_BYTES) continue;
    const key = readKey(file);
    keys.set(keyId(key), key);
  }
  return keys;
}

/** Every key this installation holds, `Map<key id, key>`, the active one first. The active key may be missing when only retired ones are left. */
export function loadKeyRing({ env = process.env } = {}) {
  const ring = new Map();
  const file = vaultKeyFile(env);
  if (existsSync(file) && decode(file).length === KEY_BYTES) {
    const key = readKey(file);
    ring.set(keyId(key), key);
  }
  for (const [kid, key] of loadRetiredKeys({ env })) if (!ring.has(kid)) ring.set(kid, key);
  return ring;
}

/**
 * Decrypts an envelope with the key of the ring it names: the active key when that is it (the one file read, as before), else the retired key of that id. A v1
 * envelope names no key, so each key of the ring is tried (the active one first); the GCM tag says which one is right.
 */
export function openSealed(envelope, { aad, env = process.env }) {
  const info = envelopeInfo(envelope);
  if (info === null) throw new Error("vault: this is not a vault envelope");
  const active = loadVaultKey({ env });
  if (info.kid === null || info.kid === keyId(active)) {
    try {
      return open(envelope, { key: active, aad });
    } catch (err) {
      if (info.kid !== null) throw err;
    }
  }
  const retired = loadRetiredKeys({ env });
  if (info.kid !== null) {
    const key = retired.get(info.kid);
    if (key === undefined) throw new Error(`vault: the credential was sealed with key ${info.kid}, which this installation does not hold (restore ${vaultRingDir(env)} from your backup, or type the credential again)`);
    return open(envelope, { key, aad });
  }
  for (const key of retired.values()) {
    try {
      return open(envelope, { key, aad });
    } catch {
      // another key
    }
  }
  throw new Error("vault: the stored credential does not open with this key for this tenant and name (wrong key, or the file was moved)");
}

/**
 * The value of a credential file, trimmed: the bare text of a hand-made file, or the decrypted value of a vault file.
 * `aad` is `credentialAad(tenantId, ref)`; it is only needed (and only checked) for a vault file.
 */
export function readCredential(path, { aad, env = process.env } = {}) {
  const text = readFileSync(path, "utf8");
  if (!isEnvelope(text)) return text.trim();
  if (!aad) throw new Error(`vault: ${path} is a vault credential, which can only be read by name (tenant and ref)`);
  return openSealed(text, { aad, env }).trim();
}

/** Writes `text` to `path` (mode 0600) by temp file and rename, so a reader never sees half of it. */
export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** Seals `value` for `aad` and writes it to `path`, creating the key on first use. */
export function writeVaultCredential(path, value, { aad, env = process.env }) {
  const key = loadVaultKey({ env, create: true });
  writeFileAtomic(path, `${seal(value, { key, aad })}\n`);
}

/**
 * Writes a new key, and the active one, into the ring (each atomically) without changing which key is active. Returns `{ from, to }`, the key ids. Whatever happens after
 * it, a value sealed under either key opens: the ring holds both.
 */
export function stageVaultKey({ env = process.env } = {}) {
  const file = vaultKeyFile(env);
  return withLock(file, () => {
    const old = readKey(file);
    const dir = vaultRingDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const fresh = randomBytes(KEY_BYTES);
    const from = keyId(old);
    const to = keyId(fresh);
    for (const [kid, key] of [[from, old], [to, fresh]]) {
      const path = join(dir, `${kid}.key`);
      if (!existsSync(path)) writeFileAtomic(path, `${key.toString("base64")}\n`);
    }
    return { from, to };
  });
}

/** Makes the ring's key `kid` the active one: `vault.key` is replaced atomically. A key that is already active is left alone. */
export function activateVaultKey(kid, { env = process.env } = {}) {
  const file = vaultKeyFile(env);
  return withLock(file, () => {
    const key = loadKeyRing({ env }).get(kid);
    if (key === undefined) throw new Error(`vault: the key ${kid} is not in the ring, so it cannot be made the active one`);
    if (existsSync(file) && keyId(readKey(file)) === kid) return false;
    writeFileAtomic(file, `${key.toString("base64")}\n`);
    return true;
  });
}

/** A new active key with the old one kept in the ring: `stageVaultKey`, then `activateVaultKey`. The value rekey (`secret-rekey.mjs`) writes a marker between the two. */
export function rotateVaultKey({ env = process.env } = {}) {
  const staged = stageVaultKey({ env });
  activateVaultKey(staged.to, { env });
  return staged;
}

/** Removes retired keys from the ring: all of them, or those in `only`. The active key is never in the ring directory's list of what can go. Returns the ids removed. */
export function forgetRetiredKeys({ env = process.env, only } = {}) {
  const active = existsSync(vaultKeyFile(env)) ? keyId(readKey(vaultKeyFile(env))) : null;
  const removed = [];
  for (const kid of loadRetiredKeys({ env }).keys()) {
    if (kid === active || (only && !only.has(kid))) continue;
    rmSync(join(vaultRingDir(env), `${kid}.key`), { force: true });
    removed.push(kid);
  }
  return removed;
}
