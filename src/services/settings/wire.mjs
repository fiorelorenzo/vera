// The pieces of the Settings service assembled for one tenant, used by the service (`service.mjs`) and by the operator's
// `veractl config` (`src/cli/lib/config.mjs`), so both go through the same store, audit trail, jobs and validation.
import { holdMaintenance } from "../../shared/maintenance.mjs";
import { defaultOutDir } from "../../cli/lib/render.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { identityKeyFile, readIdentityKey, IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { clientsDir, configHome, subscriptionProxyPort } from "../../tenant/install.mjs";
import { credentialRootFor, resolveCredentialPath, subscriptionProxyAuthDir } from "../../render/render-env.mjs";
import { defaultDataDir } from "../../cli/lib/render.mjs";
import { keptDoc, keptTenant } from "./tenant-read.mjs";
import { createAccounts } from "./accounts.mjs";
import { createOwnKeys } from "./own-keys.mjs";
import { createBackups } from "./backups.mjs";
import { createUpdates } from "./updates.mjs";
import { createLinkedAccounts } from "./linked-accounts.mjs";
import { createGoogleAccounts } from "./google-accounts.mjs";
import { createHealth } from "./health.mjs";
import { createOutsideRetry } from "./outside-retry.mjs";
import { openAudit } from "./audit.mjs";
import { executorFor } from "./executors.mjs";
import { createJobs } from "./jobs.mjs";
import { createSettings } from "./settings.mjs";
import { openStore } from "./store.mjs";
import { openDatabaseStore } from "./database-store.mjs";
import { settingsSource } from "../../tenant/install.mjs";
import { serviceValues } from "../../install/service-spec.mjs";
import { existsSync } from "node:fs";
import { catalog } from "./connector-catalog/index.mjs";
import { parse as parseYaml } from "yaml";
import { createSettingsEraser } from "./erase.mjs";
import { desktopStatus } from "./desktop-status.mjs";
import { workspaceDirFor } from "../../tenant/workspace-dir.mjs";
import { settingsExporters, teamSettingsExporters } from "./export.mjs";
import { createErasedEntries } from "./erased-entries.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { installContext } from "../../install/backup/context.mjs";
import { challengeCounts, defaultChallengeFile } from "../escalation/challenge-count.mjs";
import { createGitHubAccounts } from "./github-accounts.mjs";
import { createPlanStore } from "../planning/store.mjs";
import { createRepositories, personIn } from "./repositories.mjs";
import { createGitHubTracker } from "./github-tracker.mjs";
import { createRecords } from "../projects/records.mjs";
import { createMongo } from "../skills/mongo.mjs";
import { mongoUri } from "../../shared/mongo-uri.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";

/** The browser profiles of a tenant, resolved the one way every caller resolves it. Loaded on first use: most requests never need it. */
const browserProfilesFor = async (tenant) => (await import("../../browsers/for-tenant.mjs")).browserProfilesFor(tenant);

/**
 * @param {{ tenant: object, tenantDir: string, can: Function, env?: NodeJS.ProcessEnv, executor?: object, resolveHost?: Function }} options
 *   `tenant` is the loaded tenant, which names the rebuild policy; `can` is the capability check.
 */
export async function wireSettings({ tenant, tenantDir, can, env = process.env, executor, resolveHost }) {
  const stateRoot = env.VERA_STATE_DIR ?? defaultStateDir(tenant.id);
  const state = join(stateRoot, "settings");
  // The head's database is reached on the first use: with the file source `veractl config` never does.
  let database = null;
  const close = async () => database?.close();
  const mongo = {
    db: async () => {
      if (database === null) {
        // A shell on the box is not given the password file a service is; it reads the installation's own.
        const password = serviceValues(tenant, { clientsDir: clientsDir(env) }).mongoPasswordFile;
        database = createMongo({ uri: mongoUri(password && existsSync(password) ? { MONGO_PASSWORD_FILE: password, ...env } : env), tenantId: tenant.id });
      }
      return database.db();
    },
  };
  const store = settingsSource(env) === "database"
    ? openDatabaseStore({ tenantDir, checkoutFile: join(state, "checkout.json"), db: mongo.db })
    : openStore({ tenantDir });
  const where = await store.init();
  const audit = openAudit({ file: join(state, "audit.jsonl"), keyFile: env.VERA_AUDIT_KEY_FILE || join(configHome(env), "audit", `${tenant.id}.key`) });
  const runner = executor ?? executorFor({ tenantId: tenant.id, env });
  const jobs = createJobs({ dir: join(state, "jobs"), executor: runner, rebuild: tenant.settings.rebuild, hold: () => holdMaintenance(defaultOutDir(tenant.id), "settings") });
  // What an undo may not put back: the entries of erased accounts (`erased-entries.mjs`).
  const erasedEntries = createErasedEntries({ file: join(state, "erased-entries.json"), key: () => readIdentityKey(env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id, configHome(env))) });
  const settings = createSettings({ tenantId: tenant.id, tenantDir, store, audit, jobs, erasedEntries, executor: runner, scratchDir: state, stateDir: stateRoot, can, env, resolveHost, browserProfilesFor, connectorCatalog: catalog, challengeCounts: () => challengeCounts(defaultChallengeFile()), desktop: () => desktopStatus({ outDir: defaultOutDir(tenant.id), workspaceDir: installContext({ stateDir: stateRoot }).workspaceDir ?? workspaceDirFor(tenant, env), tenantId: tenant.id }) });
  // Each person's own API keys, sealed in the credential root.
  const ownKeys = createOwnKeys({
    audit,
    env,
    tenantNow: async () => {
      try {
        return keptTenant(await readFile(join(tenantDir, "tenant.yaml"), "utf8"));
      } catch {
        return null;
      }
    },
    credentialRoot: (current) => credentialRootFor(current, clientsDir(env)),
  });
  // The accounts a person signs in to (the subscription proxy's): the tenant file is read fresh, like the settings core does.
  const accounts = createAccounts({
    audit,
    can,
    ownKeys,
    tenantNow: async () => {
      try {
        return keptTenant(await readFile(join(tenantDir, "tenant.yaml"), "utf8"));
      } catch {
        return null;
      }
    },
    docNow: async () => keptDoc(await readFile(join(tenantDir, "tenant.yaml"), "utf8")),
    credentialRoot: (current) => credentialRootFor(current, clientsDir(env)),
    identityKey: () => readIdentityKey(env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id, configHome(env))),
    preferencesFile: join(state, "account-preferences.json"),
    port: subscriptionProxyPort(env),
    proxyAuthDir: (current) => subscriptionProxyAuthDir(env.VERA_DATA ?? defaultDataDir(current)),
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // The tenant file, read fresh by the services below like the accounts' is.
  const tenantNow = async () => {
    try {
      return keptTenant(await readFile(join(tenantDir, "tenant.yaml"), "utf8"));
    } catch {
      return null;
    }
  };
  // The owner's backup: the installer's own code, started from here; the tenant file is read fresh, like the others'.
  const backups = createBackups({
    stateDir: stateRoot,
    audit,
    tenantNow,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // Each person's own WhatsApp and Telegram, linked from the Connections page; the tenant file is read fresh, like the others'. Adding and removing one is a change of the tenant file, made through the same pipeline as any other.
  const linkedAccounts = createLinkedAccounts({
    ownChanges: settings.ownChanges,
    audit,
    can,
    tenantNow,
    change: settings.change,
    jobs,
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // The Google accounts the install hosts: the client file of one about to be added and the sign-in of one added. A sign-in is opened on a browser profile the person may manage.
  const googleAccounts = createGoogleAccounts({
    uploads: settings.clientUploads,
    audit,
    can,
    tenantNow,
    browserProfilesFor,
    // Who reads the settings picks among every profile they manage; anyone else among their own.
    profilesOf: async (caller) => {
      const tenant = await tenantNow();
      return (await settings.browsers.list(caller, { own: !can(tenant, caller.email, "settings.read") })).profiles ?? [];
    },
    nameTaken: settings.googleNameTaken,
    keepCheck: settings.keepCheck,
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // What this installation runs, the newest release, and the update started from here: the updater is a container the guard starts.
  const updates = createUpdates({
    stateDir: stateRoot,
    audit,
    can,
    tenantNow,
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // The last result of the installation's own check: a read of the file the check leaves.
  const health = createHealth({ stateDir: stateRoot, tenantDir, audit, can, tenantNow, env });
  // An outside server a sync could not read: asked again, and synced once it answers.
  const outsideRetry = createOutsideRetry({ stateDir: stateRoot, clientsDir: clientsDir(env), tenantNow, jobs });
  // GitHub sign-ins and the repositories projects link.
  const person = personIn(mongo);
  const credential = (current, name) => credentialReader(current, env)(name);
  const github = createGitHubAccounts({ tenantNow, credential, mongo, person, can, keepApp: settings.codeSetup.githubAppMade, audit, env });
  // The code reader is told of a link taken away, so its copy goes with it.
  const reader = {
    forget: async (link) => {
      const current = await tenantNow();
      if (!current?.features.codeReader) return;
      await fetch(`http://127.0.0.1:${current.codeReader?.port ?? 8337}/v1/forget`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential(current, "CODE_READER_API_KEY")}`, "content-type": "application/json" },
        body: JSON.stringify(link),
        signal: AbortSignal.timeout(5000),
      });
    },
  };
  const repositories = createRepositories({ tenantNow, credential, mongo, accounts: github, person, reader, audit });
  const githubTracker = createGitHubTracker({ accounts: github, person, records: createRecords({ mongo, teamsOn: async () => (await tenantNow())?.features.teams === true }) });
  // What erasing a person does here (`erase.mjs`). The broker runs wherever this service does.
  const eraser = createSettingsEraser({
    settings,
    accounts,
    linkedAccounts,
    store,
    audit,
    erasedEntries,
    repositories,
    plans: createPlanStore({ mongo }),
    broker: createBrokerClient({ env }),
    tenantNow,
    configNow: async () => parseYaml(await readFile(join(tenantDir, "tenant.yaml"), "utf8")) ?? {},
    context: () => installContext({ stateDir: stateRoot }),
    stateDir: state,
    dataDir: env.VERA_DATA ?? defaultDataDir(tenant),
    clientsDir: clientsDir(env),
    fileOfCredential: (current, ref) => (current?.credentials?.[ref] === undefined ? null : resolveCredentialPath(clientsDir(env), current, current.credentials[ref])),
    env,
  });
  const exporters = settingsExporters({ accounts, browsers: settings.browsers, repositories, plans: createPlanStore({ mongo }), tenantNow, dataDir: env.VERA_DATA ?? defaultDataDir(tenant) });
  const teamExporters = teamSettingsExporters({ tenantNow, store });
  return { teamExporters, settings, accounts, backups, updates, linkedAccounts, googleAccounts, health, github, repositories, githubTracker, store, audit, jobs, where, stateRoot, eraser, close, exporters, outsideRetry };
}
