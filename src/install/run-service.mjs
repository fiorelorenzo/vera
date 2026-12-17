#!/usr/bin/env node
// `run-service.mjs <name>`: the command of every compose service of the product. It
// loads the tenant the container was given (`VERA_TENANT_DIR`, and the box's `install.env`
// like every entry point does), asks `service-spec.mjs` what service `<name>` is for that tenant,
// and runs it: a long-running service by replacing this process with it (`process.execve`, so the
// container holds one Node process, SIGTERM from `--init` reaches the service itself and its exit ends
// the container: compose's restart policy decides what happens next), a scheduled job as a loop that
// runs the command at each tick of its schedule and survives a failed run.
//
// It adds nothing to the service's environment beyond what `service-spec.mjs` names.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { clientsDir, installEnvFile, loadInstallEnv } from "../tenant/install.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { delayUntilNext } from "./schedule.mjs";
import { serviceSpec, serviceValues } from "./service-spec.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The code this container runs, read-only, never `VERA_REPO_ROOT`: that names the product tree the head's mounts come from
// (the host's copy), which the settings service renders with and which holds no service code.
const REPO = join(HERE, "..", "..");

/**
 * Resolves the child's command and environment for service `name`. Exported for the test.
 *
 * @param {string} name
 * @param {NodeJS.ProcessEnv} env - the container's environment.
 */
export function resolveRun(name, env = process.env) {
  const tenantDir = env.VERA_TENANT_DIR;
  if (!tenantDir) throw new Error("run-service: VERA_TENANT_DIR is not set: the container was not given a tenant");
  const home = env.HOME ?? homedir();
  const tenant = loadTenant(tenantDir);
  const values = serviceValues(tenant, { clientsDir: clientsDir(env, home) });
  const spec = serviceSpec(name, values, { repo: REPO, home, node: process.execPath });
  return { spec, tenant, env: { ...env, ...spec.env } };
}

function runOnce(command, env, signalState) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
    signalState.child = child;
    child.on("error", (err) => { console.error(`[run-service] could not start ${command[1]}: ${err.message}`); resolve(127); });
    child.on("exit", (code, signal) => { signalState.child = null; resolve(code ?? (signal ? 128 : 1)); });
  });
}

/**
 * Starts the service of a resolved run. A service with no schedule replaces this process (`execve`
 * keeps the pid, the stdio and the container's PID 1 child relation, and does not return on success);
 * `execve` is injectable for the test. Returns true when the process was replaced (only a fake returns).
 *
 * @param {{ command: string[], schedule?: unknown }} spec
 * @param {NodeJS.ProcessEnv} env
 * @param {(file: string, args: string[], env: NodeJS.ProcessEnv) => void} [execve]
 */
export function execIfNotScheduled(spec, env, execve = process.execve?.bind(process)) {
  if (spec.schedule || typeof execve !== "function") return false;
  execve(spec.command[0], spec.command, env);
  return true;
}

async function main() {
  const name = process.argv[2];
  if (!name) {
    console.error("usage: run-service.mjs <service>");
    process.exit(2);
  }
  loadInstallEnv();
  const { spec, env } = resolveRun(name);
  if (execIfNotScheduled(spec, env)) return;
  const state = { child: null, stopping: false };
  const stop = (signal) => { state.stopping = true; state.child?.kill(signal); state.wake?.(); };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  if (!spec.schedule) {
    // Only reached where `process.execve` does not exist (not Linux/POSIX Node 23.11+): one child, as before.
    process.exitCode = await runOnce(spec.command, env, state);
    return;
  }
  // A scheduled job: wait for the tick, run, wait for the next. A failing run is logged and the
  // loop goes on (a scheduled job whose run failed is run again at its next tick, not retired).
  let firstRun = true;
  while (!state.stopping) {
    const wait = delayUntilNext(spec.schedule, { now: new Date(), firstRun });
    firstRun = false;
    console.log(`[run-service] ${name}: next run in ${Math.round(wait / 1000)}s`);
    const woken = new AbortController();
    state.wake = () => woken.abort();
    await sleep(wait, undefined, { signal: woken.signal }).catch(() => {});
    if (state.stopping) break;
    const code = await runOnce(spec.command, env, state);
    console.log(`[run-service] ${name}: run ended with exit ${code}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`[run-service] ${err.message}`);
    process.exit(1);
  });
}
