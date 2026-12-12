// What a tenant's `dispatch:` block and `containerHarness.workerEnv` turn into: its worker runner and the environment its coding agents are given. An agent is omp in a container of the worker
// image, started by a supervisor process in a plain git worktree; the gate store is `gate-broker.mjs`, a directory of files the escalation service owns.
import { credentialReader } from "../secrets/credential-reader.mjs";
import { cloneTokensFor } from "../tenant/github-settings.mjs";
import { agentContainerFromEnv } from "./agent-container.mjs";
import { createWorkerRunner } from "./worker-runner.mjs";

/** The names of the variables the coding agents are given (`containerWorkerEnv`'s keys), which a container run is told to pass through from the supervisor's environment. */
export function containerWorkerEnvNames(tenant) {
  return Object.keys(tenant.containerHarness?.workerEnv ?? {});
}

/** `containerHarness.workerEnv` resolved: each variable the coding agents get, with its value read from the credential file now. */
export function containerWorkerEnv(tenant, env = process.env) {
  const read = credentialReader(tenant, env);
  return Object.fromEntries(Object.entries(tenant.containerHarness?.workerEnv ?? {}).map(([name, ref]) => [name, read(ref)]));
}

/**
 * The same variables, for a question rather than a start: which agents have a key. A credential that cannot be read (not provisioned yet, or empty) is a key
 * the agent does not have, not an error: the start of a run is where an unreadable file is refused (`containerWorkerEnv`).
 */
export function containerKeyEnv(tenant, env = process.env) {
  const read = credentialReader(tenant, env);
  const out = {};
  for (const [name, ref] of Object.entries(tenant.containerHarness?.workerEnv ?? {})) {
    try {
      out[name] = read(ref);
    } catch {
      // not provisioned: no key
    }
  }
  return out;
}

/**
 * Where every assignment's agent runs: a container of the worker image on the agents' network, as the compose service says (`ASSISTANT_AGENT_IMAGE`, `ASSISTANT_AGENT_NETWORK`), with the names of the
 * credentials the agents are given (`containerHarness.workerEnv`: names only, the values are read at each start) as the only environment they see besides what the runner itself sets. `undefined`
 * when the service has no worker image: a run then refuses to start (`worker-runner.mjs`).
 */
function agentContainerOf(tenant) {
  const container = agentContainerFromEnv(process.env, tenant.id);
  return container ? { ...container, passEnv: containerWorkerEnvNames(tenant) } : undefined;
}

/**
 * The worker runner of one tenant, built from its `dispatch:` block.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 */
export function workerRunnerFor(tenant) {
  return createWorkerRunner(tenant.dispatch, {
    ...(tenant.skillTrees?.workers === false ? { workerSkills: false } : {}),
    workerEnv: () => containerWorkerEnv(tenant),
    githubClone: cloneTokensFor(tenant),
    // A run with no stamp is the owner's (scope.mjs): the login it is given is the owner's too (LOR-767).
    ownerUserId: tenant.access?.ownerUserId ?? null,
    agentContainer: agentContainerOf(tenant),
  });
}
