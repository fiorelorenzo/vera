// Each tenant's own key: what seals its credentials and tokens (`vault.mjs`), kept only wrapped by a key wrapper (`key-wrapper.mjs`).
//
// The record, `<ring>/tenants/<tenant>.json`: `{ version: 1, tenant, current, keys: { <key id>: { wrappedBy, wrapped, createdAt } }, rekey? }`. `current` seals; the
// others open what was sealed before a rotation until the owner drops them; `rekey: { from, to }` says a rotation is moving values and is finished by running it
// again. A destroyed tenant's record is `{ version: 1, tenant, destroyed, destroyedKeys }`: nothing of it is read and nothing is sealed for it again.
//
// Where the wrapper keeps `plainCopies` (the file at home), each tenant key is also a key of the installation's ring, `<ring>/<key id>.key`: a release from before
// tenant keys opens an envelope by the id it names, so a rollback to it reads everything sealed since. This release never reads those copies for a tenant that has a
// record. The release a rollback can no longer go back before is the one that stops writing them.
//
// A wrapper that answers later (a key service) cannot be asked from the vault's synchronous reads: a process unlocks a tenant's keys first (`unlockTenantKeys`), and
// the record is still read at every use, so a destroyed or dropped key is refused at once.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEY_BYTES, decodeKeyFile, keyId, loadVaultKey, vaultRingDir, withLock, withLockAsync, writeFileAtomic } from "./envelope.mjs";
import { createFileWrapper } from "./key-wrapper.mjs";

/** A tenant's id as the name of its record. */
const TENANT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Unwrapped keys of a wrapper that answers later, by tenant and key id. */
const unlocked = new Map();
let injected = null;

/** The wrapper this process uses instead of the file (a key service); null for the file again. */
export function useKeyWrapper(wrapper) {
  injected = wrapper;
  unlocked.clear();
}

export const keyWrapper = (env = process.env) => injected ?? createFileWrapper({ env });

export const tenantKeysDir = (env = process.env) => join(vaultRingDir(env), "tenants");

function recordFile(tenantId, env) {
  if (!TENANT_NAME.test(tenantId)) throw new Error(`vault: ${JSON.stringify(tenantId)} is no tenant id`);
  return join(tenantKeysDir(env), `${tenantId}.json`);
}

/** The record as it is now, or null for a tenant that has no key yet. */
export function readTenantRecord(tenantId, { env = process.env } = {}) {
  const file = recordFile(tenantId, env);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const record = JSON.parse(text);
  if (record?.version !== 1 || record.tenant !== tenantId) throw new Error(`vault: ${file} is not the key record of tenant ${tenantId}`);
  return record;
}

const writeRecord = (record, env) => writeFileAtomic(recordFile(record.tenant, env), `${JSON.stringify(record, null, 2)}\n`);

/** What `withLock` locks for a tenant's record, its directory made. */
function lockTarget(tenantId, env) {
  mkdirSync(tenantKeysDir(env), { recursive: true, mode: 0o700 });
  return recordFile(tenantId, env);
}

function assertLive(record) {
  if (record?.destroyed) throw new Error(`vault: the key of tenant ${record.tenant} was destroyed on ${record.destroyed}: what it sealed cannot be read, and nothing is sealed for it again`);
}

/** The tenants that have a live key. */
export function tenantsWithKeys({ env = process.env } = {}) {
  const dir = tenantKeysDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)).filter((id) => !readTenantRecord(id, { env }).destroyed);
}

/** The ids of every tenant key there ever was here, destroyed ones included: the ring's copies of them are theirs, not the installation's retired keys. */
export function tenantKeyIds({ env = process.env } = {}) {
  const dir = tenantKeysDir(env);
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((name) => name.endsWith(".json")).flatMap((name) => {
    const record = readTenantRecord(name.slice(0, -".json".length), { env });
    return record.destroyed ? record.destroyedKeys : Object.keys(record.keys);
  }));
}

const plainCopy = (kid, env) => join(vaultRingDir(env), `${kid}.key`);

/** Puts `key` where a release from before tenant keys finds it: the ring, beside an installation key that release asks for first. A copy that is not the whole key is made again. */
function keepPlainCopy(key, env) {
  if (!keyWrapper(env).plainCopies) return;
  loadVaultKey({ env, create: true });
  const file = plainCopy(keyId(key), env);
  if (!existsSync(file) || !decodeKeyFile(file).equals(key)) writeFileAtomic(file, `${key.toString("base64")}\n`);
}

const unwrapError = (tenantId, wrapper, error) => new Error(`vault: the key of tenant ${tenantId} was not unwrapped by ${wrapper.name}: ${error.message}`, { cause: error });

function checked(tenantId, kid, key) {
  if (key.length !== KEY_BYTES || keyId(key) !== kid) throw new Error(`vault: the record of tenant ${tenantId} holds another key under ${kid}`);
  return key;
}

/** The tenant key `kid` of `record`, or null when the tenant has no such key. Throws when it cannot be had: destroyed, the wrapping key gone, not unlocked. */
export function keyOfRecord(record, kid, { env = process.env } = {}) {
  if (record === null) return null;
  assertLive(record);
  if (!Object.hasOwn(record.keys, kid)) return null;
  const wrapper = keyWrapper(env);
  if (!wrapper.synchronous) {
    const key = unlocked.get(`${record.tenant}/${kid}`);
    if (!key) throw new Error(`vault: the key of tenant ${record.tenant} is not unlocked, and ${wrapper.name} answers later: unlock it first`);
    return key;
  }
  let key;
  try {
    key = wrapper.unwrap(record.tenant, record.keys[kid]);
  } catch (error) {
    throw unwrapError(record.tenant, wrapper, error);
  }
  return checked(record.tenant, kid, key);
}

/** Asks the wrapper for every key of the tenant and holds them for this process. What was held is let go first, so a service that does not answer leaves nothing open. */
export async function unlockTenantKeys(tenantId, { env = process.env } = {}) {
  for (const held of unlocked.keys()) if (held.startsWith(`${tenantId}/`)) unlocked.delete(held);
  const record = readTenantRecord(tenantId, { env });
  if (record === null) return;
  assertLive(record);
  const wrapper = keyWrapper(env);
  const keys = await Promise.all(Object.entries(record.keys).map(async ([kid, entry]) => {
    try {
      return [kid, checked(tenantId, kid, await wrapper.unwrap(tenantId, entry))];
    } catch (error) {
      throw unwrapError(tenantId, wrapper, error);
    }
  }));
  if (!wrapper.synchronous) for (const [kid, key] of keys) unlocked.set(`${tenantId}/${kid}`, key);
}

/** A record with `key` added as the current one. */
function withKey(record, tenantId, key, sealed) {
  return { version: 1, tenant: tenantId, ...record, current: keyId(key), keys: { ...record?.keys, [keyId(key)]: { ...sealed, createdAt: new Date().toISOString() } } };
}

/** The key that seals for the tenant now, made at its first use. */
export function sealingKey(tenantId, { env = process.env } = {}) {
  let record = readTenantRecord(tenantId, { env });
  let key = null;
  if (record === null) {
    const wrapper = keyWrapper(env);
    if (!wrapper.synchronous) throw new Error(`vault: tenant ${tenantId} has no key yet, and ${wrapper.name} answers later: create it first`);
    key = withLock(lockTarget(tenantId, env), () => {
      record = readTenantRecord(tenantId, { env });
      if (record !== null) return null;
      const fresh = randomBytes(KEY_BYTES);
      writeRecord(withKey(null, tenantId, fresh, wrapper.wrap(tenantId, fresh)), env);
      return fresh;
    });
  }
  if (key === null) {
    assertLive(record);
    key = keyOfRecord(record, record.current, { env });
  }
  keepPlainCopy(key, env);
  return key;
}

/**
 * A new current key for the tenant, the earlier ones kept, and the record saying values are moving to it: `{ from, to }`. A rotation already under way is answered
 * as it is, so asking again never makes a third key. `from` names what seals today for a tenant with no key yet.
 */
export async function addTenantKey(tenantId, { env = process.env, from = null } = {}) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readTenantRecord(tenantId, { env });
    assertLive(record);
    if (record?.rekey) return record.rekey;
    const wrapper = keyWrapper(env);
    const key = randomBytes(KEY_BYTES);
    const rekey = { from: record?.current ?? from, to: keyId(key) };
    writeRecord({ ...withKey(record, tenantId, key, await wrapper.wrap(tenantId, key)), rekey }, env);
    if (!wrapper.synchronous) unlocked.set(`${tenantId}/${rekey.to}`, key);
    keepPlainCopy(key, env);
    return rekey;
  });
}

/** The tenant's first key, for a wrapper that answers later (the file makes it at the first seal). Answers the current key's id. */
export async function createTenantKey(tenantId, { env = process.env } = {}) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readTenantRecord(tenantId, { env });
    assertLive(record);
    if (record) return record.current;
    const wrapper = keyWrapper(env);
    const key = randomBytes(KEY_BYTES);
    writeRecord(withKey(null, tenantId, key, await wrapper.wrap(tenantId, key)), env);
    if (!wrapper.synchronous) unlocked.set(`${tenantId}/${keyId(key)}`, key);
    keepPlainCopy(key, env);
    return keyId(key);
  });
}

/** Every value is on the new key: the record stops saying a rotation is under way. */
export function endTenantRekey(tenantId, { env = process.env } = {}) {
  withLock(lockTarget(tenantId, env), () => {
    const record = readTenantRecord(tenantId, { env });
    if (!record?.rekey) return;
    delete record.rekey;
    writeRecord(record, env);
  });
}

/** Removes the tenant's keys that no longer seal, with the ring's copies of them. Nothing while a rotation is under way. The ids removed. */
export function dropOldTenantKeys(tenantId, { env = process.env } = {}) {
  return withLock(lockTarget(tenantId, env), () => {
    const record = readTenantRecord(tenantId, { env });
    if (record === null || record.destroyed || record.rekey) return [];
    const old = Object.keys(record.keys).filter((kid) => kid !== record.current);
    for (const kid of old) {
      delete record.keys[kid];
      unlocked.delete(`${tenantId}/${kid}`);
    }
    if (old.length) writeRecord(record, env);
    for (const kid of old) rmSync(plainCopy(kid, env), { force: true });
    return old;
  });
}

/**
 * Wraps every tenant's keys again under a new wrapping key, one record at a time, so each is readable at every moment. Records still under an earlier wrapping key
 * mean an earlier run stopped half way: that one is finished, with no further key. The earlier wrapping keys stay until `retireWrappingKeys`.
 */
export async function rotateWrappingKey({ env = process.env } = {}) {
  const wrapper = keyWrapper(env);
  const tenants = tenantsWithKeys({ env });
  let resumed = false;
  for (const id of tenants) {
    const current = await wrapper.current(id);
    if (Object.values(readTenantRecord(id, { env }).keys).some((entry) => entry.wrappedBy !== current)) resumed = true;
  }
  if (tenants.length && !resumed) await wrapper.rotate(tenants);
  let rewrapped = 0;
  for (const id of tenants) {
    await withLockAsync(lockTarget(id, env), async () => {
      const record = readTenantRecord(id, { env });
      if (record.destroyed) return;
      const current = await wrapper.current(id);
      for (const [kid, entry] of Object.entries(record.keys)) {
        if (entry.wrappedBy === current) continue;
        const key = checked(id, kid, await wrapper.unwrap(id, entry));
        record.keys[kid] = { ...entry, ...(await wrapper.wrap(id, key)) };
        rewrapped += 1;
      }
      writeRecord(record, env);
    });
  }
  return { tenants, rewrapped, resumed };
}

/** Removes the wrapping keys no tenant's record names any more. Their ids. */
export async function retireWrappingKeys({ env = process.env } = {}) {
  const wrapper = keyWrapper(env);
  const tenants = tenantsWithKeys({ env });
  const keep = new Set(tenants.flatMap((id) => Object.values(readTenantRecord(id, { env }).keys).map((entry) => entry.wrappedBy)));
  const removed = [];
  for (const id of tenants) removed.push(...(await wrapper.retire(id, keep)));
  return removed;
}

/**
 * Destroys the tenant's key: the record says so first, so nothing is read or sealed from then on, then the ring's copies go and the wrapper is told. Running it again
 * finishes it. `revoked` is true when a copy of the wrapped key kept elsewhere (a backup) no longer unwraps either.
 */
export async function destroyTenantKey(tenantId, { env = process.env } = {}) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readTenantRecord(tenantId, { env });
    const keys = record?.destroyed ? record.destroyedKeys : Object.keys(record?.keys ?? {});
    writeRecord({ version: 1, tenant: tenantId, destroyed: record?.destroyed ?? new Date().toISOString(), destroyedKeys: keys }, env);
    for (const kid of keys) {
      unlocked.delete(`${tenantId}/${kid}`);
      rmSync(plainCopy(kid, env), { force: true });
    }
    const { revoked } = await keyWrapper(env).destroy(tenantId);
    return { keys, revoked };
  });
}
