// `veractl vault rekey`, `status` and `drop-old-keys`: moving every secret the installation holds to new keys, each its owner's, without losing one.
//
// The order is what makes it safe to stop at any point:
//   1. every holder gets a new key, made the one that seals, whoever owns a sealed value and has no key yet gets one, and the record says which rotations are under
//      way (one atomic write, `addHolderKeys`): from here every value written is sealed with them, so what is left to move only shrinks;
//   2. each value under another key is opened with it and sealed again under its owner's key, one file at a time (each replaced atomically, the new envelope opened
//      again first, a file somebody else wrote meanwhile left alone), then whatever `others` moves (the sign-ins kept in the database);
//   3. the index file is sealed again, every value is read back and must name a key that seals, the record stops saying a rotation is under way, and, only when the
//      owner asked (`dropOld`) and every value was moved, the earlier keys are dropped.
// A crash or an error at any point leaves every value readable (the earlier keys stay), and running it again finishes the same rotation: a holder whose rotation is
// under way never gets another key. The same move, without new keys, is how an update seals what earlier releases sealed (`secret-census.mjs`).
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { withLockAsync } from "./envelope.mjs";
import { INSTALLATION, addHolderKeys, dropOldKeys, endRekeys, holderKeyIds, holderOfKey, liveHolders, nameOf, pendingRekeys, readHolders, retireWrappingKeys, unlockKeys } from "./holder-keys.mjs";
import { ownerOfAad } from "./owners.mjs";
import { inspect, reseal } from "./secret-index.mjs";
import { forgetRetiredKeys, keyId, loadKeyRing, loadVaultKey, vaultKeyFile, vaultRingDir } from "./vault.mjs";

/** The rotations under way, `[{ holder, from, to }]`, or null. */
export function pendingRekey(tenantId, env = process.env) {
  const under = pendingRekeys(readHolders(tenantId, { env }));
  return under.length ? under : null;
}

const installationKid = (env) => (existsSync(vaultKeyFile(env)) ? keyId(loadVaultKey({ env })) : null);

/** The keys that seal now: each holder's current one, or the installation's key file where nobody has a key yet. */
function currentKeys(record, env) {
  const holders = liveHolders(record);
  return new Set(holders.length ? holders.map(([, holder]) => holder.current) : [installationKid(env)]);
}

/** Who each sealed value and the index should be sealed for, as far as their records say: one that cannot be told is named when it is moved. */
function ownersOf(sealed, { tenant, roots, env, index }) {
  const record = readHolders(tenant.id, { env });
  const owners = index?.sealing() ? [{ owner: null }] : [];
  for (const entry of sealed) {
    // A sealed file nothing names stays with whoever's key it is under.
    if (entry.origin === "orphan" && holderOfKey(record, inspect(entry, roots).kid)) continue;
    try {
      owners.push({ owner: ownerOfAad(entry.store.aad, tenant), also: entry.origin === "own-key" ? { email: entry.owner } : undefined });
    } catch {
      // Named as a failure when it is moved.
    }
  }
  return owners;
}

/**
 * What the installation holds and how it is sealed: `{ active, holders, retired, rekeyUnderWay, counts, byKey, rows }`. `active` is the key that seals what is
 * nobody's own now; `holders` are the keys, the installation's and each person's (`who`, `current`, `earlier`, the `wrappedBy` of the current one). Reads every
 * store; changes nothing, creates no key and unwraps none.
 * @param {{ tenantId: string, records: object[], roots: object, env?: NodeJS.ProcessEnv, index?: { sealing: () => object|null } }} args
 */
export function vaultStatus({ tenantId, records, roots, env = process.env, index }) {
  const record = readHolders(tenantId, { env });
  const holders = liveHolders(record).map(([id, holder]) => ({ holder: id, who: nameOf(id, holder), current: holder.current, earlier: Object.keys(holder.keys).filter((kid) => kid !== holder.current), wrappedBy: holder.keys[holder.current].wrappedBy }));
  const ring = existsSync(vaultKeyFile(env)) || existsSync(vaultRingDir(env)) ? loadKeyRing({ env }) : new Map();
  const copies = holderKeyIds({ env });
  const known = new Set([...holders.flatMap((each) => [each.current, ...each.earlier]), ...[...ring.keys()].filter((kid) => !copies.has(kid))]);
  const active = holders.find((each) => each.holder === INSTALLATION)?.current ?? installationKid(env);
  const counts = { total: records.length, vault: 0, plain: 0, none: 0, alias: 0, container: 0, damaged: 0, unknownKey: 0 };
  const byKey = {};
  const rows = records.map((entry) => {
    const seen = inspect(entry, roots);
    if (seen.scheme === "vault") {
      counts.vault += 1;
      byKey[seen.kid] = (byKey[seen.kid] ?? 0) + 1;
      if (!known.has(seen.kid)) counts.unknownKey += 1;
    } else if (seen.scheme in counts) {
      counts[seen.scheme] += 1;
    }
    const sealedBy = seen.kid ? holderOfKey(record, seen.kid)?.id ?? null : null;
    return { id: entry.id, type: entry.type, class: entry.class, origin: entry.origin, scheme: seen.scheme, kid: seen.kid, holder: sealedBy };
  });
  const under = pendingRekeys(record);
  return {
    active,
    holders,
    destroyed: Object.values(record?.holders ?? {}).filter((holder) => holder.destroyed).length,
    retired: [...known].filter((kid) => kid !== active && !holders.some((each) => each.current === kid)),
    rekeyUnderWay: under.length ? under : null,
    index: index?.sealing() ?? null,
    counts,
    byKey,
    rows,
  };
}

/**
 * Removes what nothing needs any more, when every sealed value and the index are under keys that seal now: the holders' earlier keys, the installation's retired ones,
 * and the wrapping keys no record names. `{ dropped, wrapping, blocked }`: the ids removed, or what still needs an earlier key (nothing is removed then). `others`
 * moves what is sealed outside the files first and reports what it could not.
 * @param {{ tenantId: string, records: object[], roots: object, env?: NodeJS.ProcessEnv, index?: object, others?: () => Promise<{ failed: { id: string }[] }> }} args
 */
export async function dropRetiredKeys({ tenantId, records, roots, env = process.env, index, others }) {
  const record = readHolders(tenantId, { env });
  const current = currentKeys(record, env);
  const blocked = records.filter((entry) => {
    const seen = inspect(entry, roots);
    return seen.scheme === "vault" && !current.has(seen.kid);
  }).map((entry) => entry.id);
  const sealing = index?.sealing();
  if (sealing && !current.has(sealing.kid)) blocked.push("the secret index");
  if (pendingRekeys(record).length) blocked.push("a rekey under way");
  if (blocked.length === 0 && others) blocked.push(...(await others()).failed.map((failure) => failure.id));
  if (blocked.length > 0) return { dropped: [], wrapping: [], blocked };
  const dropped = [...(record ? dropOldKeys(tenantId, { env }) : []), ...forgetRetiredKeys({ env })];
  return { dropped, wrapping: await retireWrappingKeys({ env }), blocked };
}

/**
 * Gives every holder a new key and moves every sealed value to its owner's (a rotation under way is finished instead).
 * `afterEntry(record, outcome)` is called after each value is handled; whatever it throws stops the run there, as a crash would.
 * `index`, when given, has its file sealed again (`rewrite(records)`). `others` moves what is sealed outside the files.
 * @returns {Promise<{ rotated: boolean, resumed: boolean, keys: {holder: string, from: string, to: string}[], total: number, rekeyed: number, current: number, skipped: number, failed: {id: string, error: string}[], leftover: string[], dropped: string[] }>}
 */
export async function rekey({ tenant, records, roots, env = process.env, dropOld = false, index, others, afterEntry = () => {} }) {
  const tenantId = tenant.id;
  const report = { rotated: false, resumed: false, keys: [], total: records.length, rekeyed: 0, current: 0, skipped: 0, failed: [], leftover: [], dropped: [] };
  const sealed = records.filter((record) => inspect(record, roots).scheme === "vault");
  if (sealed.length === 0 && readHolders(tenantId, { env }) === null && !index?.sealing()) return report;
  mkdirSync(dirname(vaultKeyFile(env)), { recursive: true, mode: 0o700 });
  return withLockAsync(`${vaultKeyFile(env)}.rekey`, async () => {
    const { resumed, keys } = await addHolderKeys(tenantId, { env, owners: ownersOf(sealed, { tenant, roots, env, index }), from: installationKid(env) });
    Object.assign(report, { resumed, rotated: !resumed && keys.length > 0, keys });
    await unlockKeys(tenantId, { env });
    for (const record of sealed) {
      let outcome;
      try {
        outcome = reseal(record, roots, { tenant, env });
      } catch (error) {
        report.failed.push({ id: record.id, error: error.message });
        outcome = "failed";
      }
      if (outcome === "rekeyed") report.rekeyed += 1;
      else if (outcome === "current") report.current += 1;
      else if (outcome === "skipped") report.skipped += 1;
      afterEntry(record, outcome);
    }
    report.skipped += records.length - sealed.length;
    if (others) report.failed.push(...(await others()).failed);
    if (index && report.failed.length === 0) index.rewrite(records);
    const current = currentKeys(readHolders(tenantId, { env }), env);
    for (const record of sealed) {
      const seen = inspect(record, roots);
      if (seen.scheme === "vault" && !current.has(seen.kid)) report.leftover.push(record.id);
    }
    if (report.failed.length === 0 && report.leftover.length === 0) {
      endRekeys(tenantId, { env });
      if (dropOld) report.dropped = (await dropRetiredKeys({ tenantId, records, roots, env, index })).dropped;
    }
    return report;
  });
}
