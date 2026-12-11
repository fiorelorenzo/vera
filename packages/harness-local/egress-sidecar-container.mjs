// LOR-1170: the egress sidecar of a run, as a container the run's supervisor makes through the agents guard (`docker-guard.mjs`, `checkEgressCreate`).
//
// One per run, of the worker image, named `<agent prefix><run slug>-<id>--egress`. It is created on the route-out network (`ASSISTANT_AGENT_EGRESS_NETWORK`, `assistant-agents`), joined to the internal
// network the agent's containers are on (`ASSISTANT_AGENT_NETWORK`, `assistant-agent-runs`) before it starts, and given the agents' socket directory read-only, which is how it reaches the run's
// channel. Its secrets are the token of the proxy address (the run's client holds the same) and the run's egress key, both by NAME in the docker CLI's environment: never an argument, never a file.
// The agent is handed the address `http://run:<token>@<sidecar name>:3128` and the proxy's certificate (`agent-entry.mjs`), and the internal network is its only way to anywhere.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { AGENT_PREFIX, AGENT_ENTRY, runSlug } from "./agent-container.mjs";
import { AGENT_SOCKETS_TARGET } from "../core/agent-sockets.mjs";

/** The port the proxy listens on in the sidecar. */
export const EGRESS_PORT = 3128;
export const EGRESS_LABEL = "com.assistant.agent-egress";
export const EGRESS_SUFFIX = "--egress";
/** The program the sidecar runs, in the worker image. */
export const EGRESS_SIDECAR_FILE = "/opt/assistant/packages/harness-local/egress-sidecar.mjs";
/** What the sidecar is limited to. */
export const EGRESS_LIMITS = Object.freeze({ memory: 512 * 1024 ** 2, pids: 256, tmpfs: "rw,noexec,nosuid,nodev,size=64m" });
const READY = /egress proxy listening/;

/** The environment names a sidecar is given, and what each is. */
export const EGRESS_ENV = Object.freeze({ token: "ASSISTANT_EGRESS_PROXY_TOKEN", run: "ASSISTANT_EGRESS_RUN", key: "ASSISTANT_EGRESS_KEY" });

const run = promisify(execFile);

/** The `docker create` arguments of a run's sidecar. */
export function egressCreateArgs({ container, identifier, name, withKey }) {
  return [
    "create", "--rm", "--init",
    "--name", name,
    "--label", `${EGRESS_LABEL}=true`,
    "--user", "1000:1000",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges:true",
    "--read-only",
    "--tmpfs", `/tmp:${EGRESS_LIMITS.tmpfs}`,
    "--pids-limit", String(EGRESS_LIMITS.pids),
    "--memory", String(EGRESS_LIMITS.memory), "--memory-swap", String(EGRESS_LIMITS.memory),
    "--network", container.egress.network,
    "-v", `${container.sockets}:${AGENT_SOCKETS_TARGET}:ro`,
    "-e", "HOME=/tmp",
    "-e", EGRESS_ENV.token,
    "-e", `${EGRESS_ENV.run}=${identifier}`,
    ...(withKey ? ["-e", EGRESS_ENV.key] : []),
    "--",
    container.image,
    "node", AGENT_ENTRY, "node", EGRESS_SIDECAR_FILE,
  ];
}

/**
 * Makes the run's sidecar and waits until its proxy listens. Resolves `{ name, proxy, stop }`: `proxy` is the address the agent's container is given (the token is in it: by name only, in the agent's
 * environment), `stop` ends the sidecar. Rejects, with the sidecar's own last lines, when it did not come up: the run does not start without its way out.
 *
 * @param {{ container: { image: string, network: string, tenantId: string, sockets: string, egress: { network: string } }, identifier: string, env?: NodeJS.ProcessEnv, docker?: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string }>, rand?: () => string, token?: string, waitMs?: number, pollMs?: number }} options
 */
export async function startEgress({ container, identifier, env = process.env, docker = (args, e) => run("docker", args, { env: e, timeout: 60_000 }), rand = () => randomBytes(3).toString("hex"), token = randomBytes(24).toString("hex"), waitMs = 40_000, pollMs = 400 }) {
  if (!container.egress?.network || !container.sockets) throw new Error("the run's egress proxy needs ASSISTANT_AGENT_EGRESS_NETWORK and the agents' socket directory");
  const name = `${AGENT_PREFIX(container.tenantId)}${runSlug(identifier)}-${rand()}${EGRESS_SUFFIX}`;
  const withKey = typeof env[EGRESS_ENV.key] === "string" && env[EGRESS_ENV.key] !== "";
  // The docker CLI's own environment: where the daemon is and what the two secrets are, by the names the arguments carry.
  const cliEnv = { ...(env.PATH ? { PATH: env.PATH } : {}), ...(env.DOCKER_HOST ? { DOCKER_HOST: env.DOCKER_HOST } : {}), ...(env.HOME ? { HOME: env.HOME } : {}), [EGRESS_ENV.token]: token, ...(withKey ? { [EGRESS_ENV.key]: env[EGRESS_ENV.key] } : {}) };
  // `rm -f` and not `stop`: a sidecar that was made and never started (the join to the internal network failed) is not removed by its own `--rm`, and one that runs is ended at once.
  const stop = async () => {
    await docker(["rm", "-f", name], cliEnv).catch(() => {});
  };
  try {
    await docker(egressCreateArgs({ container, identifier, name, withKey }), cliEnv);
    await docker(["network", "connect", container.network, name], cliEnv);
    await docker(["start", name], cliEnv);
    const until = Date.now() + waitMs;
    for (;;) {
      const logs = await docker(["logs", name], cliEnv).then((out) => `${out.stdout ?? ""}${out.stderr ?? ""}`, () => "");
      if (READY.test(logs)) break;
      const running = await docker(["inspect", "-f", "{{.State.Running}}", name], cliEnv).then((out) => String(out.stdout).trim() === "true", () => false);
      if (!running) throw new Error(`the sidecar ended before it listened: ${logs.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
      if (Date.now() > until) throw new Error("the sidecar did not listen in time");
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } catch (err) {
    await stop();
    throw new Error(`the run's egress proxy could not be started: ${String(err.message ?? err).slice(0, 400)}`);
  }
  return { name, proxy: `http://run:${token}@${name}:${EGRESS_PORT}`, stop };
}
