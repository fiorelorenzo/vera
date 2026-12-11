// LOR-1148: `assistant vault rekey`, and `status`. Moving every secret the installation holds to a new vault key without losing one.
//
// The order is what makes it safe to stop at any point:
//   1. the new key and the old one are written to the ring (`stageVaultKey`), and a marker `vault-keys/rekey.json` says which rekey is under way;
//   2. the new key is made the active one (`activateVaultKey`): from here every value written is sealed with it, so what is left to move only shrinks;
//   3. each value that is sealed under another key, or in a v1 envelope, is opened with its own key and sealed again under the new one, one file at a time (each
//      replaced atomically, the new envelope opened again first, a file somebody else wrote meanwhile left alone);
//   4. the index file is sealed again, every value is read back and must name the new key, the marker goes, and, only when the owner asked (`dropOld`) and every value was
//      moved, the retired keys are deleted.
// A crash or an error at any point leaves a ring that opens every value (the old key stays in it), and running it again finishes the same rekey: it never makes a third
// key for a rekey that is under way. `rotate: false` runs step 3 alone, on the active key, which is how a v1 envelope becomes a v2 one without a new key.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inspect, reseal } from "./secret-index.mjs";
import { activateVaultKey, forgetRetiredKeys, keyId, loadKeyRing, loadVaultKey, stageVaultKey, vaultKeyFile, vaultRingDir, withLock, writeFileAtomic } from "./vault.mjs";

const markerFile = (env) => join(vaultRingDir(env), "rekey.json");

/** The rekey under way, `{ from, to }`, or null. */
export function pendingRekey(env = process.env) {
  try {
    const marker = JSON.parse(readFileSync(markerFile(env), "utf8"));
    return typeof marker?.from === "string" && typeof marker?.to === "string" ? { from: marker.from, to: marker.to } : null;
  } catch {
    return null;
  }
}

/**
 * What the installation holds and how it is sealed: `{ active, retired, rekeyUnderWay, counts, byKey, rows }`. Reads every store; changes nothing, creates no key.
 * @param {{ records: object[], roots: object, env?: NodeJS.ProcessEnv, index?: { sealing: () => object|null } }} args
 */
export function vaultStatus({ records, roots, env = process.env, index }) {
  const ring = existsSync(vaultKeyFile(env)) || existsSync(vaultRingDir(env)) ? loadKeyRing({ env }) : new Map();
  const active = existsSync(vaultKeyFile(env)) ? keyId(loadVaultKey({ env })) : null;
  const counts = { total: records.length, vault: 0, v1: 0, v2: 0, plain: 0, none: 0, alias: 0, container: 0, damaged: 0, unknownKey: 0 };
  const byKey = {};
  const rows = records.map((record) => {
    const seen = inspect(record, roots);
    if (seen.scheme === "vault") {
      counts.vault += 1;
      counts[seen.version === 1 ? "v1" : "v2"] += 1;
      const name = seen.kid ?? "none (v1)";
      byKey[name] = (byKey[name] ?? 0) + 1;
      if (seen.kid !== null && !ring.has(seen.kid)) counts.unknownKey += 1;
    } else if (seen.scheme in counts) {
      counts[seen.scheme] += 1;
    }
    return { id: record.id, type: record.type, class: record.class, origin: record.origin, scheme: seen.scheme, version: seen.version, kid: seen.kid };
  });
  return { active, retired: [...ring.keys()].filter((kid) => kid !== active), rekeyUnderWay: pendingRekey(env), index: index?.sealing() ?? null, counts, byKey, rows };
}

/**
 * Removes the retired keys from the ring, but only when nothing needs them: every sealed value is a v2 envelope naming the active key, and the index file is sealed under it.
 * `{ dropped, blocked }`: the ids of the keys removed, or the ids of what still needs a retired key (nothing is removed then).
 */
export function dropRetiredKeys({ records, roots, env = process.env, index }) {
  const active = keyId(loadVaultKey({ env }));
  const blocked = records.filter((record) => {
    const seen = inspect(record, roots);
    return seen.scheme === "vault" && !(seen.version === 2 && seen.kid === active);
  }).map((record) => record.id);
  const sealing = index?.sealing();
  if (sealing && sealing.kid !== active) blocked.push("the secret index");
  if (pendingRekey(env) !== null) blocked.push("a rekey under way");
  return blocked.length > 0 ? { dropped: [], blocked } : { dropped: forgetRetiredKeys({ env }), blocked };
}

/**
 * Moves every sealed value to a new key (a rekey under way is finished instead), or, with `rotate: false`, onto the active key.
 * `afterEntry(record, outcome)` is called after each value is handled; whatever it throws stops the run there, as a crash would.
 * `index`, when given, has its file sealed again under the new key (`rewrite(records)`).
 * @returns {{ from: string|null, to: string|null, rotated: boolean, resumed: boolean, total: number, rekeyed: number, current: number, skipped: number, failed: {id: string, error: string}[], leftover: string[], dropped: string[] }}
 */
export function rekey({ records, roots, env = process.env, rotate = true, dropOld = false, index, afterEntry = () => {} }) {
  const report = { from: null, to: null, rotated: false, resumed: false, total: records.length, rekeyed: 0, current: 0, skipped: 0, failed: [], leftover: [], dropped: [] };
  const sealed = records.filter((record) => inspect(record, roots).scheme === "vault");
  if (sealed.length === 0 && pendingRekey(env) === null && !index?.sealing()) return report;
  const lockTarget = `${vaultKeyFile(env)}.rekey`;
  return withLock(lockTarget, () => {
    const under = pendingRekey(env);
    let target;
    if (under !== null) {
      // The same rekey again: its new key is in the ring, whether or not it was made active before the stop.
      activateVaultKey(under.to, { env });
      Object.assign(report, { from: under.from, to: under.to, resumed: true });
      target = loadVaultKey({ env });
    } else if (rotate) {
      const staged = stageVaultKey({ env });
      writeFileAtomic(markerFile(env), `${JSON.stringify({ from: staged.from, to: staged.to })}\n`);
      activateVaultKey(staged.to, { env });
      Object.assign(report, { from: staged.from, to: staged.to, rotated: true });
      target = loadVaultKey({ env });
    } else {
      target = loadVaultKey({ env });
      Object.assign(report, { from: keyId(target), to: keyId(target) });
    }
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
    if (index && report.failed.length === 0) index.rewrite(records);
    for (const record of sealed) {
      const seen = inspect(record, roots);
      if (seen.scheme === "vault" && !(seen.version === 2 && seen.kid === keyId(target))) report.leftover.push(record.id);
    }
    const complete = report.failed.length === 0 && report.leftover.length === 0;
    if (complete) {
      rmSync(markerFile(env), { force: true });
      if (dropOld) report.dropped = dropRetiredKeys({ records, roots, env, index }).dropped;
    }
    return report;
  });
}
