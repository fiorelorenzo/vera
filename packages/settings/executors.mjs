// LOR-634: what runs a step of an apply plan. The service never shells out itself: it hands a step to an executor, and an
// executor is a small object, `{ run(step) }`, returning `{ ok, code, output }`. A step is one of
//
//   { kind: "preflight", tenantsRoot, out }          render a copy of the changed tenant to see that it renders
//   { kind: "apply", class: "sync"|"render"|"doctor", roles, doctor } `assistant apply`: sync or `assistant up`, and optionally the roles
//   { kind: "units", enable, disable }               start the compose services a feature switch added, stop and remove the ones it took away
//   { kind: "restartUnit", unit }                    restart one service named in the allowlist below
//   { kind: "rebuild" }                              build the head's image (`deploy/overlay/build.mjs`)
//
// The compose installation is the only deployment (LOR-1126), so `composeExecutor` (`packages/install/settings-executor.mjs`) is the only executor.
// Nothing here is a shell: every command is a program and an argument list, and the only thing a request can choose is which of a fixed
// set of steps runs, never what it executes.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIELDS } from "@assistant/core/tenant-fields.mjs";
import { UNITS } from "@assistant/core/service-values.mjs";
import { composeExecutor } from "@assistant/install/settings-executor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = join(HERE, "..", "..");

/**
 * The units a plan may restart or install: those the product renders, and those a field names as the one to restart, except
 * this service's own, which stopping would end the very job that asked for it (the operator restarts it).
 */
export function allowedUnits() {
  const units = new Set(UNITS.map((u) => u.output));
  for (const field of Object.values(FIELDS)) for (const unit of field.services ?? []) units.add(unit);
  units.delete("assistant-settings.service");
  return units;
}

/**
 * Executors by deploy profile. A profile that is not here has no way to apply a change and the service refuses to start
 * with `features.settings` on (a Settings area that saves and never applies would be a trap).
 */
export const EXECUTORS = {
  compose: (options) => composeExecutor({ ...options, repoRoot: options.repoRoot ?? DEFAULT_REPO_ROOT, units: options.units ?? allowedUnits() }),
};

/** The executor for `profile`, built with `options`. Throws when the profile has none. */
export function executorFor(profile, options) {
  const make = EXECUTORS[profile];
  if (!make) throw new Error(`the Settings service has no way to apply a change on the "${profile}" deployment profile`);
  return make(options);
}
