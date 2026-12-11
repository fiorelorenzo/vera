// LOR-1148: what the installation holds, found where it is kept, as the records of the secret index (`packages/core/secret-index.mjs`). Reads the tenant and the
// directories; writes nothing. Run at the Settings service's start (`reconcileIndex`, which writes the index and nothing else) and by `assistant vault`.
//
// Where each kind of secret is (and so what this reads):
//   - the tenant's credentials (`credentials:`): a file of the tenant's credentials folder, or a `{ path }` of the shared folder; bare or an envelope bound to `<tenant>/<ref>`
//   - a machine key (`secrets:`, LOR-975): a sealed file of its own bound to `<tenant>/secrets/<name>`, or an alias of a credential (a record with no value of its own)
//   - a sealed file under `secrets/` that no key names any more (removing a name never deleted its file): an orphan, listed so a rekey still moves it
//   - the GitHub App (`<state>/settings/github`): the app's `secrets` and each person's `tokens`, envelopes inside JSON records
//   - the hosted accounts: a Google account's client file (sealed, in the credentials folder), its sign-in (the container's own file under `data/gws-accounts`), and the
//     WhatsApp and Telegram sessions, which live in their container's volume (listed, never touched)
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultStateDir } from "@assistant/core/browser-gate-key.mjs";
import { clientsDir } from "@assistant/core/install.mjs";
import { hostedOf } from "@assistant/core/hosted-servers.mjs";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { canonical, openSecretIndex, sealedFilesIn } from "@assistant/core/secret-index.mjs";
import { typedSecrets } from "@assistant/core/secret-schema.mjs";
import { credentialAad } from "@assistant/core/vault.mjs";
import { isPersonal, ownerOf } from "./personal.mjs";
import { refsOfServer } from "./servers.mjs";

/** The Settings service's own state directory for a tenant (`<state>/settings`, where `wire.mjs` keeps its audit trail and jobs and `github.mjs` its records). */
export const settingsDirOf = (tenantId, env = process.env) => join(env.ASSISTANT_STATE_DIR ?? defaultStateDir(tenantId), "settings");

/** The directories the records' stores are under, for this tenant, this environment and this Settings state directory. */
export function secretRoots({ tenant, env = process.env, settingsDir }) {
  return {
    credentials: credentialRootFor(tenant, clientsDir(env)),
    clients: clientsDir(env),
    github: join(settingsDir, "github"),
    data: env.ASSISTANT_DATA ?? join(dirname(settingsDir), "data"),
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

  // The GitHub App's records: what github.mjs keeps under <state>/settings/github, read here only to say where each envelope is.
  const app = jsonOf(join(roots.github, "app.json"));
  if (app && typeof app.secrets === "string") {
    records.push({ id: "github/app", type: "github-app", ...held, origin: "github", note: "the GitHub App's client secret and private key", store: { kind: "sealed-field", root: "github", path: "app.json", field: "secrets", aad: credentialAad(tenantId, "github-app") } });
  }
  let users = [];
  try {
    users = readdirSync(join(roots.github, "users")).filter((name) => /^[0-9a-f]{40}\.json$/.test(name));
  } catch {
    // no one has connected a GitHub account
  }
  for (const name of users) {
    const user = jsonOf(join(roots.github, "users", name));
    if (!user || user.uid === undefined) continue;
    const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
    records.push({ id: `github/user/${name.slice(0, -".json".length)}`, type: "github-token", ...(email ? { class: "personal", owner: email, roles: [] } : held), origin: "github", note: "a person's own GitHub access and refresh tokens", store: { kind: "sealed-field", root: "github", path: `users/${name}`, field: "tokens", aad: credentialAad(tenantId, `github-user/${user.uid}`) } });
  }
  return records;
}

/**
 * Makes the index say what the installation holds now: the one write of the service's start, and the whole of the migration. Idempotent (an index that already says it
 * is not rewritten) and it changes no value, no envelope and no key, so what a release before read keeps opening.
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
