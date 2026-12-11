// LOR-634: turning a feature on or off from the Settings area changes which host units should run. `assistant render` writes the
// units a tenant's features call for into `<state>/systemd/` and stops there (installing them is a copy and a `daemon-reload`
// on the box), so applying a feature switch also has to install the unit it adds and take away the one it removes. This
// module decides which, from the features that changed; the executor does it (`executors.mjs`, step `units`).
//
// Only the units a changed flag gates are enabled or disabled here. Units already installed that a render changes (a new
// port, a new tenant directory) are updated in place by the same step, and restarted if they were running.
import { UNITS, UNIT_TENANT_FEATURE } from "@assistant/core/service-values.mjs";

/** The unit files a tenant feature flag gates, timers only where a timer drives a oneshot service. */
export function unitsOfFeature(flag) {
  const own = UNITS.filter((u) => UNIT_TENANT_FEATURE[u.feature] === flag);
  const timers = own.filter((u) => u.output.endsWith(".timer"));
  // A oneshot service a timer runs has no [Install] section: enabling the timer is what makes it run.
  return (timers.length > 0 ? timers : own).map((u) => u.output);
}

/**
 * @param {object} before `features` of the configuration before the change
 * @param {object} after  `features` after it
 * @returns {{ enable: string[], disable: string[] }}
 */
export function unitChanges(before = {}, after = {}) {
  const enable = [];
  const disable = [];
  for (const flag of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[flag] === true;
    const now = after[flag] === true;
    if (was === now) continue;
    (now ? enable : disable).push(...unitsOfFeature(flag));
  }
  return { enable: [...new Set(enable)], disable: [...new Set(disable)] };
}
