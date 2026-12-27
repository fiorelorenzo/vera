// The few calls of the Docker Engine API a sandbox run makes, over the socket of the sandbox guard (`DOCKER_HOST`, `unix:///run/docker-guard/docker.sock`): the guard forwards exactly these
// and refuses the rest (`src/install/docker-guard.mjs`, `decideSandbox`). No docker CLI is involved, so the body the guard judges is the one `sandbox-shape.mjs` builds, key for key.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { defineRuntime } from "../../../runner/runtime.mjs";
import { SANDBOX_EGRESS_DIR, SANDBOX_LABEL, SANDBOX_LEASE_TOKEN_ENV, SANDBOX_PREFIX, bindOf, sandboxCreateBody } from "./sandbox-shape.mjs";

/** The socket path of a `unix://` `DOCKER_HOST`. */
export function socketOf(host) {
  if (typeof host !== "string" || !host.startsWith("unix://")) throw new Error("DOCKER_HOST must be a unix:// socket: a sandbox run reaches Docker only through its guard");
  return host.slice("unix://".length);
}

/** A daemon's (or the guard's) refusal or failure, with the message it gave. */
export class DockerError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * The Docker adapter of the runtime interface (`runner/runtime.mjs`) for a program that runs to its end: one container each, created from the
 * body `sandbox-shape.mjs` builds, which also holds the fixed environment of a run, of an offline one and of a check.
 *
 * @param {ReturnType<typeof dockerClient>} client
 */
export function sandboxRuntime(client) {
  return defineRuntime(
    { job: true, sweep: true, outbound: ["proxy"], takes: ["image", "command", "mounts", "limits", "secrets", "offline"], limits: ["memory", "cpus", "pids", "output"], secrets: [SANDBOX_LEASE_TOKEN_ENV] },
    {
      create: ({ owner, image, command, mounts, limits, outbound, secrets, offline = false }) =>
        client.create(
          `${SANDBOX_PREFIX(owner.tenant)}${randomBytes(6).toString("hex")}`,
          sandboxCreateBody({
            image,
            command,
            offline,
            check: owner.use === "check",
            // The one way out of a container with no network: the directory of a proxy's socket.
            binds: [...mounts, ...(outbound ? [{ from: outbound.proxy, to: SANDBOX_EGRESS_DIR, readOnly: true }] : [])].map(bindOf),
            caps: { memory: limits.memory, nanoCpus: Math.round(limits.cpus * 1e9), pids: limits.pids, logBytes: limits.output },
            leaseToken: secrets?.[SANDBOX_LEASE_TOKEN_ENV],
          }),
        ),
      start: (id) => client.start(id),
      wait: (id) => client.wait(id),
      kill: (id) => client.kill(id),
      output: (id, options) => client.logs(id, options),
      destroy: (id) => client.remove(id),
      list: () => client.labelled(`${SANDBOX_LABEL}=true`),
    },
  );
}

/**
 * @param {{ socketPath: string }} options
 */
export function dockerClient({ socketPath }) {
  /** One call whose answer is small: JSON (or nothing). */
  function call(method, path, body) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request({ socketPath, method, path, headers: payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {} }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            // not JSON: a plain-text failure below
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(data);
          reject(new DockerError(res.statusCode, data?.message ?? (text.trim() || `the daemon answered ${res.statusCode}`)));
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(payload);
    });
  }

  /** The containers carrying every `key=value` of `labels`, running or not, as the daemon lists them. */
  const listed = (...labels) => call("GET", `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: labels }))}`);

  return {
    listed,
    /** The container as the daemon describes it, or null when there is none. */
    async inspect(id) {
      try {
        return await call("GET", `/containers/${id}/json`);
      } catch (error) {
        if (error.status !== 404) throw error;
        return null;
      }
    },
    /** Creates the container `name` from `body` and returns its id. */
    async create(name, body) {
      const out = await call("POST", `/containers/create?name=${encodeURIComponent(name)}`, body);
      return out.Id;
    },
    start: (id) => call("POST", `/containers/${id}/start`),
    kill: (id) => call("POST", `/containers/${id}/kill`),
    /** Waits until the container is no longer running and returns its exit code. */
    async wait(id) {
      const out = await call("POST", `/containers/${id}/wait?condition=not-running`);
      return out.StatusCode;
    },
    /** Removes the container with whatever runs in it, and its anonymous volumes. A container that is already gone is not an error. */
    async remove(id) {
      try {
        await call("DELETE", `/containers/${id}?force=1&v=1`);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    },
    /** The ids of the containers carrying `label=value`, running or not. */
    labelled: async (label) => (await listed(label)).map((c) => c.Id),
    /**
     * What the container printed, as the last `tailBytes` of each stream and how much there was in all. The log is read as it streams and never held whole.
     * @returns {Promise<{ stdout: Buffer, stderr: Buffer, stdoutBytes: number, stderrBytes: number }>}
     */
    logs(id, { tailBytes }) {
      return new Promise((resolve, reject) => {
        const req = request({ socketPath, method: "GET", path: `/containers/${id}/logs?stdout=1&stderr=1` }, (res) => {
          if (res.statusCode !== 200) {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => reject(new DockerError(res.statusCode, Buffer.concat(chunks).toString("utf8").trim() || `the daemon answered ${res.statusCode}`)));
            return;
          }
          const streams = { 1: { chunks: [], held: 0, total: 0 }, 2: { chunks: [], held: 0, total: 0 } };
          const keep = (stream, data) => {
            stream.total += data.length;
            stream.chunks.push(data);
            stream.held += data.length;
            while (stream.held - stream.chunks[0].length >= tailBytes) stream.held -= stream.chunks.shift().length;
          };
          // The log is frames of an 8-byte header (stream, three zeros, big-endian size) and the data; a frame may be split across chunks.
          let pending = Buffer.alloc(0);
          let frame = null;
          res.on("data", (chunk) => {
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            for (;;) {
              if (!frame) {
                if (pending.length < 8) return;
                frame = { stream: pending[0], size: pending.readUInt32BE(4) };
                pending = pending.subarray(8);
              }
              const take = Math.min(frame.size, pending.length);
              if (take > 0 && streams[frame.stream]) keep(streams[frame.stream], pending.subarray(0, take));
              pending = pending.subarray(take);
              frame.size -= take;
              if (frame.size > 0) return;
              frame = null;
            }
          });
          res.on("end", () => {
            const tail = (stream) => Buffer.concat(stream.chunks).subarray(-tailBytes);
            resolve({ stdout: tail(streams[1]), stderr: tail(streams[2]), stdoutBytes: streams[1].total, stderrBytes: streams[2].total });
          });
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end();
      });
    },
  };
}
