// What the activator asks the Docker daemon, over the lazy guard's socket (`src/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=lazy`): the state of one container, and to start or stop it.
// Nothing else is in this file, because nothing else is allowed by the guard: a call here that the guard does not list is a refusal, not a feature.
import { request } from "node:http";

const TIMEOUT_MS = 30_000;
/** Seconds a container is given to stop before the daemon kills it. */
export const STOP_GRACE_SECONDS = 10;

function call(socketPath, method, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("the daemon did not answer in time")));
    req.on("error", reject);
    req.end();
  });
}

const messageOf = (reply) => {
  try {
    return JSON.parse(reply.body).message ?? reply.body;
  } catch {
    return reply.body;
  }
};

/**
 * @typedef {{ running: boolean, restarting: boolean, health: "starting" | "healthy" | "unhealthy" | null, exitCode: number, error: string }} ContainerState
 * @param {{ socketPath: string, timeoutMs?: number }} options
 */
export function createDockerClient({ socketPath, timeoutMs = TIMEOUT_MS }) {
  const failed = (verb, name, reply) => new Error(`docker ${verb} ${name}: ${reply.status} ${messageOf(reply)}`.trim());
  return {
    /** @returns {Promise<ContainerState | null>} `null` when there is no such container. */
    async inspect(name) {
      const reply = await call(socketPath, "GET", `/containers/${encodeURIComponent(name)}/json`, timeoutMs);
      if (reply.status === 404) return null;
      if (reply.status !== 200) throw failed("inspect", name, reply);
      const state = JSON.parse(reply.body).State ?? {};
      return { running: state.Running === true, restarting: state.Restarting === true, health: state.Health?.Status ?? null, exitCode: Number(state.ExitCode ?? 0), error: String(state.Error ?? "") };
    },
    /** Starts it; a container that is already running is not an error. */
    async start(name) {
      const reply = await call(socketPath, "POST", `/containers/${encodeURIComponent(name)}/start`, timeoutMs);
      if (reply.status !== 204 && reply.status !== 304) throw failed("start", name, reply);
    },
    /** Stops it, giving it `STOP_GRACE_SECONDS`; a container that is already stopped is not an error. */
    async stop(name) {
      const reply = await call(socketPath, "POST", `/containers/${encodeURIComponent(name)}/stop?t=${STOP_GRACE_SECONDS}`, timeoutMs + STOP_GRACE_SECONDS * 1000);
      if (reply.status !== 204 && reply.status !== 304) throw failed("stop", name, reply);
    },
  };
}
