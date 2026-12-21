// The only Docker this package knows how to do, and the confinement it applies.
//
// Shelled out to the `docker` CLI rather than a client library: the repo already reaches every
// other substrate this way, and the verbs needed are a handful. There is no passthrough here
// either: a caller of this module asks for an instance of a profile and never names a
// container, a volume or an argument.
//
// Every container and volume this creates carries `OWNER_LABEL`. Stop, remove and reset refuse
// anything without it, so a container that happens to have the right name but was not made
// here is treated as absent by every verb except `up`, which fails loudly instead of adopting
// it (OpenBot's supervisor draws the same line, `supervisor/src/docker.ts`).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { PUBLIC_EGRESS } from "./config.mjs";

const execFileAsync = promisify(execFile);

export const OWNER_LABEL = "com.vera.browser";
export const TENANT_LABEL = "com.vera.browser.tenant";
export const PROFILE_LABEL = "com.vera.browser.profile";
// A hash of everything about the instance that, if it changed, means the running container is
// not what this configuration asks for: the image id, the credential digest and every flag.
export const SPEC_LABEL = "com.vera.browser.spec";
// A profile made from Settings is its profile volume and nothing else on disk: these three labels on that volume are the whole record of
// it (that it was made, the loopback port it answers on, and the one line its maker gave for it), so every process that reaches the daemon sees
// the same profiles and there is no second place that can disagree.
export const CREATED_LABEL = "com.vera.browser.created";
export const PORT_LABEL = "com.vera.browser.port";
export const PURPOSE_LABEL = "com.vera.browser.purpose";

/** The port the front listens on inside the container (deploy/browser-container/entrypoint.mjs). */
export const FRONT_PORT = 8931;

/** Thrown for a docker CLI failure, carrying what the CLI said and never anything it was given as a secret. */
export class DockerError extends Error {
  constructor(message, { stderr = "", code } = {}) {
    super(message);
    this.name = "DockerError";
    this.stderr = stderr;
    this.code = code;
  }
}

async function defaultExec(args, { env } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, { env: env ? { ...process.env, ...env } : process.env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    return { stdout, stderr };
  } catch (err) {
    throw new DockerError(`docker ${args[0]} failed: ${(err.stderr || err.message).trim().split("\n").slice(-3).join(" ")}`, { stderr: err.stderr ?? "", code: err.code });
  }
}

// Docker words a missing object two ways: "No such container" and, for networks, "network x not found".
const isMissing = (err) => err instanceof DockerError && /No such (object|container|volume|image|network)|network .* not found/i.test(err.stderr);

export const labelsFor = ({ tenantId, profile }) => ({ [OWNER_LABEL]: "true", [TENANT_LABEL]: tenantId, [PROFILE_LABEL]: profile });

/** The port the egress sidecar's HTTP proxy listens on, on the internal network. */
export const PROXY_PORT = 3128;

/** The docker run flags every container this package makes shares: the confinement. */
function confinement({ pids, memory }) {
  return [
    "--init",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges:true",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
    "--pids-limit", String(pids),
    "--memory", memory,
    "--memory-swap", memory,
    "--restart", "no",
  ];
}

const labelFlags = (labels) => Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);

/**
 * The `docker run` argv for one browser container. Pure: the same inputs give the same argv,
 * which is what lets `specOf` detect a container that no longer matches its configuration.
 *
 * What each flag closes, and what it costs a browser that only browses and writes files under
 * /data/workspace (none of it costs anything):
 *   --cap-drop ALL            no Linux capability, so none of the documented container-escape
 *                             routes that need one; Chrome's own sandbox is off for the same
 *                             reason it cannot start (entrypoint.mjs)
 *   no-new-privileges         nothing the container runs can gain more than it started with
 *   --read-only + tmpfs /tmp  the image cannot be modified at runtime; the two named volumes
 *                             and /tmp are the only writable paths
 *   --pids-limit / --memory   a runaway page is that instance's problem, not the box's;
 *                             --memory-swap equal to --memory means no swap either
 *   --shm-size                Chrome crashes on Docker's 64 MB default /dev/shm
 *   --network <internal>      the container's ONLY network is an `--internal` one: no
 *                             route out, so a raw socket fails at the kernel. It publishes no
 *                             port itself; the egress sidecar pipes the loopback port to it
 *   --dns 192.0.2.1           an unroutable resolver (RFC 5737), so a daemon that forwards an
 *                             internal network's external lookups cannot become a DNS tunnel;
 *                             container names still resolve through docker's embedded resolver
 *   --runtime runsc           optional gVisor, when the tenant names it
 *
 * `headed` keeps the profile's Chrome headed (`BROWSER_HEADED=1`, deploy/browser-container/entrypoint.mjs); it is part of the argv, so a profile whose setting changed is recreated on its next `up`
 * (the volumes stay).
 *
 * @param {{ names: ReturnType<import("./config.mjs").namesFor>, labels: Record<string,string>, config: any, network: string, proxyServer: string, headed?: boolean }} a
 */
export function buildRunArgs({ names, labels, config, network, proxyServer, headed = false }) {
  return [
    "run", "-d",
    "--name", names.container,
    ...labelFlags(labels),
    ...confinement({ pids: config.pidsLimit, memory: config.memory }),
    ...(config.cpus ? ["--cpus", String(config.cpus)] : []),
    "--shm-size", "1g",
    ...(config.runtime ? ["--runtime", config.runtime] : []),
    "--network", network,
    "--dns", "192.0.2.1",
    "-v", `${names.profileVolume}:/data/profile`,
    "-v", `${names.workspaceVolume}:/data/workspace`,
    // The bearer is passed by NAME so its value is in docker's environment for this one
    // process, never in an argv another user could read with `ps`.
    "-e", "BROWSER_TOKEN",
    "-e", `BROWSER_PROXY_SERVER=${proxyServer}`,
    ...(headed ? ["-e", "BROWSER_HEADED=1"] : []),
    "--",
    config.image,
  ];
}

/**
 * The egress sidecar (deploy/browser-container/egress-proxy.mjs, run from the same image). It
 * starts on the default bridge, the one network with a route out, and is connected to the
 * browser's internal network afterwards (`docker run` takes one network). The only port it
 * publishes is the front's, on loopback.
 *
 * @param {{ names: ReturnType<import("./config.mjs").namesFor> & { proxy: string }, labels: Record<string,string>, config: any, port: number, allow: string[] | "public" }} a - `allow` is the hosts the browser may reach, or `"public"`: any host whose address is public (`EGRESS_MODE=public`, no list).
 */
export function buildProxyRunArgs({ names, labels, config, port, allow }) {
  return [
    "run", "-d",
    "--name", names.proxy,
    ...labelFlags(labels),
    ...confinement({ pids: 128, memory: "256m" }),
    ...(config.runtime ? ["--runtime", config.runtime] : []),
    "--network", "bridge",
    "-p", `127.0.0.1:${port}:${FRONT_PORT}`,
    "-e", allow === PUBLIC_EGRESS ? `EGRESS_MODE=${PUBLIC_EGRESS}` : `EGRESS_ALLOW=${allow.join(",")}`,
    "-e", `FRONT_UPSTREAM=${names.container}:${FRONT_PORT}`,
    "--entrypoint", "node",
    "--",
    config.image,
    "/opt/browser/egress-proxy.mjs",
  ];
}

/** Digest over the argv, the resolved image id and the credential digest. */
export function specOf({ args, imageId, credentialDigest }) {
  return createHash("sha256").update(JSON.stringify({ args, imageId, credentialDigest })).digest("hex").slice(0, 32);
}

export function createDocker({ exec = defaultExec } = {}) {
  return {
    /** Resolved image id (not the tag: a tag moves when the image is rebuilt). */
    async imageId(image) {
      try {
        return (await exec(["image", "inspect", "--format", "{{.Id}}", "--", image])).stdout.trim();
      } catch (err) {
        if (isMissing(err)) throw new DockerError(`image "${image}" does not exist on this box: build it with the command in deploy/browser-container/Dockerfile`);
        throw err;
      }
    },

    /** @returns {Promise<null | { running: boolean, status: string, labels: Record<string,string> }>} */
    async inspectContainer(name) {
      try {
        const out = (await exec(["container", "inspect", "--format", "{{json .}}", "--", name])).stdout;
        const info = JSON.parse(out);
        return { running: info.State?.Running === true, status: info.State?.Status ?? "unknown", labels: info.Config?.Labels ?? {} };
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    async volumeLabels(name) {
      try {
        const out = (await exec(["volume", "inspect", "--format", "{{json .Labels}}", "--", name])).stdout;
        return JSON.parse(out) ?? {};
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    /** The names of the volumes that carry every one of `labels` (`{ key: value }`). */
    async listVolumes(labels) {
      const out = (await exec(["volume", "ls", "--quiet", ...Object.entries(labels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`])])).stdout;
      return out.split("\n").map((l) => l.trim()).filter(Boolean);
    },

    async createVolume(name, labels) {
      await exec(["volume", "create", ...labelFlags(labels), "--", name]);
    },

    async removeVolume(name) {
      await exec(["volume", "rm", "--", name]);
    },

    /** @returns {Promise<null | Record<string,string>>} the network's labels, or null when it does not exist */
    async networkLabels(name) {
      try {
        const out = (await exec(["network", "inspect", "--format", "{{json .Labels}}", "--", name])).stdout;
        return JSON.parse(out) ?? {};
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    /** An `--internal` network: containers on it have no route to anything outside it. */
    async createInternalNetwork(name, labels) {
      await exec(["network", "create", "--internal", ...labelFlags(labels), "--", name]);
    },

    async connectNetwork(network, container) {
      await exec(["network", "connect", "--", network, container]);
    },

    async removeNetwork(name) {
      try {
        await exec(["network", "rm", "--", name]);
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },

    async run(args, { token } = {}) {
      return (await exec(args, token ? { env: { BROWSER_TOKEN: token } } : {})).stdout.trim();
    },

    async start(name) {
      await exec(["start", "--", name]);
    },

    async stop(name) {
      await exec(["stop", "--time", "10", "--", name]);
    },

    async remove(name) {
      try {
        await exec(["rm", "--force", "--", name]);
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },

    async logsTail(name, lines = 20) {
      try {
        const out = await exec(["logs", "--tail", String(lines), "--", name]);
        return `${out.stdout}${out.stderr ?? ""}`;
      } catch {
        return "";
      }
    },

    exec,
  };
}
