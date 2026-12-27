// Which browser profiles a person may use, and what the panel calls them. One place, asked by the live service (the panel's
// list) and by the dispatch server's head surface (taking control), so the two can never disagree.
//
// A profile is usable when it is one of the tenant's browser mounts, or one the Settings area made (`<state>/settings/
// browser-profiles.json`, one record per profile with its owner) and the box's own registry still lists. A profile of the
// machine that is neither is nobody's here, as in `src/services/settings/browsers.mjs`, unless the tenant set
// `browserPanel.machineProfiles`: then it is listed too, and it is the installation's, the owner's to use. A mount is reached by
// `canReachServer` and a made profile by the person it was made for (a record of one with no owner is nobody's);
// no role overrides an owner.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { mountOfProfile } from "./profile-mount.mjs";

/**
 * Where the Settings service keeps what it made (`src/services/settings/wire.mjs`). On the compose profile that service has the administrator's home and the
 * services another one, so a service that reads the records is told where the Settings directory is mounted for it (`BROWSER_PROFILE_RECORDS_FILE`).
 */
export const profileRecordsFile = (tenantId, env = process.env) => env.BROWSER_PROFILE_RECORDS_FILE || join(env.VERA_STATE_DIR ?? defaultStateDir(String(tenantId)), "settings", "browser-profiles.json");

/** The records of the profiles Settings made, `{}` when there are none or the file cannot be read. */
export function readProfileRecords(file) {
  try {
    if (!existsSync(file)) return {};
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

const portOf = (cdpUrl) => {
  try {
    return Number(new URL(cdpUrl).port);
  } catch {
    return NaN;
  }
};

/**
 * Every profile of the tenant, mounted or made in Settings (and, with `machine`, every other one the registry lists), as the
 * live reader takes them.
 * @param {{ mounts: Array<{ name: string, port: number, pictures?: boolean, label: object }>, registry: Array<{ name: string, cdpUrl: string }>, records: object, machine?: boolean }} input
 *   `mounts` are `profilesOf`'s; `registry` is the harness's own list; `machine` is the tenant's `browserPanel.machineProfiles`.
 * @returns {Array<{ name: string, port: number, pictures: boolean, label: { it: string, en: string }, handoffName: string|null, mount: string|null, owner: string|null }>}
 */
export function allProfiles({ mounts, registry, records, machine = false }) {
  const byPort = new Map(registry.map((r) => [portOf(r.cdpUrl), r.name]));
  // A name a person gave the profile (Settings' rename) is kept in its record under the registry's name and shown in both languages, for a
  // mounted profile and a made one alike; without it the mount's own title (or the registry name) stands.
  const storedLabel = (name) => {
    const label = name !== null && Object.hasOwn(records, name) ? records[name]?.label : null;
    return typeof label === "string" && label.trim() !== "" ? label : null;
  };
  const out = mounts.map((m) => {
    const handoffName = byPort.get(m.port) ?? null;
    const given = storedLabel(handoffName);
    return { ...m, label: given ? { it: given, en: given } : m.label, pictures: m.pictures !== false, handoffName, mount: m.name, owner: null };
  });
  const taken = new Set(out.flatMap((m) => [m.name, m.port]));
  for (const r of registry) {
    const record = Object.hasOwn(records, r.name) ? records[r.name] : null;
    const port = portOf(r.cdpUrl);
    if ((!record?.createdBy && !machine) || !Number.isInteger(port) || taken.has(r.name) || taken.has(port)) continue;
    taken.add(r.name).add(port);
    // The registry's own name, as typed: the chip says `e2e-scratch`, not a prettified guess. A machine profile has no record, so
    // no owner: the installation's (`machine`).
    out.push({ name: r.name, port, pictures: true, label: { it: storedLabel(r.name) ?? r.name, en: storedLabel(r.name) ?? r.name }, handoffName: r.name, mount: null, owner: normalizeEmail(record?.owner) || null, ...(record?.createdBy ? {} : { machine: true }) });
  }
  return out;
}

/** Whether `caller` may use `profile` (an entry of `allProfiles`). */
export function mayUseProfile(tenant, caller, profile) {
  if (profile.mount) return canReachServer(tenant, caller, profile.mount);
  // A profile of the box's own is the installation's, its owner's to use; one made here with no owner is nobody's.
  if (profile.machine) return caller?.isOwner === true;
  return Boolean(profile.owner) && profile.owner === normalizeEmail(caller?.email);
}

/**
 * Whether `caller` may use the profile the HOST calls `name` (a handoff's, a screen's): the mount that drives it, a profile
 * Settings made, or with `browserPanel.machineProfiles` any other (the installation's). Only the records are read, so it
 * needs no browser: whether the profile exists is the handoff's own question.
 */
export function mayUseProfileNamed(tenant, caller, name, records) {
  const mount = mountOfProfile(tenant, name);
  if (mount) return canReachServer(tenant, caller, mount);
  const record = Object.hasOwn(records, name) ? records[name] : null;
  if (!record?.createdBy) return tenant.browserPanel?.machineProfiles === true && caller?.isOwner === true;
  const owner = normalizeEmail(record.owner) || null;
  return owner !== null && owner === normalizeEmail(caller?.email);
}

/** The entry that `name` names, by its panel name or by the registry's own: what `?browser=<name>` and a handoff resolve through. */
export const findProfile = (profiles, name) => profiles.find((p) => p.name === name) ?? profiles.find((p) => p.handoffName === name) ?? null;
