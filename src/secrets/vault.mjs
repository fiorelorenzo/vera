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
// The keys. Every secret is sealed with the key of whoever owns it: a person, or the installation for what is nobody's own (`owners.mjs` says which, from the record
// the additional data names). A key is kept only wrapped by a key wrapper, a file at home, a key service when hosted (`holder-keys.mjs`, `key-wrapper.mjs`). The
// envelope names its holder by the key id, and it opens only where that holder is the record's owner. The installation also keeps one key file,
// `VERA_VAULT_KEY_FILE`, else `<config home>/vault.key` (32 random bytes, base64, mode 0600; a key file readable by group or others is refused), with its retired
// keys in `vault-keys/`: what sealed values before there were holders, and still opens them. Losing the keys loses the vault's credentials, which are then typed
// again; nothing else breaks.
//
// What this does not do. A rendered `secrets.env` and the head container's environment hold the value in the clear (the
// head needs it); the vault protects the stored copy against a backup, a copied directory or a read of the database, not
// against a process that already runs as the box's user with the key files in reach (docs/develop/secrets-in-clear.md).
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEY_BYTES, decodeKeyFile, envelopeInfo, isEnvelope, keyId, loadVaultKey, open, readKeyFile, seal, tenantOf, vaultKeyFile, vaultRingDir, writeFileAtomic } from "./envelope.mjs";
import { INSTALLATION, holderKeyIds, holderOfKey, holds, keyOf, nameOf, readHolders, sealingKey } from "./holder-keys.mjs";
import { ownerOfAad } from "./owners.mjs";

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

/** The key of the installation's own file or ring an envelope of before there were holders names. */
function installationKey(kid, { env, record }) {
  const active = record !== null && !existsSync(vaultKeyFile(env)) ? null : loadVaultKey({ env });
  if (active !== null && kid === keyId(active)) return active;
  // The ring also holds a copy of every holder's key, for a release from before them. One of those opens through its own record alone.
  if (holderKeyIds({ env }).has(kid)) throw new Error(`vault: the credential was sealed with key ${kid}, which is a holder's of another tenant id`);
  const key = loadRetiredKeys({ env }).get(kid);
  if (key === undefined) throw new Error(`vault: the credential was sealed with key ${kid}, which this installation does not hold (restore ${vaultRingDir(env)} from your backup, or type the credential again)`);
  return key;
}

/** What an envelope was sealed with: `{ record, found }`, the holders' record of the tenant `aad` names and, where a holder's key, whose. */
function sealedWith(envelope, { aad, env }) {
  const info = envelopeInfo(envelope);
  if (info === null) throw new Error("vault: this is not a vault envelope");
  const tenantId = tenantOf(aad);
  const record = tenantId === null ? null : readHolders(tenantId, { env });
  return { kid: info.kid, tenantId, record, found: record === null ? null : holderOfKey(record, info.kid) };
}

/** Whether a holder's key may not open the record `owner` owns: a person's key and a record that is another person's. A record that is nobody's now (their connector was shared) is opened, and moved to the installation's key. */
const othersKey = (found, owner) => found !== null && !found.holder.destroyed && found.id !== INSTALLATION && owner !== null && !holds(found.holder, owner);

/** Who a refused key is, and what to do where the owner only changed address by hand. */
function notTheirs(found, owner, aad) {
  const held = found.holder.names.addresses[0];
  const moved = held && owner.email ? `: if their address changed by hand, \`veractl vault rename --tenant ${tenantOf(aad)} --from ${held} --to ${owner.email}\` (with \`--join\` where ${owner.email} already has a key)` : "";
  return `vault: ${aad} is sealed with the key of ${nameOf(found.id, found.holder)}, who does not own it${moved}`;
}

const openWith = (envelope, { kid, record, found }, { aad, env }) => open(envelope, { key: found ? keyOf(record, found.id, kid, { env }) : installationKey(kid, { env, record }), aad });

/**
 * Decrypts an envelope with the key it names. A person's key never opens a record that is another person's: whose the record is comes from the record's own name and
 * `tenant`, its tenant file (`ownerOfAad`). Where the record is no longer anybody's, or the installation sealed it before it was somebody's, it opens all the same,
 * and is moved to the key of its owner now at the next start (`resealEnvelope`); the additional data already binds it to this record.
 */
export function openSealed(envelope, { aad, tenant, env = process.env }) {
  const sealed = sealedWith(envelope, { aad, env });
  const { found } = sealed;
  if (found && found.id !== INSTALLATION && !found.holder.destroyed) {
    const owner = ownerOfAad(aad, tenant);
    if (othersKey(found, owner)) throw new Error(notTheirs(found, owner, aad));
  }
  return openWith(envelope, sealed, { aad, env });
}

/**
 * Seals `value` under the key of whoever owns the record `aad` names, made at its first use. `also` are other identities of the same person, known where the value is
 * written (their signed identity, their account), so one key holds what names them either way.
 */
export function sealFor(value, { aad, tenant, env = process.env, maxBytes, also }) {
  const tenantId = tenantOf(aad);
  if (tenantId === null) throw new Error(`vault: ${aad} names no tenant, so nothing says whose key seals it`);
  return seal(value, { key: sealingKey(tenantId, ownerOfAad(aad, tenant), { env, also }).key, aad, maxBytes });
}

/**
 * The envelope of the same value under the key that should seal it now, or null when it is under it. A value moves from a key of before there were holders, from the
 * installation's to its owner's, between keys of one person, and from a person's to the installation's when the record is no longer theirs alone: never from one person
 * to another, so a file put under another's name stays what it was. An `orphan` (a sealed file nothing names any more) stays with whoever's key it is under.
 */
export function resealEnvelope(envelope, { aad, tenant, env = process.env, orphan = false, also }) {
  const sealed = sealedWith(envelope, { aad, env });
  const { found, record, tenantId, kid } = sealed;
  let key;
  if (orphan && found && !found.holder.destroyed) key = keyOf(record, found.id, record.holders[found.id].current, { env });
  else {
    const owner = ownerOfAad(aad, tenant);
    if (othersKey(found, owner)) throw new Error(`${notTheirs(found, owner, aad)}: it is not moved`);
    key = sealingKey(tenantId, owner, { env, also }).key;
  }
  if (kid === keyId(key)) return null;
  const value = openWith(envelope, sealed, { aad, env });
  const next = seal(value, { key, aad });
  if (open(next, { key, aad }) !== value) throw new Error("vault: the new envelope does not open");
  return next;
}

/**
 * The value of a credential file, trimmed: the bare text of a hand-made file, or the decrypted value of a vault file.
 * `aad` is `credentialAad(tenantId, ref)` and `tenant` the tenant file that says whose it is; both are only needed (and only checked) for a vault file.
 */
export function readCredential(path, { aad, tenant, env = process.env } = {}) {
  const text = readFileSync(path, "utf8");
  if (!isEnvelope(text)) return text.trim();
  if (!aad) throw new Error(`vault: ${path} is a vault credential, which can only be read by name (tenant and ref)`);
  return openSealed(text, { aad, tenant, env }).trim();
}

/** Seals `value` for `aad` under its owner's key and writes it to `path`. */
export function writeVaultCredential(path, value, { aad, tenant, env = process.env, also }) {
  writeFileAtomic(path, `${sealFor(value, { aad, tenant, env, also })}\n`);
}

/**
 * Removes retired keys of the installation from the ring. Never the key file's own key, and never a copy of a holder's key (`holder-keys.mjs` removes those with the
 * key itself). Returns the ids removed.
 */
export function forgetRetiredKeys({ env = process.env } = {}) {
  const active = existsSync(vaultKeyFile(env)) ? keyId(readKeyFile(vaultKeyFile(env))) : null;
  const holders = holderKeyIds({ env });
  const removed = [];
  for (const kid of loadRetiredKeys({ env }).keys()) {
    if (kid === active || holders.has(kid)) continue;
    rmSync(join(vaultRingDir(env), `${kid}.key`), { force: true });
    removed.push(kid);
  }
  return removed;
}
