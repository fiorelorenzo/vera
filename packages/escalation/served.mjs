// What the escalation service's own calls go through: the gate store, and the browser profiles a handoff, a full screen and a browser question ask about. The served tenant decides the
// profiles (LOR-764): with `features.browser` its browsers are containers the service reaches over the published loopback port with the tenant's own master secret, which only that
// tenant's file says how to do. A tenant with no browser (and a tenant that cannot be loaded: a test, CI) has none, and every profile call answers `NotEnabled`; the gate store is the
// same directory of files either way.
import { gateBroker } from "@assistant/harness-local/gate-broker.mjs";
import { browserProfilesFor, noBrowserProfiles } from "@assistant/harness-container/for-tenant.mjs";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { tenantDir } from "@assistant/core/tenant-dir.mjs";

let cached = null;

/** @returns {{ gateBroker: typeof gateBroker, browserProfiles: ReturnType<typeof browserProfilesFor> }} */
export function served() {
  if (cached) return cached;
  let browserProfiles = noBrowserProfiles;
  try {
    browserProfiles = browserProfilesFor(loadTenant(tenantDir()));
  } catch {
    // Not a served tenant: no browser, the gate store as always.
  }
  return (cached = { gateBroker, browserProfiles });
}
