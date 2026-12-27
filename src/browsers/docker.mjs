// The only Docker this package knows how to do, and the confinement it applies.
//
// Shelled out to the `docker` CLI rather than a client library: the repo already reaches every
// other substrate this way, and the verbs needed are a handful. There is no passthrough here
// either: a caller of this module holds the Docker adapter of the runtime interface
// (`browserRuntime`, `runner/runtime.mjs`), asks for an instance of a profile and never names a
// container, a volume or an argument.
//
// Every container and volume this creates carries `OWNER_LABEL`. Stop, remove and reset refuse
// anything without it, so a container that happens to have the right name but was not made
// here is treated as absent by every verb except `up`, which fails loudly instead of adopting
// it (OpenBot's supervisor draws the same line, `supervisor/src/docker.ts`).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { defineRuntime } from "../../runner/runtime.mjs";
import { isIdent, MAX_DNS_LABEL, namesFor, PUBLIC_EGRESS } from "./config.mjs";
import { tokenDigest } from "./token.mjs";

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

/** Whether an engine of this version can keep the host off an internal network, where it otherwise holds the first address. */
export const canKeepHostOff = (version) => Number.parseInt(version, 10) >= 28;

/** The options of a network the host has no address on: the guard in front of the daemon lets these through and no other. */
const ISOLATED = ["ipv4", "ipv6"].map((ip) => `com.docker.network.bridge.gateway_mode_${ip}=isolated`);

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
 *                             route out, so a raw socket fails at the kernel, and no address of
 *                             the host on it from Docker 28 on. It publishes no
 *                             port itself; the egress sidecar pipes the loopback port to it
 *   --dns 192.0.2.1           an unroutable resolver (RFC 5737), so a daemon that forwards an
 *                             internal network's external lookups cannot become a DNS tunnel;
 *                             container names still resolve through docker's embedded resolver
 *   --runtime runsc           optional gVisor, when the tenant names it
 *
 * The spec's variables are part of the argv, so a profile whose setting changed (`BROWSER_HEADED`, deploy/browser-container/entrypoint.mjs) is recreated on its next `up`
 * (the volumes stay).
 *
 * @param {{ names: ReturnType<import("./config.mjs").namesFor>, labels: Record<string,string>, spec: any, ociRuntime?: string, proxyServer: string }} a
 */
function buildRunArgs({ names, labels, spec, ociRuntime, proxyServer }) {
  const { image, limits, disks, secrets, env } = spec;
  return [
    "run", "-d",
    "--name", names.container,
    ...labelFlags(labels),
    ...confinement({ pids: limits.pids, memory: limits.memory }),
    ...(limits.cpus ? ["--cpus", String(limits.cpus)] : []),
    "--shm-size", "1g",
    ...(ociRuntime ? ["--runtime", ociRuntime] : []),
    "--network", names.network,
    "--dns", "192.0.2.1",
    ...disks.flatMap(({ disk, to }) => ["-v", `${names[`${disk}Volume`]}:${to}`]),
    // The bearer is passed by NAME so its value is in docker's environment for this one
    // process, never in an argv another user could read with `ps`.
    ...Object.keys(secrets).flatMap((name) => ["-e", name]),
    "-e", `BROWSER_PROXY_SERVER=${proxyServer}`,
    ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    "--",
    image,
  ];
}

/**
 * The egress sidecar (deploy/browser-container/egress-proxy.mjs, run from the same image). It
 * starts on the default bridge, the one network with a route out, and is connected to the
 * browser's internal network afterwards (`docker run` takes one network). The only port it
 * publishes is the front's, on loopback.
 *
 * @param {{ names: ReturnType<import("./config.mjs").namesFor> & { proxy: string }, labels: Record<string,string>, spec: any, ociRuntime?: string }} a - the spec's `outbound.allow` is the hosts the browser may reach, or `"public"`: any host whose address is public
 *   (`EGRESS_MODE=public`, no list). With no way out asked, none.
 */
function buildProxyRunArgs({ names, labels, spec, ociRuntime }) {
  const { image, port } = spec;
  const allow = spec.outbound?.allow ?? [];
  return [
    "run", "-d",
    "--name", names.proxy,
    ...labelFlags(labels),
    ...confinement({ pids: 128, memory: "256m" }),
    ...(ociRuntime ? ["--runtime", ociRuntime] : []),
    "--network", "bridge",
    "-p", `127.0.0.1:${port.host}:${port.inside}`,
    "-e", allow === PUBLIC_EGRESS ? `EGRESS_MODE=${PUBLIC_EGRESS}` : `EGRESS_ALLOW=${allow.join(",")}`,
    "-e", `FRONT_UPSTREAM=${names.container}:${port.inside}`,
    "--entrypoint", "node",
    "--",
    image,
    "/opt/browser/egress-proxy.mjs",
  ];
}

/** Digest over the argv, the resolved image id and the credential digest. */
function specOf({ args, imageId, credentialDigest }) {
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

    /** @returns {Promise<null | { labels: Record<string,string>, holdsHost: boolean }>} `holdsHost`: the host has an address on it. Null when it does not exist. */
    async inspectNetwork(name) {
      try {
        const { Labels, IPAM } = JSON.parse((await exec(["network", "inspect", "--format", "{{json .}}", "--", name])).stdout);
        return { labels: Labels ?? {}, holdsHost: (IPAM?.Config ?? []).some((subnet) => subnet.Gateway) };
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    async canIsolate() {
      return canKeepHostOff((await exec(["version", "--format", "{{.Server.Version}}"])).stdout);
    },

    /** An `--internal` network: containers on it have no route to anything outside it, nor, with `isolated`, an address of the host on it. */
    async createInternalNetwork(name, labels, { isolated }) {
      await exec(["network", "create", "--internal", ...(isolated ? ISOLATED.flatMap((option) => ["--opt", option]) : []), ...labelFlags(labels), "--", name]);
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

/**
 * The Docker adapter of the runtime interface (`runner/runtime.mjs`) for a browser: a long-lived container on an internal network with no route
 * out, an egress sidecar that is its one way out and publishes its port, and volumes that outlive both. A spec's `name` is the profile; a
 * handle, or `{ owner, name }`, names an instance. `create` makes what it stands on, `start` makes or starts the containers, one made for
 * another spec replaced, and any disk that is not there yet.
 *
 * @param {{ docker?: ReturnType<typeof createDocker>, prefix: string, ociRuntime?: string }} options
 */
export function browserRuntime({ docker = createDocker(), prefix, ociRuntime }) {
  const namesOf = ({ owner, name }) => namesFor({ prefix, tenantId: owner.tenant, profile: name });
  const labelsOf = ({ owner, name }) => labelsFor({ tenantId: owner.tenant, profile: name });
  const volumeOf = (ref, disk) => namesOf(ref)[`${disk}Volume`];
  const containersOf = (ref) => {
    const { container, proxy } = namesOf(ref);
    return [container, proxy];
  };

  async function owned(container) {
    const existing = await docker.inspectContainer(container);
    if (existing && existing.labels[OWNER_LABEL] !== "true") {
      throw new Error(`a container named ${container} exists and was not made by this product; it will not be adopted. Remove or rename it.`);
    }
    return existing;
  }

  /** Runs `args` as container `name` unless an identical one is there; replaces one made for another spec. @returns {Promise<{ replaced: boolean }>} */
  async function ensureContainer(name, args, spec, { token, afterRun } = {}) {
    // Two attempts, the second only for losing a race to a concurrent `up` (the broker and the
    // CLI can both start the same instance); a second loss means something else is removing
    // the container and retrying forever would hide that behind a hang.
    let replaced = false;
    for (let attempt = 2; attempt > 0; attempt--) {
      let existing = await owned(name);
      if (existing && existing.labels[SPEC_LABEL] !== spec) {
        await docker.remove(name);
        existing = null;
        replaced = true;
      }
      try {
        if (!existing) {
          await docker.run(args, { token });
          await afterRun?.();
        } else if (!existing.running) {
          await docker.start(name);
        }
      } catch (err) {
        if (attempt > 1 && err instanceof DockerError && /already in use|Conflict/i.test(err.stderr)) continue;
        throw err;
      }
      break;
    }
    return { replaced };
  }

  async function ensureNetwork({ network, container, proxy }, labels) {
    const existing = await docker.inspectNetwork(network);
    if (existing && existing.labels[OWNER_LABEL] !== "true") throw new Error(`a network named ${network} exists and was not made by this product; it will not be used.`);
    if (existing && !existing.holdsHost) return;
    const isolated = await docker.canIsolate();
    if (existing) {
      if (!isolated) return;
      // Made by an older release or an older engine: `start` makes the two containers again, on the network that takes its place.
      // Stopped first, once: Chrome writes its cookies as it closes.
      if ((await owned(container))?.running) await docker.stop(container);
      await docker.remove(container);
      await docker.remove(proxy);
      await docker.removeNetwork(network);
    }
    await docker.createInternalNetwork(network, labels, { isolated });
  }

  const withSpec = (args, spec) => {
    args.splice(args.indexOf("--label"), 0, "--label", `${SPEC_LABEL}=${spec}`);
    return args;
  };

  /** The disks that outlive an instance. A made profile's record (its port and purpose) is the labels of one, and nothing else on disk. */
  const disks = {
    /** The made profiles of an owner's tenant: a volume counts only when it is named for the profile its label says. */
    async made(owner) {
      const volumes = await docker.listVolumes({ [OWNER_LABEL]: "true", [TENANT_LABEL]: owner.tenant, [CREATED_LABEL]: "true" });
      // One `docker volume inspect` per volume, side by side: each is a process of the CLI (about 150 ms on a loaded machine), and a person taking control waits for the sum.
      const labelled = await Promise.all(volumes.map(async (volume) => [volume, await docker.volumeLabels(volume)]));
      return labelled.flatMap(([volume, labels]) => {
        const name = labels?.[PROFILE_LABEL];
        return isIdent(name) && volume === volumeOf({ owner, name }, "profile") ? [{ name, port: labels[PORT_LABEL], purpose: labels[PURPOSE_LABEL] ?? "" }] : [];
      });
    },
    /** `null` when there is no such disk; `ours` false for one this product did not make. */
    async record(ref, disk) {
      const id = volumeOf(ref, disk);
      const labels = await docker.volumeLabels(id);
      return labels && { id, ours: labels[OWNER_LABEL] === "true", made: labels[CREATED_LABEL] === "true", port: labels[PORT_LABEL], purpose: labels[PURPOSE_LABEL] };
    },
    /** An empty disk; with `made`, the record of a profile made from Settings. */
    async create(ref, disk, made) {
      await docker.createVolume(volumeOf(ref, disk), { ...labelsOf(ref), ...(made ? { [CREATED_LABEL]: "true", [PORT_LABEL]: String(made.port), [PURPOSE_LABEL]: made.purpose } : {}) });
    },
    async remove(ref, disk) {
      await docker.removeVolume(volumeOf(ref, disk));
    },
  };

  return defineRuntime(
    { service: true, suspend: true, disks: true, port: true, outbound: ["allow"], takes: ["name", "image", "limits", "env", "secrets", "disks"], limits: ["memory", "pids", "cpus"], secrets: ["BROWSER_TOKEN"] },
    {
      disks,

      /** How long a profile's name may be when the one given is too long to make names of, else `null`: the sidecar's name is a DNS label. */
      nameLimit(ref) {
        const { proxy } = namesOf(ref);
        return proxy.length > MAX_DNS_LABEL ? MAX_DNS_LABEL - (proxy.length - ref.name.length) : null;
      },

      async create(spec) {
        const names = namesOf(spec);
        const labels = labelsOf(spec);
        const imageId = await docker.imageId(spec.image);
        // Ownership of everything first, so a foreign object under one of our names stops `up`
        // before any of the other two has been created or started.
        await owned(names.container);
        await owned(names.proxy);
        await ensureNetwork(names, labels);
        return { id: names.container, owner: spec.owner, name: spec.name, spec, names, labels, imageId };
      },

      async start({ spec, names, labels, imageId }) {
        // The egress sidecar first (the one door out, and the published loopback port in), then the browser itself.
        const proxyArgs = buildProxyRunArgs({ names, labels, spec, ociRuntime });
        const proxySpec = specOf({ args: proxyArgs, imageId, credentialDigest: "" });
        const proxy = await ensureContainer(names.proxy, withSpec(proxyArgs, proxySpec), proxySpec, {
          // `docker run` joins one network; the sidecar is on the bridge first and on the browser's
          // internal network second.
          afterRun: () => docker.connectNetwork(names.network, names.proxy).catch(async (err) => {
            await docker.remove(names.proxy);
            throw err;
          }),
        });

        const token = spec.secrets.BROWSER_TOKEN;
        const runArgs = buildRunArgs({ names, labels, spec, ociRuntime, proxyServer: `http://${names.proxy}:${PROXY_PORT}` });
        const wanted = specOf({ args: runArgs, imageId, credentialDigest: tokenDigest(token) });
        // A replaced sidecar may come back at another address on the internal network, and Chrome
        // keeps the address it resolved for its proxy, so the browser is recreated with it. The
        // volumes are not touched.
        if (proxy.replaced) await docker.remove(names.container);
        // Only once the door is up: a sidecar that fails to start leaves no empty, unmarked volume where a made profile's was removed meanwhile.
        for (const { disk } of spec.disks) {
          if ((await docker.volumeLabels(names[`${disk}Volume`])) === null) await disks.create(spec, disk);
        }
        await ensureContainer(names.container, withSpec(runArgs, wanted), wanted, { token });
      },

      /** Of an instance that should be running: `null`, or which part is not and the end of what it said. */
      async exited(ref) {
        for (const container of containersOf(ref)) {
          const state = await docker.inspectContainer(container);
          if (!state?.running) return { name: container, tail: (await docker.logsTail(container, 15)).trim().split("\n").slice(-5).join(" | ") };
        }
        return null;
      },

      async suspend(ref) {
        for (const container of containersOf(ref)) {
          const existing = await owned(container);
          if (existing?.running) await docker.stop(container);
        }
      },

      async resume(ref) {
        // The door first: the browser asks for its proxy as it starts.
        for (const container of containersOf(ref).reverse()) {
          const existing = await owned(container);
          if (existing && !existing.running) await docker.start(container);
        }
      },

      /** Removes the containers and the network, never a disk; what there was of each. */
      async destroy(ref) {
        const { container, proxy, network } = namesOf(ref);
        const instance = await owned(container);
        const door = await owned(proxy);
        if (instance) await docker.remove(container);
        if (door) await docker.remove(proxy);
        if ((await docker.inspectNetwork(network))?.labels[OWNER_LABEL] === "true") await docker.removeNetwork(network);
        return { instance: Boolean(instance), door: Boolean(door) };
      },
    },
  );
}
