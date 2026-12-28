// The vault's primitives: the envelope every sealed value is written as, the installation's key file and the directory beside it, and the atomic writes and locks
// the keys and the sealed files are changed with. `vault.mjs` is what the rest of the product imports; `holder-keys.mjs` and `key-wrapper.mjs` are built on these.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configHome } from "../tenant/install.mjs";

const ENVELOPE_PREFIX = "vera-vault:";
export const ENVELOPE_V2 = `${ENVELOPE_PREFIX}v2:`;
export const KEY_ID = /^[0-9a-f]{16}$/;
export const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const MAX_CREDENTIAL_BYTES = 16 * 1024;

/** The additional authenticated data that binds a sealed value to one tenant's one credential. It starts with the tenant's id, which is how the vault finds that installation's key records. */
export const credentialAad = (tenantId, ref) => `${tenantId}/${ref}`;

/** The tenant a sealed value is bound to, or null for additional data that names none. */
export const tenantOf = (aad) => {
  const slash = aad?.indexOf("/") ?? -1;
  return slash > 0 ? aad.slice(0, slash) : null;
};

/** Where the master key lives: `VERA_VAULT_KEY_FILE`, else `<config home>/vault.key`. */
export function vaultKeyFile(env = process.env) {
  return env.VERA_VAULT_KEY_FILE || join(configHome(env), "vault.key");
}

/** The directory beside the key file, `vault-keys`: the retired keys of the installation and, under it, the holders' wrapped keys and the wrapping keys. */
export const vaultRingDir = (env = process.env) => join(dirname(vaultKeyFile(env)), "vault-keys");

/** The id of a key: a hash of it (the key is not recoverable from it), 16 hex characters. The same key has the same id in every installation and every backup. */
export const keyId = (key) => createHash("sha256").update("vera-vault-key-id\0").update(key).digest("hex").slice(0, 16);

/** True when `text` is a vault envelope (of any version) rather than a bare credential value. */
export const isEnvelope = (text) => typeof text === "string" && text.trimStart().startsWith(ENVELOPE_PREFIX);

/** What an envelope says about itself: `{ kid, body }`. Null when `text` is not an envelope, or is not a v2 one whose key id is well formed. */
export function envelopeInfo(text) {
  if (!isEnvelope(text) || !text.trimStart().startsWith(ENVELOPE_V2)) return null;
  const rest = text.trim().slice(ENVELOPE_V2.length);
  const colon = rest.indexOf(":");
  const kid = colon === -1 ? "" : rest.slice(0, colon);
  return KEY_ID.test(kid) ? { kid, body: rest.slice(colon + 1) } : null;
}

export const decodeKeyFile = (file) => Buffer.from(readFileSync(file, "utf8").trim(), "base64");

export function readKeyFile(file) {
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) throw new Error(`vault: the key file ${file} is readable by group or others (mode ${mode.toString(8)}); run chmod 600 on it`);
  const key = decodeKeyFile(file);
  if (key.length !== KEY_BYTES) throw new Error(`vault: the key file ${file} does not hold a ${KEY_BYTES}-byte key`);
  return key;
}

const tempBeside = (file) => `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

/** Writes all of `text` to a new 0600 file and syncs it: whole, or an error and no file. A single write can stop short on a full disk without saying so. */
function writeNewFile(path, text) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Syncs a directory, so a name just put in it is still there after a power cut. */
function syncDir(dir) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a complete key to a private temp file next to `file` (fsynced), and returns the temp path and the key. */
function stageKey(file) {
  const key = randomBytes(KEY_BYTES);
  const tmp = tempBeside(file);
  writeNewFile(tmp, `${key.toString("base64")}\n`);
  return { tmp, key };
}

const LOCK_STALE_MS = 30_000;

function takeLock(file) {
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      mkdirSync(lock);
      return lock;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone already
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw new Error(`vault: could not take the lock on ${file}`);
}

/** Runs `fn` holding an exclusive lock (a directory made with mkdir, which is atomic); a lock older than 30 s is a dead holder's. */
export function withLock(file, fn) {
  const lock = takeLock(file);
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** `withLock` for an `fn` that answers later: the lock is held until it has. */
export async function withLockAsync(file, fn) {
  const lock = takeLock(file);
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * The installation's key. With `create`, generates the file when it is missing. The key is written whole to a temp file and linked into
 * place (`link` fails when the name exists), so a reader or a racing process never sees an empty or half-written key. A file that
 * exists but holds less than a whole key (what an interrupted write of an older version left) is replaced, but only under an
 * exclusive lock and only after looking again, so two processes cannot each replace the other's key. Without `create`, a missing
 * or unusable file is an error.
 */
export function loadVaultKey({ env = process.env, create = false } = {}) {
  const file = vaultKeyFile(env);
  if (existsSync(file) && decodeKeyFile(file).length === KEY_BYTES) return readKeyFile(file);
  if (!create) {
    if (!existsSync(file)) throw new Error(`vault: there is no key file at ${file}, so a vault credential cannot be read (restore it from your backup, or type the credentials again)`);
    return readKeyFile(file); // throws: it is there but is not a key
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    const { tmp, key } = stageKey(file);
    try {
      linkSync(tmp, file);
      syncDir(dirname(file));
      return key;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  // It exists. Whole: use it. Less than whole: replace it, once, under the lock.
  return withLock(file, () => {
    if (existsSync(file) && decodeKeyFile(file).length === KEY_BYTES) return readKeyFile(file);
    const { tmp, key } = stageKey(file);
    renameSync(tmp, file);
    syncDir(dirname(file));
    chmodSync(file, 0o600);
    return key;
  });
}

/**
 * Encrypts `value` under `key`. Returns the one-line v2 envelope, which names the key. `maxBytes` is the most a value may be: a credential a person types is capped at
 * `MAX_CREDENTIAL_BYTES` (the default); a document the product writes itself, whose size follows what the installation holds (the secret index), passes its own bound.
 */
export function seal(value, { key, aad, maxBytes = MAX_CREDENTIAL_BYTES }) {
  const bytes = Buffer.from(String(value), "utf8");
  if (bytes.length === 0) throw new Error("vault: an empty credential cannot be sealed");
  if (bytes.length > maxBytes) throw new Error(`vault: a ${maxBytes === MAX_CREDENTIAL_BYTES ? "credential" : "sealed document"} is at most ${maxBytes} bytes`);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return `${ENVELOPE_V2}${keyId(key)}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

/** Decrypts an envelope with `key`. Throws, naming nothing secret, when the key or the binding is wrong. Use `openSealed` (`vault.mjs`) to open with whichever key the envelope names. */
export function open(envelope, { key, aad }) {
  const info = envelopeInfo(envelope);
  if (info === null) throw new Error("vault: this is not a vault envelope");
  if (info.kid !== keyId(key)) throw new Error(`vault: the credential was sealed with key ${info.kid}, not the key given`);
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

/** Writes `text` to `path` (mode 0600) by temp file and rename: a reader never sees half of it, and a write that cannot be whole throws and leaves what was there. */
export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = tempBeside(path);
  writeNewFile(tmp, text);
  renameSync(tmp, path);
  syncDir(dirname(path));
  chmodSync(path, 0o600);
}
