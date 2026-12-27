// What runs a step of an apply plan. The service never shells out itself: it hands a step to an executor, and an
// executor is a small object, `{ run(step) }`, returning `{ ok, code, output }`. A step is one of
//
//   { kind: "preflight", tenantsRoot, out }          render a copy of the changed tenant to see that it renders
//   { kind: "apply", class: "sync"|"pictures"|"render"|"access"|"doctor", roles, doctor } `veractl apply`: sync, the voices' pictures alone, or `veractl up`, and optionally the roles
//   { kind: "services", enable, disable }           start the compose services a feature switch added, stop and remove the ones it took away
//   { kind: "restartService", service }              restart one service named in the allowlist below
//   { kind: "rebuild" }                              build the head's image (`deploy/overlay/build.mjs`)
//
// `composeExecutor` (`src/install/settings-executor.mjs`) is the only executor.
// Nothing here is a shell: every command is a program and an argument list, and the only thing a request can choose is which of a fixed
// set of steps runs, never what it executes.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIELDS } from "../../tenant/tenant-fields.mjs";
import { SERVICE_FEATURE } from "../../tenant/service-values.mjs";
import { composeExecutor } from "../../install/settings-executor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = join(HERE, "..", "..", "..");

/**
 * The services a plan may restart or start: those the product runs, and those a field names as the one to restart, except
 * this service's own, which stopping would end the very job that asked for it (the operator restarts it).
 */
export function allowedServices() {
  const services = new Set(Object.keys(SERVICE_FEATURE));
  for (const field of Object.values(FIELDS)) for (const service of field.services ?? []) services.add(service);
  services.delete("settings");
  return services;
}

/** The executor a plan's steps run through, built with `options` (`composeExecutor`): the compose installation is the only deployment. */
export function executorFor(options) {
  return composeExecutor({ ...options, repoRoot: options.repoRoot ?? DEFAULT_REPO_ROOT, services: options.services ?? allowedServices() });
}
