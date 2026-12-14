#!/usr/bin/env node
// The Settings service: `settings` service, one per tenant with `features.settings`. Loopback HTTP that the
// head's Settings area calls with a key and the signed identity of the person; it validates, commits, applies and audits
// what an admin changes (`settings.mjs`). Usage: node service.mjs [--port 8328]
//
// Environment (install.env is read first, as for every entry point):
//   VERA_TENANT_DIR / VERA_TENANT   which tenant it serves (required)
//   VERA_CLIENTS_DIR                      where the credentials live (the `SETTINGS_API_KEY` file, the vault's files)
//   VERA_STATE_DIR                        audit trail and jobs go to `<it>/settings` (default `<state>/<tenant>`)
//   VERA_VAULT_KEY_FILE                   the vault's key (default `<config home>/vault.key`)
//   VERA_IDENTITY_KEY_FILE                the key identities are verified with (default `<config home>/identity/<tenant>.key`)
//   SETTINGS_HOST, SETTINGS_PORT               where to listen (default 127.0.0.1 and `settings.port`). Any host that is not
//                                              loopback also needs SETTINGS_ALLOW_NON_LOOPBACK=1: a deployment whose head
//                                              reaches it over a private container network says so on purpose.
//   SETTINGS_BROWSER_ACCOUNTS_SECONDS          how often each running browser profile's sign-ins are read (default 60, least 5)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadInstallEnv, clientsDir } from "../../tenant/install.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { ensureSettingsKey, resolveCredentialPath, settingsKeyPath } from "../../render/render-env.mjs";
import { tenantDir as servedTenantDir, tenantId as servedTenantId } from "../../tenant/tenant-dir.mjs";
import { loadAccess } from "./access.mjs";
import { createServer } from "./http.mjs";
import { wireSettings } from "./wire.mjs";
import { reconcileIndex, settingsDirOf } from "./secret-census.mjs";

loadInstallEnv();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const tenantDir = servedTenantDir();
const tenant = loadTenant(tenantDir);
if (!tenant.features.settings) {
  log({ level: "error", msg: "features.settings is off for this tenant; nothing to serve" });
  process.exit(1);
}
const id = servedTenantId();
const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? process.env.SETTINGS_PORT ?? tenant.settings.port : argv[portArg + 1]);
const host = process.env.SETTINGS_HOST ?? "127.0.0.1";
if (!["127.0.0.1", "::1", "localhost"].includes(host) && process.env.SETTINGS_ALLOW_NON_LOOPBACK !== "1") {
  log({ level: "error", msg: `refusing to listen on ${host}: set SETTINGS_ALLOW_NON_LOOPBACK=1 if the head reaches this service over a private network` });
  process.exit(1);
}

ensureSettingsKey(tenant, clientsDir());
const keyFile = settingsKeyPath(tenant, clientsDir());
const stateRoot = process.env.VERA_STATE_DIR ?? defaultStateDir(id);

// The index of every secret the installation holds is made, and kept right, at each start. It writes the index and nothing else: no value, no envelope, no key
// is touched, so it is safe to run on every start and a start without it still works (a failure is a warning, not a stop).
try {
  log({ level: "info", msg: "secret index", ...reconcileIndex({ tenant, env: process.env, settingsDir: settingsDirOf(id) }) });
} catch (error) {
  log({ level: "warn", msg: "the secret index could not be written", error: error.message });
}

const { readIdentityKey, identityKeyFile } = await import("../../secrets/identity-key.mjs");
const identityFile = process.env.VERA_IDENTITY_KEY_FILE ?? identityKeyFile(id);
const access = await loadAccess({ tenantFile: join(tenantDir, "tenant.yaml"), identityKey: () => readIdentityKey(identityFile) });

const { settings, accounts, approvals, linkedAccounts, googleAccounts, backups, updates, health, where } = await wireSettings({ tenant, tenantDir, can: access.can });

const server = createServer({
  settings,
  accounts,
  approvals,
  linkedAccounts,
  googleAccounts,
  backups,
  updates,
  health,
  bearer: () => {
    try {
      return readFileSync(keyFile, "utf8").trim();
    } catch {
      return "";
    }
  },
  // The skills service's own bearer opens one route (`POST /v1/github/skills-token`); read at each call, since the service makes its file at its first start.
  skillsBearer: () => {
    try {
      const ref = tenant.credentials.SKILLS_API_KEY;
      return ref ? readFileSync(resolveCredentialPath(clientsDir(), tenant, ref), "utf8").trim() : "";
    } catch {
      return "";
    }
  },
  // The websearch service's own bearer opens one route (`GET /v1/accounts/route`) and only for an identity the head signed for the audience `websearch` and the service forwards unchanged.
  websearchBearer: () => {
    try {
      const ref = tenant.credentials.WEBSEARCH_API_KEY;
      return ref ? readFileSync(resolveCredentialPath(clientsDir(), tenant, ref), "utf8").trim() : "";
    } catch {
      return "";
    }
  },
  identifyWebsearch: (headers) => access.identify(headers, "websearch"),
  identify: access.identify,
  log,
});
server.listen(port, host, () => log({ level: "info", msg: "settings service listening", host, port, tenant: id, repository: where.root }));
// Every provider's model list is read at start (the ones not read within a day) and then hourly when one is due, so a model
// added upstream is in the catalog within a day; nothing in it is offered to anyone until an administrator enables it.
settings.scheduleModelRefresh();
// What each running browser profile is signed in to, read every minute (`SETTINGS_BROWSER_ACCOUNTS_SECONDS`).
settings.scheduleBrowserAccounts({ tickMs: Math.max(5, Number(process.env.SETTINGS_BROWSER_ACCOUNTS_SECONDS) || 60) * 1000 });
// The owner's scheduled backups, when the owner turned them on.
backups.start();
// The registry is looked at every few hours, so the Updates area already says a newer release exists when an administrator opens it.
updates.start();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    settings.stopModelRefresh();
    settings.stopBrowserAccounts();
    accounts.close();
    linkedAccounts.close();
    googleAccounts.close();
    backups.close();
    updates.close();
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
