// The browser profiles of one tenant: what the services that reach them (the browser broker, the dispatch server's handoff, the escalation service, Settings, the live reader, the operator's
// CLI) are handed. A tenant that turns `features.browser` off has no `containerBrowser` block and no browser: its profiles answer `NotEnabled` (`not-enabled.mjs`).
import { readFileSync } from "node:fs";
import { BROWSER_GATE_KEY_HEADER, browserGateKeyFile, defaultStateDir, readBrowserGateKey } from "../secrets/browser-gate-key.mjs";
import { clientsDir } from "../tenant/install.mjs";
import { notEnabled } from "../shared/not-enabled.mjs";
import { resolveCredentialPath } from "../render/render-env.mjs";
import { brokerMadeProfiles } from "./broker.mjs";
import { createBrowserProfiles } from "./index.mjs";
import { BROWSER_PROFILES_METHODS } from "./profiles.mjs";

const REASON = "this installation has no browser (features.browser is off): there is no browser profile to list, start, hand over or write to";

/** The profile methods of an installation with no browser: each answers the same `NotEnabled`, whatever its arguments. */
export const noBrowserProfiles = Object.fromEntries(BROWSER_PROFILES_METHODS.map((name) => [name, async () => notEnabled(REASON)]));

const containerBrowsers = new WeakMap();

/**
 * The whole surface of `tenant`'s browsers: the profile methods plus `stop`, `isPinned` (the broker's), `reset` and `token` (the CLI's). Built once per tenant object. The master secret is read from
 * the credential root by file name when an instance is started or a token is derived, never at load, so a tenant whose secret is not provisioned yet still loads, lists and renders.
 *
 * `viaBroker` is for a process that may have no Docker access of its own (the escalation service's screen handoff, the dispatch server): a profile made from
 * Settings is only labels on a Docker volume, so where the daemon cannot be asked it asks the browser broker, which reads them through its guard
 * (`broker.mjs`). The broker itself, Settings and the CLI reach Docker and never ask the broker.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ viaBroker?: boolean }} [options]
 */
export function containerBrowserFor(tenant, { viaBroker = false } = {}) {
  if (!tenant.containerBrowser) {
    throw new Error(`tenant "${tenant.id}" has no containerBrowser block, so no browser to start`);
  }
  const key = viaBroker ? "viaBroker" : "direct";
  const builtFor = containerBrowsers.get(tenant) ?? {};
  if (!builtFor[key]) {
    const config = tenant.containerBrowser;
    builtFor[key] = createBrowserProfiles({
      tenantId: tenant.id,
      config,
      masterSecret: () => {
        const path = resolveCredentialPath(clientsDir(), tenant, config.secretFile);
        try {
          return readFileSync(path, "utf8").trim();
        } catch (err) {
          throw new Error(`container browser: the master secret file for tenant ${tenant.id} is missing at ${path} (${err.code ?? err.message})`);
        }
      },
      ...(viaBroker ? { madeViaBroker: brokerMadeProfiles({ headers: () => { const gateKey = readBrowserGateKey(process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenant.id))); return gateKey ? { [BROWSER_GATE_KEY_HEADER]: gateKey } : {}; } }) } : {}),
    });
    containerBrowsers.set(tenant, builtFor);
  }
  return builtFor[key];
}

/** What a service that has no Docker access of its own asks for browser profiles: the containers through the broker, or `noBrowserProfiles` for a tenant with no browser. */
export function browserProfilesFor(tenant) {
  return tenant.containerBrowser ? containerBrowserFor(tenant, { viaBroker: true }) : noBrowserProfiles;
}

/**
 * What `src/services/browser-broker/profile-broker.mjs` needs beyond the profile methods: `list`/`up` plus the two broker-only helpers (`stop`, `isPinned`) its idle sweep calls.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 */
export function browserLifecycleFor(tenant) {
  const browsers = containerBrowserFor(tenant);
  return { browserProfiles: browsers, stop: browsers.stop, isPinned: browsers.isPinned };
}
