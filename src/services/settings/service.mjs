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
import { adoptUnowned, browserProfilesUnowned } from "../../erasure/unowned.mjs";
import { profileRecordsFile } from "../browser-broker/profile-access.mjs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadInstallEnv, clientsDir } from "../../tenant/install.mjs";
import { LOOK_EVERY_MS } from "./outside-retry.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { credentialRootFor, ensureSettingsKey, resolveCredentialPath, settingsKeyPath } from "../../render/render-env.mjs";
import { readMemoryGateKey } from "../memory-gate/gate-key.mjs";
import { tenantDir as servedTenantDir, tenantId as servedTenantId } from "../../tenant/tenant-dir.mjs";
import { loadAccess } from "./access.mjs";
import { createServer } from "./http.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { wireSettings } from "./wire.mjs";
import { adoptHolderKeys, reconcileIndex, settingsDirOf } from "./secret-census.mjs";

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

// The index of every secret the installation holds is made, and kept right, at each start, and whatever is not sealed with its owner's key is moved to it
// (`adoptHolderKeys`). Both are safe to run at every start, and a start without them still works (a failure is a warning, not a stop).
try {
  log({ level: "info", msg: "secret index", ...reconcileIndex({ tenant, env: process.env, settingsDir: settingsDirOf(id) }) });
} catch (error) {
  log({ level: "warn", msg: "the secret index could not be written", error: error.message });
}
try {
  const { moved, failed } = adoptHolderKeys({ tenant, env: process.env, settingsDir: settingsDirOf(id) });
  if (moved || failed.length) log({ level: failed.length ? "warn" : "info", msg: "values sealed with their owners' keys", moved, failed });
} catch (error) {
  log({ level: "warn", msg: "the values could not be moved to their owners' keys", error: error.message });
}

const { readServiceIdentityKey } = await import("../../secrets/identity-service.mjs");
const access = await loadAccess({ tenantFile: join(tenantDir, "tenant.yaml"), identityKey: () => readServiceIdentityKey(tenant.id) });

const { settings, store, accounts, linkedAccounts, googleAccounts, backups, updates, health, github, repositories, githubTracker, where, eraser, exporters, teamExporters, outsideRetry } = await wireSettings({ tenant, tenantDir, can: access.can });
// The sign-ins kept in the database move to each person's key the same way, without holding up the service: a database that is not up yet leaves them for the next start.
github.reseal().then(
  ({ moved, failed }) => (moved || failed.length) && log({ level: failed.length ? "warn" : "info", msg: "sign-ins sealed with their owners' keys", moved, failed }),
  (error) => log({ level: "warn", msg: "the sign-ins could not be moved to their owners' keys", error: error.message }),
);
// With the database as the settings source the tenant folder follows it, a change made elsewhere included, within seconds.
if (store.pull) {
  await store.republish().catch((error) => log({ level: "warn", msg: "the settings' view for the head was not made again", error: error.message }));
  setInterval(() => store.pull(), 2000).unref();
}
const lookOutside = () =>
  outsideRetry().then(
    (names) => names.length && log({ level: "info", msg: "outside servers answer again: a sync is queued", servers: names }),
    (error) => log({ level: "warn", msg: "the outside servers that did not answer could not be asked again", error: error.message }),
  );
setTimeout(lookOutside, 60_000).unref();
setInterval(lookOutside, LOOK_EVERY_MS).unref();
const erase = createErasureRoute({
  tenant: () => {
    try {
      return loadTenant(tenantDir);
    } catch {
      return null;
    }
  },
  tenantId: tenant.id,
  erase: eraser.erase,
  remaining: eraser.remaining,
  cancel: eraser.release,
  done: eraser.done,
  exporters,
  teamExporters,
  log,
});

const server = createServer({
  settings,
  accounts,
  linkedAccounts,
  googleAccounts,
  backups,
  updates,
  health,
  erase,
  github,
  repositories,
  githubTracker,
  bearer: () => {
    try {
      return readFileSync(keyFile, "utf8").trim();
    } catch {
      return "";
    }
  },
  // The own bearer of a host service that does a job for one person (`SERVICE_CALLERS`, http.mjs) opens the model and the route of that job.
  serviceKey: (credential) => {
    try {
      // The gate's key is a file the render makes, not a declared credential.
      if (credential === "MEMORY_GATE_KEY") return readMemoryGateKey(credentialRootFor(tenant, clientsDir())) ?? "";
      const ref = tenant.credentials[credential];
      return ref ? readFileSync(resolveCredentialPath(clientsDir(), tenant, ref), "utf8").trim() : "";
    } catch {
      return "";
    }
  },
  identify: access.identify,
  log,
});
// Before the first request: a profile made here that names nobody is the owner's (`../../erasure/unowned.mjs`).
adoptUnowned({ tenant, log: (line) => log({ level: "info", msg: line }), as: (served) => normalizeEmail(served.access.owner), passes: [["browser profiles", (address) => browserProfilesUnowned(profileRecordsFile(id), address)]] });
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
