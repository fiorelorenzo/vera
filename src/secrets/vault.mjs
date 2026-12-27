// The credential vault. A credential an admin types in the head is stored encrypted, in the file the
// renderer already reads credentials from (`<credentials dir>/<tenant>/<ref>`, `resolveCredentialPath`), under a key
// that lives beside the box's own config and never in the head's database or in a tenant's git history.
//
// What the file holds. A hand-made credential file is the bare value (what every deployment already has, and what the
// services that read their own token file expect). A credential written through the vault is one line, an ENVELOPE:
// `vera-vault:v2:<key id>:<base64url(iv | tag | ciphertext)>`, AES-256-GCM with a fresh 96-bit IV and the
// additional authenticated data `<tenant id>/<ref>`: the ciphertext of one credential cannot be copied under another name or
// another tenant and still open. The envelope names the key it was sealed with, so more than one key can be held and each value
// opens with its own. `readCredential` reads a bare file or an envelope; text that starts like an envelope but is not a v2 one (an envelope of another
// version, a damaged key id) is refused, never read as a bare value.
//
// The keys. Each tenant has its own key, which the additional data names (`<tenant id>/...`) and which is kept only wrapped by a key wrapper: the file at home, a
// key service when hosted (`tenant-keys.mjs`, `key-wrapper.mjs`). The installation also keeps one key file, `VERA_VAULT_KEY_FILE`, else `<config home>/vault.key`
// (32 random bytes, base64, mode 0600; a key file readable by group or others is refused), with its retired keys in `vault-keys/`: what sealed values before tenants had
// keys, and still opens them. Losing the keys loses the vault's credentials, which are then typed again; nothing else breaks.
//
// What this does not do. A rendered `secrets.env` and the head container's environment hold the value in the clear (the
// head needs it); the vault protects the stored copy against a backup, a copied directory or a read of the database, not
// against a process that already runs as the box's user with the key files in reach (docs/develop/secrets-in-clear.md).
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEY_BYTES, decodeKeyFile, envelopeInfo, isEnvelope, keyId, loadVaultKey, open, readKeyFile, seal, tenantOf, vaultKeyFile, vaultRingDir, writeFileAtomic } from "./envelope.mjs";
import { keyOfRecord, readTenantRecord, sealingKey, tenantKeyIds } from "./tenant-keys.mjs";

export { ENVELOPE_V2, MAX_CREDENTIAL_BYTES, credentialAad, envelopeInfo, isEnvelope, keyId, loadVaultKey, open, seal, vaultKeyFile, vaultRingDir, withLock, writeFileAtomic } from "./envelope.mjs";

/** The retired keys of the ring, `Map<key id, key>`: a file that is not a whole key is skipped, a key readable by group or others is refused like the active one. */
export function loadRetiredKeys({ env = process.env } = {}) {
  const dir = vaultRingDir(env);
  const keys = new Map();
  if (!existsSync(dir)) return keys;
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{16}\.key$/.test(name)) continue;
    const file = join(dir, name);
    if (decodeKeyFile(file).length !== KEY_BYTES) continue;
    const key = readKeyFile(file);
    keys.set(keyId(key), key);
  }
  return keys;
}

/** Every key of the installation's own file and ring, `Map<key id, key>`, the file's first. The file may be missing when only retired ones are left. */
export function loadKeyRing({ env = process.env } = {}) {
  const ring = new Map();
  const file = vaultKeyFile(env);
  if (existsSync(file) && decodeKeyFile(file).length === KEY_BYTES) {
    const key = readKeyFile(file);
    ring.set(keyId(key), key);
  }
  for (const [kid, key] of loadRetiredKeys({ env })) if (!ring.has(kid)) ring.set(kid, key);
  return ring;
}

/** Decrypts an envelope with the key it names: a key of the tenant its additional data names, else (sealed before tenants had keys) the installation's. */
export function openSealed(envelope, { aad, env = process.env }) {
  const info = envelopeInfo(envelope);
  if (info === null) throw new Error("vault: this is not a vault envelope");
  const tenantId = tenantOf(aad);
  const record = tenantId === null ? null : readTenantRecord(tenantId, { env });
  const own = keyOfRecord(record, info.kid, { env });
  if (own !== null) return open(envelope, { key: own, aad });
  const active = record !== null && !existsSync(vaultKeyFile(env)) ? null : loadVaultKey({ env });
  if (active !== null && info.kid === keyId(active)) return open(envelope, { key: active, aad });
  // The ring also holds a copy of every tenant's key, for a release from before them. One of those opens through its own tenant's record alone.
  if (tenantKeyIds({ env }).has(info.kid)) throw new Error(`vault: the credential was sealed with key ${info.kid}, which is another tenant's, not ${tenantId}'s`);
  const key = loadRetiredKeys({ env }).get(info.kid);
  if (key === undefined) throw new Error(`vault: the credential was sealed with key ${info.kid}, which this installation does not hold (restore ${vaultRingDir(env)} from your backup, or type the credential again)`);
  return open(envelope, { key, aad });
}

/** Seals `value` under the key of the tenant `aad` names, made at its first use. */
export function sealFor(value, { aad, env = process.env, maxBytes }) {
  const tenantId = tenantOf(aad);
  if (tenantId === null) throw new Error(`vault: ${aad} names no tenant, so nothing says whose key seals it`);
  return seal(value, { key: sealingKey(tenantId, { env }), aad, maxBytes });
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

/** Seals `value` for `aad` under its tenant's key and writes it to `path`. */
export function writeVaultCredential(path, value, { aad, env = process.env }) {
  writeFileAtomic(path, `${sealFor(value, { aad, env })}\n`);
}

/**
 * Removes retired keys of the installation from the ring. Never the key file's own key, and never a copy of a tenant key (`tenant-keys.mjs` removes those with the
 * key itself). Returns the ids removed.
 */
export function forgetRetiredKeys({ env = process.env } = {}) {
  const active = existsSync(vaultKeyFile(env)) ? keyId(readKeyFile(vaultKeyFile(env))) : null;
  const tenants = tenantKeyIds({ env });
  const removed = [];
  for (const kid of loadRetiredKeys({ env }).keys()) {
    if (kid === active || tenants.has(kid)) continue;
    rmSync(join(vaultRingDir(env), `${kid}.key`), { force: true });
    removed.push(kid);
  }
  return removed;
}
