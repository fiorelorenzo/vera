// LOR-634: the pieces of the Settings service assembled for one tenant, used by the service (`service.mjs`) and by the operator's
// `assistant config` (`packages/cli/lib/config.mjs`), so both go through the same store, audit trail, jobs and validation.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultStateDir } from "@assistant/core/browser-gate-key.mjs";
import { identityKeyFile, readIdentityKey, IDENTITY_KEY_FILE_ENV } from "@assistant/core/identity-key.mjs";
import { clientsDir, configHome, subscriptionProxyPort } from "@assistant/core/install.mjs";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { createAccounts } from "./accounts.mjs";
import { createApprovals } from "./approvals.mjs";
import { createBackups } from "./backups.mjs";
import { createUpdates } from "./updates.mjs";
import { createLinkedAccounts } from "./linked-accounts.mjs";
import { createGoogleAccounts } from "./google-accounts.mjs";
import { createHealth } from "./health.mjs";
import { openAudit } from "./audit.mjs";
import { executorFor } from "./executors.mjs";
import { createJobs } from "./jobs.mjs";
import { askDispatch } from "./repos.mjs";
import { createSettings } from "./settings.mjs";
import { openStore } from "./store.mjs";
import { catalog } from "./connector-catalog/index.mjs";

/** The browser profiles of a tenant, resolved the one way every caller resolves it. Loaded on first use: most requests never need it. */
const browserProfilesFor = async (tenant) => (await import("@assistant/harness-container/for-tenant.mjs")).browserProfilesFor(tenant);

/**
 * @param {{ tenant: object, tenantDir: string, can: Function, env?: NodeJS.ProcessEnv, executor?: object, resolveHost?: Function }} options
 *   `tenant` is the loaded tenant, which names the deployment profile and the rebuild policy; `can` is the capability check.
 */
export async function wireSettings({ tenant, tenantDir, can, env = process.env, executor, resolveHost }) {
  const stateRoot = env.ASSISTANT_STATE_DIR ?? defaultStateDir(tenant.id);
  const state = join(stateRoot, "settings");
  const store = openStore({ tenantDir });
  const where = await store.init();
  const audit = openAudit({ file: join(state, "audit.jsonl"), keyFile: env.ASSISTANT_AUDIT_KEY_FILE || join(configHome(env), "audit", `${tenant.id}.key`) });
  const runner = executor ?? executorFor(tenant.deploy.profile, { tenantId: tenant.id, env });
  const jobs = createJobs({ dir: join(state, "jobs"), executor: runner, rebuild: tenant.settings.rebuild });
  // How each repository added from Settings stands (LOR-794) is asked of the dispatch service, which owns the repository folder.
  const identityKey = () => readIdentityKey(env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id, configHome(env)));
  const dispatchStatus = (current, caller) => askDispatch({ tenant: current, caller, env, identityKey });
  const settings = createSettings({ tenantId: tenant.id, tenantDir, store, audit, jobs, executor: runner, scratchDir: state, can, env, resolveHost, browserProfilesFor, dispatchStatus, connectorCatalog: catalog });
  // The accounts a person signs in to (the subscription proxy's): the tenant file is read fresh, like the settings core does.
  const accounts = createAccounts({
    audit,
    can,
    tenantNow: async () => {
      try {
        return parseTenantText(await readFile(join(tenantDir, "tenant.yaml"), "utf8"), "tenant.yaml");
      } catch {
        return null;
      }
    },
    credentialRoot: (current) => credentialRootFor(current, clientsDir(env)),
    identityKey: () => readIdentityKey(env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id, configHome(env))),
    preferencesFile: join(state, "account-preferences.json"),
    port: subscriptionProxyPort(env),
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // The tenant file, read fresh by the services below like the accounts' is.
  const tenantNow = async () => {
    try {
      return parseTenantText(await readFile(join(tenantDir, "tenant.yaml"), "utf8"), "tenant.yaml");
    } catch {
      return null;
    }
  };
  // LOR-1120: how each person's assignments ask for approval, kept per person and bounded by their role.
  const approvals = createApprovals({ audit, can, tenantNow, file: join(state, "approval-preferences.json") });
  // The owner's backup (LOR-778): the installer's own code, started from here; the tenant file is read fresh, like the others'.
  const backups = createBackups({
    stateDir: stateRoot,
    audit,
    tenantNow,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // LOR-782, LOR-937: each person's own WhatsApp and Telegram, linked from the Connections page; the tenant file is read fresh, like the others'. Adding and removing one is a change of the tenant file, made through the same pipeline as any other.
  const linkedAccounts = createLinkedAccounts({
    audit,
    can,
    tenantNow,
    change: settings.change,
    jobs,
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // LOR-800: the Google accounts the install hosts: the client file of one about to be added and the sign-in of one added. A sign-in is opened on a browser profile the person may manage.
  const googleAccounts = createGoogleAccounts({
    audit,
    can,
    tenantNow,
    browserProfilesFor,
    profilesOf: async (caller) => (await settings.browsers.list(caller)).profiles ?? [],
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // What this installation runs, the newest release, and the update started from here (LOR-779): the updater is a container the guard starts.
  const updates = createUpdates({
    stateDir: stateRoot,
    audit,
    can,
    tenantNow,
    env,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });
  // The last result of the installation's own check (LOR-783): a read of the file the check leaves.
  const health = createHealth({ stateDir: stateRoot, audit, can, tenantNow });
  return { settings, accounts, approvals, backups, updates, linkedAccounts, googleAccounts, health, store, audit, jobs, where, stateRoot };
}
