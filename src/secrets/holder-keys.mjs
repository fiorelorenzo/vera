// The keys that seal what the vault holds (`vault.mjs`). Each belongs to a holder: whoever owns the secret, a person or, for what is nobody's own, the installation. A
// team, when there are teams, is one more kind of holder with the same record. A holder's key is kept only wrapped by a key wrapper (`key-wrapper.mjs`), and an
// envelope names its holder by the id of the key that sealed it: every key is one holder's.
//
// The record, `<ring>/holders/<tenant>.json`, one for the installation of a tenant id:
//   { version: 1, tenant, holders: { "installation": H, "p-<random>": H & { names: { userIds: [], addresses: [] } } } }
//   H = { current, keys: { <key id>: { wrappedBy, wrapped, createdAt } }, rekey? } | { destroyed, destroyedKeys }
// `current` seals; the other keys open what was sealed before a rotation until the owner drops them; `rekey: { from, to }` says a rotation is moving values and is
// finished by running it again. A person is known by their account ids and addresses, which is what a record says of its owner: the holder of a sealed value is
// checked against that. A destroyed holder keeps no name: nothing of it is read, and somebody who comes back gets a new one.
//
// Where the wrapper keeps `plainCopies` (the file at home), each key is also a key of the installation's ring, `<ring>/<key id>.key`: a release from before these
// records opens an envelope by the id it names, so a rollback to it reads everything sealed since. This release never reads those copies for a key a record names.
// The release a rollback can no longer go back before is the one that stops writing them.
//
// A wrapper that answers later (a key service) cannot be asked from the vault's synchronous reads: a process unlocks a tenant id's keys first (`unlockKeys`), and the
// record is still read at every use, so a destroyed or dropped key is refused at once.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEY_BYTES, decodeKeyFile, keyId, loadVaultKey, vaultRingDir, withLock, withLockAsync, writeFileAtomic } from "./envelope.mjs";
import { createFileWrapper } from "./key-wrapper.mjs";

/** The holder of what is nobody's own. */
export const INSTALLATION = "installation";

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

export const holderKeysDir = (env = process.env) => join(vaultRingDir(env), "holders");

function recordFile(tenantId, env) {
  if (!TENANT_NAME.test(tenantId)) throw new Error(`vault: ${JSON.stringify(tenantId)} is no tenant id`);
  return join(holderKeysDir(env), `${tenantId}.json`);
}

/** The record as it is now, or null where nothing has a key yet. */
export function readHolders(tenantId, { env = process.env } = {}) {
  const file = recordFile(tenantId, env);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const record = JSON.parse(text);
  if (record?.version !== 1 || record.tenant !== tenantId) throw new Error(`vault: ${file} is not the key record of ${tenantId}`);
  return record;
}

const emptyRecord = (tenantId) => ({ version: 1, tenant: tenantId, holders: {} });
const writeRecord = (record, env) => writeFileAtomic(recordFile(record.tenant, env), `${JSON.stringify(record, null, 2)}\n`);

/** What `withLock` locks for a tenant's record, its directory made. */
function lockTarget(tenantId, env) {
  mkdirSync(holderKeysDir(env), { recursive: true, mode: 0o700 });
  return recordFile(tenantId, env);
}

/** The tenant ids that have a record here. */
export function tenantsWithKeys({ env = process.env } = {}) {
  const dir = holderKeysDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
}

const idsOf = (holder) => (holder.destroyed ? holder.destroyedKeys : Object.keys(holder.keys));

/** The ids of every holder key there ever was here, destroyed ones included: the ring's copies of them are theirs, not the installation's retired keys. */
export function holderKeyIds({ env = process.env } = {}) {
  return new Set(tenantsWithKeys({ env }).flatMap((tenantId) => Object.values(readHolders(tenantId, { env }).holders).flatMap(idsOf)));
}

/** The live holders of a record, `[id, holder]`. */
export const liveHolders = (record) => Object.entries(record?.holders ?? {}).filter(([, holder]) => !holder.destroyed);

/** Whose the key `kid` is: `{ id, holder }`, or null when the record names it under nobody. */
export function holderOfKey(record, kid) {
  for (const [id, holder] of Object.entries(record?.holders ?? {})) if (idsOf(holder).includes(kid)) return { id, holder };
  return null;
}

/** Whether a holder is the person a record says owns it, by account id or address. */
export const holds = (holder, owner) =>
  Boolean(owner) && ((owner.userId !== undefined && (holder.names?.userIds ?? []).includes(owner.userId)) || (owner.email !== undefined && (holder.names?.addresses ?? []).includes(owner.email)));

/** How a holder is named to the person running the vault. */
export const nameOf = (id, holder) => (id === INSTALLATION ? "the installation" : holder.names?.addresses?.[0] ?? holder.names?.userIds?.[0] ?? id);

const plainCopy = (kid, env) => join(vaultRingDir(env), `${kid}.key`);

/** Puts `key` where a release from before these records finds it: the ring, beside an installation key that release asks for first. A copy that is not the whole key is made again. */
function keepPlainCopy(key, env) {
  if (!keyWrapper(env).plainCopies) return;
  loadVaultKey({ env, create: true });
  const file = plainCopy(keyId(key), env);
  if (!existsSync(file) || !decodeKeyFile(file).equals(key)) writeFileAtomic(file, `${key.toString("base64")}\n`);
}

/** What the wrapper is given to tell one holder's key from another's. */
const wrapName = (tenantId, id) => `${tenantId}/${id}`;

const unwrapError = (tenantId, wrapper, error) => new Error(`vault: a key of ${tenantId} was not unwrapped by ${wrapper.name}: ${error.message}`, { cause: error });

function checked(tenantId, kid, key) {
  if (key.length !== KEY_BYTES || keyId(key) !== kid) throw new Error(`vault: the record of ${tenantId} holds another key under ${kid}`);
  return key;
}

function assertLive(tenantId, id, holder) {
  if (holder.destroyed) throw new Error(`vault: the key of ${id === INSTALLATION ? `the installation of ${tenantId}` : `a person of ${tenantId}`} was destroyed on ${holder.destroyed}: what it sealed cannot be read`);
}

/** The key `kid` of holder `id`. Throws when it cannot be had: destroyed, the wrapping key gone, not unlocked. */
export function keyOf(record, id, kid, { env = process.env } = {}) {
  const holder = record.holders[id];
  assertLive(record.tenant, id, holder);
  const wrapper = keyWrapper(env);
  if (!wrapper.synchronous) {
    const key = unlocked.get(`${record.tenant}/${kid}`);
    if (!key) throw new Error(`vault: a key of ${record.tenant} is not unlocked, and ${wrapper.name} answers later: unlock it first`);
    return key;
  }
  let key;
  try {
    key = wrapper.unwrap(wrapName(record.tenant, id), holder.keys[kid]);
  } catch (error) {
    throw unwrapError(record.tenant, wrapper, error);
  }
  return checked(record.tenant, kid, key);
}

/** Asks the wrapper for every key of the tenant and holds them for this process. What was held is let go first, so a service that does not answer leaves nothing open. */
export async function unlockKeys(tenantId, { env = process.env } = {}) {
  for (const held of unlocked.keys()) if (held.startsWith(`${tenantId}/`)) unlocked.delete(held);
  const record = readHolders(tenantId, { env });
  if (record === null) return;
  const wrapper = keyWrapper(env);
  const keys = await Promise.all(liveHolders(record).flatMap(([id, holder]) => Object.entries(holder.keys).map(async ([kid, entry]) => {
    try {
      return [kid, checked(tenantId, kid, await wrapper.unwrap(wrapName(tenantId, id), entry))];
    } catch (error) {
      throw unwrapError(tenantId, wrapper, error);
    }
  })));
  if (!wrapper.synchronous) for (const [kid, key] of keys) unlocked.set(`${tenantId}/${kid}`, key);
}

/** `holder` with `key` added as the current one. */
const withKey = (holder, key, sealed) => ({ ...holder, current: keyId(key), keys: { ...holder?.keys, [keyId(key)]: { ...sealed, createdAt: new Date().toISOString() } } });

const distinct = (...values) => [...new Set(values.filter((value) => typeof value === "string" && value !== ""))];

/**
 * The holder that is `owner`'s, or null when there is none yet. `also` are other identities of the same person (their signed identity, their account), which find a
 * holder known by them and are recorded on it: an account id first, then an address that no other account holds.
 */
function findHolder(record, owner, also) {
  if (owner === null) return record.holders[INSTALLATION] ? INSTALLATION : null;
  const people = liveHolders(record).filter(([id]) => id !== INSTALLATION);
  const userId = owner.userId ?? also?.userId;
  const email = owner.email ?? also?.email;
  const byId = userId && people.find(([, holder]) => holder.names.userIds.includes(userId));
  if (byId) return byId[0];
  const byAddress = email && people.find(([, holder]) => holder.names.addresses.includes(email) && (!userId || holder.names.userIds.length === 0));
  return byAddress ? byAddress[0] : null;
}

/** The names holder `id` should have, with what `owner` and `also` add that no other live holder already goes by; null when it adds nothing. */
function withNames(record, id, owner, also) {
  if (id === INSTALLATION) return null;
  const held = record.holders[id]?.names ?? { userIds: [], addresses: [] };
  const claimed = (kind, value) => liveHolders(record).some(([other, holder]) => other !== id && (holder.names?.[kind] ?? []).includes(value));
  const userIds = distinct(...held.userIds, ...distinct(owner.userId, also?.userId).filter((value) => !claimed("userIds", value)));
  const addresses = distinct(...held.addresses, ...distinct(owner.email, also?.email).filter((value) => !claimed("addresses", value)));
  return userIds.length === held.userIds.length && addresses.length === held.addresses.length ? null : { userIds, addresses };
}

/**
 * The key that seals `owner`'s secrets now (null is the installation), made at its first use: `{ id, key }`. A wrapper that answers later makes it beforehand
 * (`createKey`).
 */
export function sealingKey(tenantId, owner, { env = process.env, also } = {}) {
  let record = readHolders(tenantId, { env });
  let id = record && findHolder(record, owner, also);
  let key = null;
  if (id === null || withNames(record, id, owner, also)) {
    const wrapper = keyWrapper(env);
    withLock(lockTarget(tenantId, env), () => {
      record = readHolders(tenantId, { env }) ?? emptyRecord(tenantId);
      id = findHolder(record, owner, also);
      if (id === null) {
        if (!wrapper.synchronous) throw new Error(`vault: there is no key yet for a holder of ${tenantId}, and ${wrapper.name} answers later: create it first`);
        id = owner === null ? INSTALLATION : `p-${randomBytes(8).toString("hex")}`;
        key = randomBytes(KEY_BYTES);
        record.holders[id] = withKey(owner === null ? {} : { names: { userIds: [], addresses: [] } }, key, wrapper.wrap(wrapName(tenantId, id), key));
      }
      const names = withNames(record, id, owner, also);
      if (names) record.holders[id].names = names;
      writeRecord(record, env);
    });
  }
  assertLive(tenantId, id, record.holders[id]);
  key ??= keyOf(record, id, record.holders[id].current, { env });
  keepPlainCopy(key, env);
  return { id, key };
}

/** `sealingKey` for a wrapper that answers later: the holder and its first key are made where there are none. Answers the holder's id. */
export async function createKey(tenantId, owner, { env = process.env, also } = {}) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readHolders(tenantId, { env }) ?? emptyRecord(tenantId);
    let id = findHolder(record, owner, also);
    if (id === null) {
      const wrapper = keyWrapper(env);
      id = owner === null ? INSTALLATION : `p-${randomBytes(8).toString("hex")}`;
      const key = randomBytes(KEY_BYTES);
      record.holders[id] = withKey(owner === null ? {} : { names: { userIds: [], addresses: [] } }, key, await wrapper.wrap(wrapName(tenantId, id), key));
      if (!wrapper.synchronous) unlocked.set(`${tenantId}/${keyId(key)}`, key);
      keepPlainCopy(key, env);
    }
    const names = withNames(record, id, owner, also);
    if (names) record.holders[id].names = names;
    writeRecord(record, env);
    return id;
  });
}

/** The rotations under way, `[{ holder, from, to }]`. */
export const pendingRekeys = (record) => liveHolders(record).filter(([, holder]) => holder.rekey).map(([id, holder]) => ({ holder: id, ...holder.rekey }));

/**
 * Starts a rotation: a new current key for every holder, the earlier ones kept, and a holder for each of `owners` (`{ owner, also }`, null is the installation) who
 * has none yet, all in one write, with the record saying values are moving: `{ resumed, keys: [{ holder, from, to }] }`. `from` of a new holder is the key that sealed
 * its values until now. A rotation already under way is answered as it is, so asking again never makes another key for it.
 */
export async function addHolderKeys(tenantId, { env = process.env, owners = [], from = null } = {}) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readHolders(tenantId, { env }) ?? emptyRecord(tenantId);
    const under = pendingRekeys(record);
    if (under.length) return { resumed: true, keys: under };
    const wrapper = keyWrapper(env);
    const made = [];
    const rotate = async (id, holder, earlier) => {
      const key = randomBytes(KEY_BYTES);
      const rekey = { from: earlier, to: keyId(key) };
      record.holders[id] = { ...withKey(holder, key, await wrapper.wrap(wrapName(tenantId, id), key)), rekey };
      made.push({ key, holder: id, ...rekey });
    };
    for (const [id, holder] of liveHolders(record)) await rotate(id, holder, holder.current);
    for (const { owner, also } of owners) {
      let id = findHolder(record, owner, also);
      if (id === null) {
        id = owner === null ? INSTALLATION : `p-${randomBytes(8).toString("hex")}`;
        await rotate(id, owner === null ? {} : { names: { userIds: [], addresses: [] } }, from);
      }
      const names = withNames(record, id, owner, also);
      if (names) record.holders[id].names = names;
    }
    if (made.length === 0) return { resumed: false, keys: [] };
    writeRecord(record, env);
    for (const { key, to } of made) {
      if (!wrapper.synchronous) unlocked.set(`${tenantId}/${to}`, key);
      keepPlainCopy(key, env);
    }
    return { resumed: false, keys: made.map(({ holder, from: was, to }) => ({ holder, from: was, to })) };
  });
}

/** Rewrites the record under its lock; `change(record)` answers what to return, and whether it changed anything. */
function update(tenantId, env, change) {
  return withLock(lockTarget(tenantId, env), () => {
    const record = readHolders(tenantId, { env });
    if (record === null) return undefined;
    const { changed, result } = change(record);
    if (changed) writeRecord(record, env);
    return result;
  });
}

/** Every value is on the new keys: the record stops saying a rotation is under way. */
export function endRekeys(tenantId, { env = process.env } = {}) {
  update(tenantId, env, (record) => {
    const under = liveHolders(record).filter(([, holder]) => holder.rekey);
    for (const [, holder] of under) delete holder.rekey;
    return { changed: under.length > 0 };
  });
}

/** Removes the keys that no longer seal, of every holder with no rotation under way, with the ring's copies of them. The ids removed. */
export function dropOldKeys(tenantId, { env = process.env } = {}) {
  const old = update(tenantId, env, (record) => {
    const removed = [];
    for (const [, holder] of liveHolders(record)) {
      if (holder.rekey) continue;
      for (const kid of Object.keys(holder.keys)) {
        if (kid === holder.current) continue;
        delete holder.keys[kid];
        removed.push(kid);
      }
    }
    return { changed: removed.length > 0, result: removed };
  }) ?? [];
  for (const kid of old) {
    unlocked.delete(`${tenantId}/${kid}`);
    rmSync(plainCopy(kid, env), { force: true });
  }
  return old;
}

/**
 * Wraps every holder's keys again under a new wrapping key, one tenant's record at a time, so each is readable at every moment. Keys still under an earlier wrapping
 * key mean an earlier run stopped half way: that one is finished, with no further key. The earlier wrapping keys stay until `retireWrappingKeys`.
 */
export async function rotateWrappingKey({ env = process.env } = {}) {
  const wrapper = keyWrapper(env);
  const all = () => tenantsWithKeys({ env }).flatMap((tenantId) => liveHolders(readHolders(tenantId, { env })).map(([id, holder]) => ({ tenantId, id, holder, name: wrapName(tenantId, id) })));
  const holders = all();
  let resumed = false;
  for (const { name, holder } of holders) {
    const current = await wrapper.current(name);
    if (Object.values(holder.keys).some((entry) => entry.wrappedBy !== current)) resumed = true;
  }
  if (holders.length && !resumed) await wrapper.rotate(holders.map(({ name }) => name));
  let rewrapped = 0;
  for (const tenantId of tenantsWithKeys({ env })) {
    await withLockAsync(lockTarget(tenantId, env), async () => {
      const record = readHolders(tenantId, { env });
      for (const [id, holder] of liveHolders(record)) {
        const name = wrapName(tenantId, id);
        const current = await wrapper.current(name);
        for (const [kid, entry] of Object.entries(holder.keys)) {
          if (entry.wrappedBy === current) continue;
          const key = checked(tenantId, kid, await wrapper.unwrap(name, entry));
          holder.keys[kid] = { ...entry, ...(await wrapper.wrap(name, key)) };
          rewrapped += 1;
        }
      }
      writeRecord(record, env);
    });
  }
  return { holders: holders.length, rewrapped, resumed };
}

/** Removes the wrapping keys no record names any more. Their ids. */
export async function retireWrappingKeys({ env = process.env } = {}) {
  const wrapper = keyWrapper(env);
  const holders = tenantsWithKeys({ env }).flatMap((tenantId) => liveHolders(readHolders(tenantId, { env })).map(([id, holder]) => ({ name: wrapName(tenantId, id), holder })));
  const keep = new Set(holders.flatMap(({ holder }) => Object.values(holder.keys).map((entry) => entry.wrappedBy)));
  const removed = [];
  for (const { name } of holders) removed.push(...(await wrapper.retire(name, keep)));
  return removed;
}

/** The keys of every holder destroyed here, whenever it was. */
const destroyedKeyIds = (record) => Object.values(record?.holders ?? {}).flatMap((holder) => holder.destroyedKeys ?? []);

/**
 * Destroys the keys of the holders `matching` picks: the record says so first, so nothing they sealed is read from then on, then the ring's copies go and the wrapper
 * is told. The last two are done for every holder ever destroyed here, on every run: one cut off after the record said so left copies nobody could name again, since
 * a destroyed holder keeps no name. `{ holders, keys, revoked }` of those picked: `revoked` is true when a copy of a wrapped key kept elsewhere (a backup) no longer
 * unwraps.
 */
async function destroy(tenantId, matching, env) {
  return withLockAsync(lockTarget(tenantId, env), async () => {
    const record = readHolders(tenantId, { env });
    const found = Object.entries(record?.holders ?? {}).filter(([id, holder]) => !holder.destroyed && matching(id, holder));
    for (const [id, holder] of found) record.holders[id] = { destroyed: new Date().toISOString(), destroyedKeys: idsOf(holder) };
    if (found.length) writeRecord(record, env);
    for (const kid of destroyedKeyIds(record)) {
      unlocked.delete(`${tenantId}/${kid}`);
      rmSync(plainCopy(kid, env), { force: true });
    }
    let revoked = found.length > 0;
    for (const [id, holder] of Object.entries(record?.holders ?? {})) {
      if (!holder.destroyed) continue;
      const answer = await keyWrapper(env).destroy(wrapName(tenantId, id));
      if (found.some(([mine]) => mine === id)) revoked = answer.revoked && revoked;
    }
    return { holders: found.map(([id]) => id), keys: found.flatMap(([id]) => record.holders[id].destroyedKeys), revoked };
  });
}

const theirs = (holder, { userId, addresses = [] }) => holds(holder, { userId }) || addresses.some((email) => holds(holder, { email }));

/** The keys of a person: every holder known by their account id or one of their addresses. The last step of erasing them. */
export async function destroyPersonKeys(tenantId, person, { env = process.env } = {}) {
  if (readHolders(tenantId, { env }) === null) return { holders: [], keys: [], revoked: false };
  return destroy(tenantId, (id, holder) => id !== INSTALLATION && theirs(holder, person), env);
}

/** The ids of every key of a person's live holders. */
export const personKeyIds = (tenantId, person, { env = process.env } = {}) =>
  liveHolders(readHolders(tenantId, { env })).filter(([id, holder]) => id !== INSTALLATION && theirs(holder, person)).flatMap(([, holder]) => idsOf(holder));

/** What is left of a person's keys: their live holders, and any copy of a destroyed key the ring still holds, which a run cut off leaves until it is taken up again. */
export function countPersonKeys(tenantId, person, { env = process.env } = {}) {
  const record = readHolders(tenantId, { env });
  const live = liveHolders(record).filter(([id, holder]) => id !== INSTALLATION && theirs(holder, person)).length;
  return live + destroyedKeyIds(record).filter((kid) => existsSync(plainCopy(kid, env))).length;
}

/**
 * A person's address changed: whoever holds `from` also goes by `to` from now, so their secrets open under either while the change is made. `finish()` takes `from`
 * away (an address may be somebody else's later), `undo()` takes away what was added. Nothing changes where `to` is already somebody else's, unless `join` says the
 * other key is this person's too (a secret typed again under the new address made one): both then go by it, and each opens what it sealed.
 */
export function renameAddress(tenantId, from, to, { env = process.env, join: both = false } = {}) {
  const has = (holder, address) => (holder.names?.addresses ?? []).includes(address);
  const added = [];
  const renamed = update(tenantId, env, (record) => {
    const theirs = liveHolders(record).filter(([, holder]) => has(holder, from));
    if (!both && liveHolders(record).some(([id, holder]) => has(holder, to) && !theirs.some(([mine]) => mine === id))) return { changed: false, result: [] };
    for (const [id, holder] of theirs) {
      if (has(holder, to)) continue;
      holder.names.addresses.push(to);
      added.push(id);
    }
    return { changed: added.length > 0, result: theirs.map(([id]) => id) };
  }) ?? [];
  const drop = (ids, address) => ids.length && update(tenantId, env, (record) => {
    for (const id of ids) {
      const holder = record.holders[id];
      if (holder && !holder.destroyed) holder.names.addresses = holder.names.addresses.filter((each) => each !== address);
    }
    return { changed: true };
  });
  return { renamed: renamed.length, finish: () => void drop(renamed, from), undo: () => void drop(added, to) };
}
