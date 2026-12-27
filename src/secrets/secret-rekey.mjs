// `veractl vault rekey`, `status` and `drop-old-keys`: moving every secret a tenant holds to a new key of its own without losing one.
//
// The order is what makes it safe to stop at any point:
//   1. the new key is added to the tenant's record, made the one that seals, and the record says which rotation is under way (one atomic write, `addTenantKey`): from
//      here every value written is sealed with it, so what is left to move only shrinks;
//   2. each value sealed under another key is opened with its own key and sealed again under the new one, one file at a time (each replaced atomically, the new
//      envelope opened again first, a file somebody else wrote meanwhile left alone), then whatever `others` moves (the sign-ins kept in the database);
//   3. the index file is sealed again, every value is read back and must name the new key, the record stops saying a rotation is under way, and, only when the owner
//      asked (`dropOld`) and every value was moved, the earlier keys are dropped.
// A crash or an error at any point leaves every value readable (the earlier keys stay), and running it again finishes the same rotation: it never makes a third key
// for a rotation that is under way.
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { inspect, reseal } from "./secret-index.mjs";
import { addTenantKey, dropOldTenantKeys, endTenantRekey, readTenantRecord, retireWrappingKeys, sealingKey, tenantKeyIds, unlockTenantKeys } from "./tenant-keys.mjs";
import { forgetRetiredKeys, keyId, loadKeyRing, loadVaultKey, vaultKeyFile, vaultRingDir } from "./vault.mjs";
import { withLockAsync } from "./envelope.mjs";

/** The rotation of the tenant's key under way, `{ from, to }`, or null. */
export const pendingRekey = (tenantId, env = process.env) => readTenantRecord(tenantId, { env })?.rekey ?? null;

const installationKid = (env) => (existsSync(vaultKeyFile(env)) ? keyId(loadVaultKey({ env })) : null);

/**
 * What the installation holds and how it is sealed: `{ active, wrappedBy, retired, rekeyUnderWay, counts, byKey, rows }`. `active` is the key new values are sealed
 * with, the tenant's own (`wrappedBy` its wrapping key) once it has one. Reads every store; changes nothing, creates no key and unwraps none.
 * @param {{ tenantId: string, records: object[], roots: object, env?: NodeJS.ProcessEnv, index?: { sealing: () => object|null } }} args
 */
export function vaultStatus({ tenantId, records, roots, env = process.env, index }) {
  const record = readTenantRecord(tenantId, { env });
  const own = record && !record.destroyed ? Object.keys(record.keys) : [];
  const ring = existsSync(vaultKeyFile(env)) || existsSync(vaultRingDir(env)) ? loadKeyRing({ env }) : new Map();
  const active = own.length ? record.current : installationKid(env);
  const copies = tenantKeyIds({ env });
  const known = new Set([...own, ...[...ring.keys()].filter((kid) => !copies.has(kid))]);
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
    return { id: entry.id, type: entry.type, class: entry.class, origin: entry.origin, scheme: seen.scheme, kid: seen.kid };
  });
  return {
    active,
    wrappedBy: own.length ? record.keys[record.current].wrappedBy : null,
    destroyed: record?.destroyed ?? null,
    retired: [...known].filter((kid) => kid !== active),
    rekeyUnderWay: record?.rekey ?? null,
    index: index?.sealing() ?? null,
    counts,
    byKey,
    rows,
  };
}

/**
 * Removes what nothing needs any more, when every sealed value and the index are on the key that seals now: the tenant's earlier keys, the installation's retired
 * ones, and the wrapping keys no tenant's record names. `{ dropped, wrapping, blocked }`: the ids removed, or what still needs an earlier key (nothing is removed
 * then). `others` moves what is sealed outside the files first and reports what it could not.
 * @param {{ tenantId: string, records: object[], roots: object, env?: NodeJS.ProcessEnv, index?: object, others?: () => Promise<{ failed: { id: string }[] }> }} args
 */
export async function dropRetiredKeys({ tenantId, records, roots, env = process.env, index, others }) {
  const record = readTenantRecord(tenantId, { env });
  const active = record?.current ?? installationKid(env);
  const blocked = records.filter((entry) => {
    const seen = inspect(entry, roots);
    return seen.scheme === "vault" && seen.kid !== active;
  }).map((entry) => entry.id);
  const sealing = index?.sealing();
  if (sealing && sealing.kid !== active) blocked.push("the secret index");
  if (record?.rekey) blocked.push("a rekey under way");
  if (blocked.length === 0 && others) blocked.push(...(await others()).failed.map((failure) => failure.id));
  if (blocked.length > 0) return { dropped: [], wrapping: [], blocked };
  const dropped = [...(record ? dropOldTenantKeys(tenantId, { env }) : []), ...forgetRetiredKeys({ env })];
  return { dropped, wrapping: await retireWrappingKeys({ env }), blocked };
}

/**
 * Moves every sealed value to a new key of the tenant (a rotation under way is finished instead).
 * `afterEntry(record, outcome)` is called after each value is handled; whatever it throws stops the run there, as a crash would.
 * `index`, when given, has its file sealed again under the new key (`rewrite(records)`). `others` moves what is sealed outside the files.
 * @returns {Promise<{ from: string|null, to: string|null, rotated: boolean, resumed: boolean, total: number, rekeyed: number, current: number, skipped: number, failed: {id: string, error: string}[], leftover: string[], dropped: string[] }>}
 */
export async function rekey({ tenantId, records, roots, env = process.env, dropOld = false, index, others, afterEntry = () => {} }) {
  const report = { from: null, to: null, rotated: false, resumed: false, total: records.length, rekeyed: 0, current: 0, skipped: 0, failed: [], leftover: [], dropped: [] };
  const sealed = records.filter((record) => inspect(record, roots).scheme === "vault");
  if (sealed.length === 0 && readTenantRecord(tenantId, { env }) === null && !index?.sealing()) return report;
  mkdirSync(dirname(vaultKeyFile(env)), { recursive: true, mode: 0o700 });
  return withLockAsync(`${vaultKeyFile(env)}.rekey`, async () => {
    const resumed = readTenantRecord(tenantId, { env })?.rekey != null;
    const { from, to } = await addTenantKey(tenantId, { env, from: installationKid(env) });
    Object.assign(report, { from, to, resumed, rotated: !resumed });
    await unlockTenantKeys(tenantId, { env });
    // The new key, through the same door as every seal: a ring copy a release from before removed is put back before a value is sealed under it.
    const target = sealingKey(tenantId, { env });
    for (const record of sealed) {
      let outcome;
      try {
        outcome = reseal(record, roots, { key: target, env });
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
    for (const record of sealed) {
      const seen = inspect(record, roots);
      if (seen.scheme === "vault" && seen.kid !== to) report.leftover.push(record.id);
    }
    if (report.failed.length === 0 && report.leftover.length === 0) {
      endTenantRekey(tenantId, { env });
      if (dropOld) report.dropped = (await dropRetiredKeys({ tenantId, records, roots, env, index })).dropped;
    }
    return report;
  });
}
