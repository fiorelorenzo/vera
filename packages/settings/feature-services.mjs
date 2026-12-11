// LOR-634: turning a feature on or off from the Settings area changes which compose services should run. A render puts the services the
// tenant's features call for in `COMPOSE_PROFILES`, so applying a feature switch also has to start the service it adds and take away the
// one it removes. This module decides which, from the features that changed; the executor does it (`executors.mjs`, step `services`).
//
// Only the services a changed flag gates are started or stopped here. A service that is already running and that a render changes (a new
// port, a new tenant directory) is recreated by the render's own `up`, and restarted by a step of its own when its field says so.
import { SERVICE_FEATURE } from "@assistant/core/service-values.mjs";

/** The compose services a tenant feature flag gates. */
export function servicesOfFeature(flag) {
  return Object.entries(SERVICE_FEATURE).filter(([, gate]) => gate === flag).map(([name]) => name);
}

/**
 * @param {object} before `features` of the configuration before the change
 * @param {object} after  `features` after it
 * @returns {{ enable: string[], disable: string[] }}
 */
export function serviceChanges(before = {}, after = {}) {
  const enable = [];
  const disable = [];
  for (const flag of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[flag] === true;
    const now = after[flag] === true;
    if (was === now) continue;
    (now ? enable : disable).push(...servicesOfFeature(flag));
  }
  return { enable: [...new Set(enable)], disable: [...new Set(disable)] };
}
