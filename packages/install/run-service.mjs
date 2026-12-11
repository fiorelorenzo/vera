#!/usr/bin/env node
// `run-service.mjs <name>`: the command of every compose service of the product (LOR-641). It
// loads the tenant the container was given (`ASSISTANT_TENANT_DIR`, and the box's `install.env`
// like every entry point does), asks `service-spec.mjs` what service `<name>` is for that tenant,
// and runs it: a long-running service as one child process whose exit ends the container (compose's
// restart policy decides what happens next), a timer-driven job as a loop that runs the command at
// each tick of its schedule and survives a failed run, the way a systemd timer does.
//
// It adds nothing to the service's environment beyond what its unit would have, except (for the
// services that run omp themselves) the agent environment the tenant's `containerHarness.workerEnv`
// names, read from the credential files at start.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { clientsDir, installEnvFile, loadInstallEnv } from "@assistant/core/install.mjs";
import { containerWorkerEnv } from "@assistant/harness-local/tenant-runner.mjs";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { delayUntilNext } from "./schedule.mjs";
import { serviceSpec, serviceValues } from "./service-spec.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The code this container runs, read-only, never `ASSISTANT_REPO_ROOT`: that names the product tree the head's mounts come from
// (the host's copy), which the settings service renders with and which holds no service code.
const REPO = join(HERE, "..", "..");

/**
 * Resolves the child's command and environment for service `name`. Exported for the test.
 *
 * @param {string} name
 * @param {NodeJS.ProcessEnv} env - the container's environment.
 */
export function resolveRun(name, env = process.env) {
  const tenantDir = env.ASSISTANT_TENANT_DIR;
  if (!tenantDir) throw new Error("run-service: ASSISTANT_TENANT_DIR is not set: the container was not given a tenant");
  const home = env.HOME ?? homedir();
  const tenant = loadTenant(tenantDir);
  const values = serviceValues(tenant, { repo: REPO, home, tenantDir, clientsDir: clientsDir(env, home), installEnv: installEnvFile(env, home) });
  const spec = serviceSpec(name, values, { repo: REPO, home, node: process.execPath });
  return { spec, tenant, env: { ...env, ...(spec.agentEnv ? containerWorkerEnv(tenant, env) : {}), ...spec.env } };
}

function runOnce(command, env, signalState) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
    signalState.child = child;
    child.on("error", (err) => { console.error(`[run-service] could not start ${command[1]}: ${err.message}`); resolve(127); });
    child.on("exit", (code, signal) => { signalState.child = null; resolve(code ?? (signal ? 128 : 1)); });
  });
}

async function main() {
  const name = process.argv[2];
  if (!name) {
    console.error("usage: run-service.mjs <service>");
    process.exit(2);
  }
  loadInstallEnv();
  const { spec, env } = resolveRun(name);
  const state = { child: null, stopping: false };
  const stop = (signal) => { state.stopping = true; state.child?.kill(signal); state.wake?.(); };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  if (!spec.schedule) {
    process.exitCode = await runOnce(spec.command, env, state);
    return;
  }
  // A timer-driven job: wait for the tick, run, wait for the next. A failing run is logged and the
  // loop goes on (a timer unit whose run failed is run again at its next tick, not retired).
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
