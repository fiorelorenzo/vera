// What the installation holds, found where it is kept, as the records of the secret index (`src/secrets/secret-index.mjs`). Reads the tenant and the
// directories; writes nothing. Run at the Settings service's start (`reconcileIndex`, which writes the index and nothing else) and by `veractl vault`.
//
// Where each kind of secret is (and so what this reads):
//   - the tenant's credentials (`credentials:`): a file of the tenant's credentials folder, or a `{ path }` of the shared folder; bare or an envelope bound to `<tenant>/<ref>`
//   - a machine key (`secrets:`): a sealed file of its own bound to `<tenant>/secrets/<name>`, or an alias of a credential (a record with no value of its own)
//   - a sealed file under `secrets/` that no key names any more (removing a name never deleted its file): an orphan, listed so a rekey still moves it
//   - the hosted accounts: a Google account's client file (sealed, in the credentials folder), its sign-in (the container's own file under `data/gws-accounts`), and the
//     WhatsApp and Telegram sessions, which live in their container's volume (listed, never touched)
//   - a person's own API keys (`own-keys.mjs`): a sealed file each under `own-keys/` of the credentials folder, named by its index
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { hostedOf } from "../../tenant/hosted-servers.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { canonical, inspect, openSecretIndex, reseal, sealedFilesIn } from "../../secrets/secret-index.mjs";
import { sealingKey } from "../../secrets/holder-keys.mjs";
import { typedSecrets } from "../../secrets/secret-schema.mjs";
import { credentialAad, keyId } from "../../secrets/vault.mjs";
import { ownKeyAad, ownKeyFile, readOwnKeyIndex } from "./own-keys.mjs";
import { isPersonal, ownerOf } from "./personal.mjs";
import { refsOfServer } from "./servers.mjs";

/** The Settings service's own state directory for a tenant (`<state>/settings`, where `wire.mjs` keeps its audit trail and jobs). */
export const settingsDirOf = (tenantId, env = process.env) => join(env.VERA_STATE_DIR ?? defaultStateDir(tenantId), "settings");

/** The directories the records' stores are under, for this tenant, this environment and this Settings state directory. */
export function secretRoots({ tenant, env = process.env, settingsDir }) {
  return {
    credentials: credentialRootFor(tenant, clientsDir(env)),
    clients: clientsDir(env),
    data: env.VERA_DATA ?? join(dirname(settingsDir), "data"),
  };
}

/** Where the sealed index is kept: beside the Settings service's other state, so a backup of that state carries it. */
export const indexFileFor = (settingsDir) => join(settingsDir, "secret-index.sealed");

const held = { class: "shared", owner: null, roles: [] };

/** The credential refs of people's own connectors, with their owner: `Map<ref, email>`. */
function personalRefs(tenant) {
  const refs = new Map();
  for (const server of tenant.servers ?? []) if (isPersonal(server)) for (const ref of refsOfServer(server)) refs.set(ref, ownerOf(server));
  return refs;
}

function jsonOf(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Every secret of the installation as index records.
 * @param {{ tenant: object, roots: ReturnType<typeof secretRoots> }} args
 */
export function censusOf({ tenant, roots }) {
  const records = [];
  const owners = personalRefs(tenant);
  const tenantId = tenant.id;

  for (const [ref, value] of Object.entries(tenant.credentials ?? {})) {
    const owner = owners.get(ref);
    records.push({
      id: `credential/${ref}`,
      type: "token",
      ...(owner ? { class: "personal", owner, roles: [] } : held),
      origin: "credential",
      note: null,
      store: typeof value === "string"
        ? { kind: "sealed-file", root: "credentials", path: value, aad: credentialAad(tenantId, ref) }
        : { kind: "sealed-file", root: "clients", path: value.path, aad: credentialAad(tenantId, ref) },
    });
  }

  const named = new Set();
  for (const [name, entry] of typedSecrets(tenant.secrets)) {
    const common = { id: `machine-key/${name}`, type: entry.type, class: entry.class, owner: entry.owner, roles: entry.roles, origin: "machine-key", note: entry.note };
    if (entry.credential !== null) {
      records.push({ ...common, store: { kind: "alias", of: `credential/${entry.credential}` } });
    } else {
      named.add(entry.file);
      records.push({ ...common, store: { kind: "sealed-file", root: "credentials", path: entry.file, aad: credentialAad(tenantId, `secrets/${name}`) } });
    }
  }
  for (const name of sealedFilesIn(roots.credentials)) {
    if (named.has(`secrets/${name}.secret`)) continue;
    records.push({ id: `orphan/${name}`, type: "token", ...held, origin: "orphan", note: "a sealed file no key of secrets: names", store: { kind: "sealed-file", root: "credentials", path: `secrets/${name}.secret`, aad: credentialAad(tenantId, `secrets/${name}`) } });
  }

  for (const [userId, person] of Object.entries(readOwnKeyIndex(roots.credentials))) {
    for (const providerId of Object.keys(person.keys)) {
      records.push({ id: `own-key/${userId}/${providerId}`, type: "token", class: "personal", owner: person.email, roles: [], origin: "own-key", note: "a person's own key of a model provider", store: { kind: "sealed-file", root: "credentials", path: ownKeyFile(userId, providerId), aad: ownKeyAad(tenantId, userId, providerId) } });
    }
  }

  for (const server of hostedOf(tenant, "google-workspace")) {
    const who = server.owner ? { class: "personal", owner: ownerOf(server), roles: [] } : held;
    if (server.hosted.clientFile) {
      records.push({ id: `hosted/${server.name}/client`, type: "hosted-account", ...who, origin: "hosted", note: "the Google OAuth client of the account", store: { kind: "sealed-file", root: "credentials", path: server.hosted.clientFile, aad: credentialAad(tenantId, server.hosted.clientFile) } });
    }
    if (server.hosted.email) {
      records.push({ id: `hosted/${server.name}/sign-in`, type: "hosted-account", ...who, origin: "hosted", note: "the account's own sign-in, kept by its container", store: { kind: "container", where: "gws-accounts", root: "data", path: `gws-accounts/${server.name}/credentials/${server.hosted.email}.json` } });
    }
  }
  for (const [kind, where, files] of [
    ["openwa", "the session volume of the openwa container", [["adminKeyFile", "admin-key", "the key OpenWA was first started with"]]],
    ["telegram", "the data volume of the telegram containers", [["apiIdFile", "api-id", "the Telegram application's id"], ["apiHashFile", "api-hash", "the Telegram application's hash"]]],
  ]) {
    for (const server of hostedOf(tenant, kind)) {
      const who = server.owner ? { class: "personal", owner: ownerOf(server), roles: [] } : held;
      records.push({ id: `hosted/${server.name}`, type: "hosted-account", ...who, origin: "hosted", note: null, store: { kind: "container", where } });
      // The files the container is started with, named by the server and read by name: a bare value put there by the installer, or sealed if somebody sealed it.
      for (const [field, word, note] of files) {
        if (server.hosted[field]) records.push({ id: `hosted/${server.name}/${word}`, type: "hosted-account", ...held, origin: "hosted", note, store: { kind: "sealed-file", root: "credentials", path: server.hosted[field], aad: credentialAad(tenantId, server.hosted[field]) } });
      }
    }
  }
  return records;
}

/**
 * Seals under its owner's key every sealed value, and the index under the installation's, that is under another: what an update from a release with one key for
 * everything leaves, what that release wrote after a rollback to it, and what a rekey did not finish. It moves values one file at a time, so it stops and resumes like
 * one, and a release from before reads them all (`holder-keys.mjs`, the plain copies). A value that does not open, or that is under somebody else's key, stays as it is
 * and is named. Nothing sealed, no key is made.
 * @returns {{ moved: number, failed: { id: string, error: string }[] }}
 */
export function adoptHolderKeys({ tenant, env = process.env, settingsDir }) {
  const roots = secretRoots({ tenant, env, settingsDir });
  const records = canonical(tenant.id, censusOf({ tenant, roots })).entries;
  const sealed = records.filter((record) => inspect(record, roots).scheme === "vault");
  const index = openSecretIndex({ file: indexFileFor(settingsDir), tenantId: tenant.id, env });
  const report = { moved: 0, failed: [] };
  if (sealed.length === 0 && !index.sealing()) return report;
  for (const record of sealed) {
    try {
      if (reseal(record, roots, { tenant, env }) === "rekeyed") report.moved += 1;
    } catch (error) {
      report.failed.push({ id: record.id, kid: inspect(record, roots).kid, error: error.message });
    }
  }
  const sealing = index.sealing();
  if (sealing && sealing.kid !== keyId(sealingKey(tenant.id, null, { env }).key)) index.rewrite(records);
  return report;
}

/**
 * Makes the index say what the installation holds now, at each start of the service. Idempotent (an index that already says it is not rewritten) and it changes no
 * value.
 * @returns {{ total: number, wrote: boolean, byType: Record<string, number> }}
 */
export function reconcileIndex({ tenant, env = process.env, settingsDir }) {
  const roots = secretRoots({ tenant, env, settingsDir });
  const records = canonical(tenant.id, censusOf({ tenant, roots })).entries;
  const index = openSecretIndex({ file: indexFileFor(settingsDir), tenantId: tenant.id, env });
  const wrote = index.write(records);
  const byType = {};
  for (const record of records) byType[record.type] = (byType[record.type] ?? 0) + 1;
  return { total: records.length, wrote, byType };
}
