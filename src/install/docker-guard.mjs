#!/usr/bin/env node
// The Docker socket the browser broker is given. The broker starts and stops the browser containers
// (`harness: container`, `src/browsers`) through the `docker` CLI, and the daemon's own socket is
// root on the machine: whoever holds it can start a privileged container with the host's filesystem in it. So the
// broker never holds it. It holds this one instead: a socket that forwards to the daemon only the calls the browser
// harness makes, on only the objects that harness owns, and refuses a container whose shape is not the confined one
// `docker.mjs` asks for (no privilege, no host path, no host namespace, every capability dropped, a read-only root,
// the browser image and nothing else, published on loopback only).
//
// `decide` is the policy and is pure: a request in (method, path, query, JSON body), a verdict out. The server around
// it (`serve`) is the plumbing: it buffers the request, asks `decide`, optionally asks the daemon for the labels of the
// container a verb names (an object this harness did not make is refused even when its name matches), and pipes the
// answer back. Everything it refuses it logs, with the reason, to stderr.
//
// It has six modes, one container each (`deploy/compose/compose.yml`): the browser's (this policy), the coding agents' (`DOCKER_GUARD_MODE=agents`),
// the sandbox runs' (`DOCKER_GUARD_MODE=sandbox`: code on a voice's folder, one container per call), the Settings service's (`DOCKER_GUARD_MODE=settings`: the browser's calls
// plus the administration of the compose project), the installation's own check's (`DOCKER_GUARD_MODE=monitor`: one list of the project's containers, read only) and the activator's
// (`DOCKER_GUARD_MODE=lazy`: look at, start and stop the containers of the services that start on request, and no other container).
//
// What it does not do, stated plainly: it is not a sandbox for the broker process (a compromised broker can still start
// and stop the tenant's own browser containers, which is its job), and it forwards what it allows unrewritten, so the
// daemon sees exactly the request the CLI made.
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadInstallEnv } from "../tenant/install.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { DEFAULT_IMAGE, DEFAULT_PREFIX, createdOf } from "../browsers/config.mjs";
import { CREATED_LABEL, FRONT_PORT, OWNER_LABEL, PORT_LABEL, PROFILE_LABEL, PURPOSE_LABEL, TENANT_LABEL } from "../browsers/docker.mjs";
import { AGENT_ENTRY, AGENT_LABEL, AGENT_PREFIX, EGRESS_PROXY_ENV, NO_ROUTE_DNS, OMP_STAGED_DIR, agentSecurityOptSent } from "../agents/agent-container.mjs";
import { EGRESS_ENV, EGRESS_LABEL, EGRESS_LIMITS, EGRESS_PORT, EGRESS_SIDECAR_FILE, EGRESS_SUFFIX } from "../agents/egress-sidecar-container.mjs";
import { AGENT_SOCKETS_ENV, AGENT_SOCKETS_TARGET, SANDBOX_SOCKETS_ENV } from "../shared/agent-sockets.mjs";
import { badBackupDir } from "./backup/sink.mjs";
import { HELPER_LABEL, HELPER_NAME, HELPER_PREFIX, TARGET_AT, VOLUME_AT, VOLUME_READ, targetCommandOf } from "./backup/helper.mjs";
import { SANDBOX_EGRESS_DIR, SANDBOX_ENV, SANDBOX_HOME, SANDBOX_LABEL, SANDBOX_LEASE_TOKEN, SANDBOX_LEASE_TOKEN_ENV, SANDBOX_MAX_CODE_BYTES, SANDBOX_PERSON, SANDBOX_PREFIX, SANDBOX_HOST_KEYS, SANDBOX_RUNTIMES, SANDBOX_TMPFS_OPTIONS, SANDBOX_TOP_KEYS, SANDBOX_USER, SANDBOX_VOICE, SANDBOX_WORK, capsOf } from "../services/workspace/sandbox-shape.mjs";
import { UPDATER_LABEL, UPDATER_NAME, UPDATER_PREFIX, updaterCreateProblem, updaterWhy } from "./update/helper.mjs";

/** The deny-by-default shape of what this guard lets through, built from the tenant. */
export function policyFromTenant(tenant) {
  const config = tenant.containerBrowser;
  if (!config) throw new Error(`docker-guard: tenant ${tenant.id} has no containerBrowser block: there is no browser to allow Docker calls for`);
  const prefix = config.prefix ?? DEFAULT_PREFIX;
  return {
    tenantId: tenant.id,
    image: config.image ?? DEFAULT_IMAGE,
    prefix: `${prefix}${tenant.id}--`,
    runtime: config.runtime,
    ports: new Set(Object.values(config.voices).map((v) => v.port)),
    // The range a profile made from Settings is published in. Its record is the labels on its profile volume, so the guard judges those too.
    created: createdOf(config),
    voices: Object.keys(config.voices),
    // The ids the daemon gave the containers this guard let be created: the CLI starts and waits on a container it just made by
    // its id, not its name. An id the guard did not see made is not one of this harness's.
    ids: new Map(),
  };
}

// What the Docker CLI sends for a flag it was not given: null, false, 0, "", an empty list or map, a list or map of those, and -1 for "default swappiness".
/**
 * The agents policy (`DOCKER_GUARD_MODE=agents`): what dispatch may ask the daemon for to run a coding agent in a container of its own
 * (`src/agents/agent-container.mjs`). One image (the worker image), one network, names under one prefix, binds only under the
 * roots the tenant's dispatch settings name, and the same confinement as the browsers'. Nothing else of the API. The one bind that is not under those roots is the agents' socket
 * directory (`socketsDir`): that directory itself, at `AGENT_SOCKETS_TARGET`, read-only, and nothing above or below it.
 *
 * With `egressNetwork` (the route-out network, `VERA_AGENT_EGRESS_NETWORK`) `network` is the INTERNAL one the agents are on, and the guard also lets one egress sidecar per run be made on the route-out
 * network (`checkEgressCreate`) and joined to the internal one: the only container that is on both. An agent's container then must be given the resolver that routes nowhere.
 *
 * @param {{ id: string, dispatch?: { worktreeRoot?: string, repoRoots?: string[], extraRepos?: string[] } }} tenant
 */
export function agentsPolicyFromTenant(tenant, { image, network, egressNetwork, home = homedir(), socketsDir }) {
  if (!image || !network) throw new Error("docker-guard: the agents policy needs VERA_AGENT_IMAGE and VERA_AGENT_NETWORK");
  const expand = (p) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);
  const d = tenant.dispatch ?? {};
  const clean = (p) => normalize(expand(p)).replace(/\/+$/, "");
  const stageRoot = clean("~/.cache/tmp");
  // A research run has no worktree: its scratch directory is `<state>/research/<run>` of the dispatch service (`researchScratchRoot`), mounted read-write and nothing of git beside it.
  const roots = [d.worktreeRoot ?? "~/.local/state/agent-pickup/worktrees", ...(d.repoRoots ?? ["~/projects"]), ...(d.extraRepos ?? [])].map(clean).concat(clean("~/.local/state/agent-pickup/research"), stageRoot);
  return { kind: "agents", tenantId: tenant.id, image, network, prefix: AGENT_PREFIX(tenant.id), label: AGENT_LABEL, roots, stageRoot, socketsDir: socketsDir ? clean(socketsDir) : null, egressNetwork: egressNetwork || null, ids: new Map() };
}

const zero = (v) => v === null || v === undefined || v === false || v === 0 || v === -1 || v === "" || (Array.isArray(v) && v.every(zero)) || (typeof v === "object" && !Array.isArray(v) && Object.values(v).every(zero));
// HostConfig maps whose keys are the setting: {"/t": ""} is a tmpfs and {"80/tcp": [{}]} publishes a port, so a map with a key is never empty.
const HOST_MAPS = new Set(["Tmpfs", "PortBindings", "Sysctls", "StorageOpt"]);
const hostZero = (key, v) => (HOST_MAPS.has(key) ? v === null || v === undefined || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) : zero(v));
// A voice name (single hyphens, never `--`, which is the structural separator) and one of the four suffixes of `namesFor`.
const NAME_TAIL = /^[a-z0-9]+(?:[_-][a-z0-9]+)*(--(egress|net|profile|workspace))?$/;

// The daemon (Go) reads a JSON key without regard to case, folds Unicode (the long s and the Kelvin sign included) and lets the last duplicate win,
// so `{"CapDrop": ["ALL"], "capdrop": []}` is the second one to it and the first one to a parser that is case-sensitive. The guard closes the gap two
// ways: a body is refused when two keys of one object are equal once case-folded, or when a key is not spelt exactly as an allowlist spells it; and what
// it forwards is its own serialisation of what it checked, never the bytes it was sent.
export const foldKey = (key) => key.toUpperCase().toLowerCase();

/** The first reason an object, at any depth, has two keys that fold to the same string, or `null`. */
export function foldCollision(value, path = "body") {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      const why = foldCollision(v, `${path}[${i}]`);
      if (why) return why;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const seen = new Map();
  for (const key of Object.keys(value)) {
    const folded = foldKey(key);
    if (seen.has(folded)) return `${path} has the keys ${JSON.stringify(seen.get(folded))} and ${JSON.stringify(key)}, which the daemon reads as one`;
    seen.set(folded, key);
    const why = foldCollision(value[key], `${path}.${key}`);
    if (why) return why;
  }
  return null;
}

/** A key of `obj` that is not in `allowed` spelt exactly (a differently cased twin of an allowed key is such a key), or `null`. */
const unknownKey = (obj, allowed) => Object.keys(obj).find((k) => !allowed.has(k)) ?? null;
const objectOrNull = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// What the CLI sends beside the fields this policy reads: zero values, or fields whose value is checked below.
const TOP_KEYS = new Set(["Image", "Env", "Cmd", "Entrypoint", "Labels", "HostConfig", "NetworkingConfig", "Hostname", "Domainname", "User", "AttachStdin", "AttachStdout", "AttachStderr", "Tty", "OpenStdin", "StdinOnce", "ExposedPorts", "Volumes", "WorkingDir", "MacAddress", "StopSignal", "StopTimeout", "Healthcheck", "OnBuild", "Shell", "ArgsEscaped", "NetworkDisabled"]);
// A host setting may carry a non-zero value only for these, each checked below; any other key must hold the zero value the CLI sends for a flag it was not given.
const HOST_KEYS = new Set(["Binds", "ContainerIDFile", "LogConfig", "NetworkMode", "PortBindings", "RestartPolicy", "AutoRemove", "VolumeDriver", "VolumesFrom", "ConsoleSize", "Annotations", "CapAdd", "CapDrop", "CgroupnsMode", "Dns", "DnsOptions", "DnsSearch", "ExtraHosts", "GroupAdd", "IpcMode", "Cgroup", "Links", "OomScoreAdj", "PidMode", "Privileged", "PublishAllPorts", "ReadonlyRootfs", "SecurityOpt", "StorageOpt", "Tmpfs", "UTSMode", "UsernsMode", "ShmSize", "Sysctls", "Runtime", "Isolation", "Resources", "CpuShares", "Memory", "NanoCpus", "CgroupParent", "BlkioWeight", "BlkioWeightDevice", "BlkioDeviceReadBps", "BlkioDeviceWriteBps", "BlkioDeviceReadIOps", "BlkioDeviceWriteIOps", "CpuPeriod", "CpuQuota", "CpuRealtimePeriod", "CpuRealtimeRuntime", "CpusetCpus", "CpusetMems", "Devices", "DeviceCgroupRules", "DeviceRequests", "MemoryReservation", "MemorySwap", "MemorySwappiness", "OomKillDisable", "PidsLimit", "Ulimits", "CpuCount", "CpuPercent", "IOMaximumIOps", "IOMaximumBandwidth", "MaskedPaths", "ReadonlyPaths", "Init", "Mounts"]);
const HOST_NONZERO = new Set(["Init", "CapDrop", "SecurityOpt", "ReadonlyRootfs", "Tmpfs", "PidsLimit", "Memory", "MemorySwap", "ShmSize", "NanoCpus", "RestartPolicy", "NetworkMode", "Dns", "Binds", "PortBindings", "Runtime", "LogConfig"]);
const ENV_ALLOWED = /^(?:(?:BROWSER_TOKEN|BROWSER_PROXY_SERVER|EGRESS_ALLOW|FRONT_UPSTREAM)=|EGRESS_MODE=public$)/;

/** The Docker API path without its `/v1.xx` version prefix. */
const unversioned = (path) => path.replace(/^\/v\d+\.\d+/, "");

/** The name of the container `ref` (a name or the id of one this guard saw created) stands for, or `ref` when it is neither. */
const containerName = (policy, ref) => policy.ids?.get(ref) ?? ref;

/** `true` when `name` is an object of this tenant's browser harness (a container, network or volume it makes). */
const owned = (policy, name) => typeof name === "string" && name.startsWith(policy.prefix) && NAME_TAIL.test(name.slice(policy.prefix.length));

/** `true` when `port` is one a browser of this tenant may be published on: a voice's, or one of the range made profiles take. */
const portAllowed = (policy, port) => policy.ports.has(port) || (Number.isInteger(port) && port >= policy.created.portFrom && port <= policy.created.portTo);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const VOLUME_LABELS = new Set([OWNER_LABEL, TENANT_LABEL, PROFILE_LABEL, CREATED_LABEL, PORT_LABEL, PURPOSE_LABEL]);

/** The reason a volume's labels are not what the harness writes, or `null`. A made profile's record is these labels, so each is checked where it is written. */
function volumeLabelProblem(policy, name, labels) {
  if (!objectOrNull(labels)) return "the volume has no labels";
  for (const [key, value] of Object.entries(labels)) {
    if (!VOLUME_LABELS.has(key)) return `label ${key} is not one the browser harness sets`;
    if (typeof value !== "string") return `label ${key} is not text`;
  }
  if (labels[OWNER_LABEL] !== "true") return `the volume is not labelled ${OWNER_LABEL}=true`;
  if (labels[TENANT_LABEL] !== undefined && labels[TENANT_LABEL] !== policy.tenantId) return `the volume is labelled for a tenant other than ${policy.tenantId}`;
  const profile = name.slice(policy.prefix.length).replace(/--(profile|workspace)$/, "");
  if (labels[PROFILE_LABEL] !== undefined && labels[PROFILE_LABEL] !== profile) return "the volume is labelled for a profile other than the one its name carries";
  const made = [CREATED_LABEL, PORT_LABEL, PURPOSE_LABEL].some((key) => labels[key] !== undefined);
  if (!made) return null;
  if (!name.endsWith("--profile") || labels[CREATED_LABEL] !== "true") return "only a profile volume carries the labels of a made profile, with the made label true";
  if (labels[TENANT_LABEL] !== policy.tenantId || labels[PROFILE_LABEL] !== profile) return "a made profile's volume names its tenant and its profile";
  if (policy.voices.includes(profile)) return `${profile} is a voice of the tenant file, not a made profile`;
  const port = Number(labels[PORT_LABEL]);
  if (!/^\d{4,5}$/.test(labels[PORT_LABEL] ?? "") || port < policy.created.portFrom || port > policy.created.portTo || policy.ports.has(port)) return "a made profile's port must be one in the range made profiles take, and not a voice's";
  if (labels[PURPOSE_LABEL] !== undefined && (labels[PURPOSE_LABEL].length > 300 || CONTROL.test(labels[PURPOSE_LABEL]))) return "a made profile's purpose is one line of at most 300 characters";
  return null;
}

/** The reason a volume list is not the one the harness asks for (this tenant's own, by label), or `null`: a list of every volume on the machine is not a call it makes. */
function volumeListProblem(policy, query) {
  const raw = query.get("filters");
  if (raw === null || [...query.keys()].some((k) => k !== "filters")) return "a volume list names its filters and nothing else";
  let filters;
  try {
    filters = JSON.parse(raw);
  } catch {
    return "the volume filters are not JSON";
  }
  if (!objectOrNull(filters) || Object.keys(filters).some((k) => k !== "label")) return "a volume list is filtered by label and nothing else";
  // The CLI sends `{ "k=v": true }`; an older client sends `["k=v"]`.
  const wanted = filters.label === undefined ? [] : Array.isArray(filters.label) ? filters.label : objectOrNull(filters.label) && Object.values(filters.label).every((v) => v === true) ? Object.keys(filters.label) : null;
  if (wanted === null || wanted.some((w) => typeof w !== "string")) return "the label filters are not a list of key=value";
  const allowed = new Set([`${OWNER_LABEL}=true`, `${TENANT_LABEL}=${policy.tenantId}`, `${CREATED_LABEL}=true`]);
  if (wanted.some((w) => !allowed.has(w))) return "a volume list may filter on this harness's own labels and this tenant only";
  if (!wanted.includes(`${OWNER_LABEL}=true`) || !wanted.includes(`${TENANT_LABEL}=${policy.tenantId}`)) return `a volume list is for ${OWNER_LABEL}=true and this tenant`;
  return null;
}

/**
 * Checks one container-create body against the confined shape.
 * @returns {string | null} the reason it is refused, or `null`.
 */
export function checkCreateBody(policy, name, body) {
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const stray = unknownKey(body, TOP_KEYS);
  if (stray) return `field ${stray} is not spelt as one the browser harness sets`;
  if (body.Image !== policy.image) return `image ${JSON.stringify(body.Image)} is not the browser image ${policy.image}`;
  if (body.User) return "a user override is refused: the image's own non-root user runs";
  if (body.WorkingDir) return "a working directory override is refused";
  const labels = body.Labels ?? {};
  if (labels[OWNER_LABEL] !== "true") return `the container is not labelled ${OWNER_LABEL}=true`;
  for (const entry of body.Env ?? []) if (!ENV_ALLOWED.test(entry)) return `environment ${entry.split("=")[0]} is not one the browser harness sets`;
  const sidecar = name.endsWith("--egress");
  if (sidecar) {
    if (JSON.stringify(body.Entrypoint) !== JSON.stringify(["node"]) || JSON.stringify(body.Cmd) !== JSON.stringify(["/opt/browser/egress-proxy.mjs"])) return "the egress sidecar runs the image's egress proxy and nothing else";
  } else if (!zero(body.Entrypoint) || !zero(body.Cmd)) return "a browser container runs the image's own entrypoint";

  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  const strayHost = unknownKey(host, HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is not spelt as one the browser harness sets`;
  // The network the container is attached to at creation: nothing, or exactly the endpoint HostConfig.NetworkMode names with nothing set on it.
  const nc = body.NetworkingConfig;
  if (nc !== undefined && nc !== null) {
    if (!objectOrNull(nc) || unknownKey(nc, new Set(["EndpointsConfig"]))) return "NetworkingConfig names something other than EndpointsConfig";
    for (const [endpoint, config] of Object.entries(nc.EndpointsConfig ?? {})) {
      if (endpoint !== host.NetworkMode || !zero(config)) return `NetworkingConfig attaches the container to ${JSON.stringify(endpoint)}, which HostConfig.NetworkMode does not name, or sets something on the endpoint`;
    }
  }
  const log = host.LogConfig;
  if (log !== undefined && log !== null) {
    if (!objectOrNull(log) || unknownKey(log, new Set(["Type", "Config"])) || !["", "json-file", "local"].includes(log.Type ?? "") || !zero(log.Config ?? {})) return "a log driver other than json-file or local, or with options, is refused";
  }
  const restart = host.RestartPolicy;
  if (restart !== undefined && restart !== null && (!objectOrNull(restart) || unknownKey(restart, new Set(["Name", "MaximumRetryCount"])))) return "RestartPolicy has a key the CLI does not send";
  for (const bindings of Object.values(host.PortBindings ?? {})) {
    for (const b of bindings ?? []) if (!objectOrNull(b) || unknownKey(b, new Set(["HostIp", "HostPort"]))) return "a port binding has a key the CLI does not send";
  }
  if (host.Privileged) return "a privileged container is refused";
  for (const key of Object.keys(host)) {
    if (!HOST_NONZERO.has(key) && !hostZero(key, host[key])) return `host setting ${key} is refused (privilege, a host namespace or a host device)`;
  }
  if (host.Init !== true) return "the container must run under an init process";
  if (!sidecar && JSON.stringify(host.Dns) !== JSON.stringify(["192.0.2.1"])) return "the container's resolver must be the unroutable one: a DNS name is not a way out";
  if (JSON.stringify(host.CapDrop) !== JSON.stringify(["ALL"])) return "every Linux capability must be dropped";
  if (!(host.SecurityOpt ?? []).includes("no-new-privileges:true") || (host.SecurityOpt ?? []).some((o) => o !== "no-new-privileges:true")) return "the container must run with no-new-privileges and no other security option";
  if (host.ReadonlyRootfs !== true) return "the root filesystem must be read-only";
  for (const path of Object.keys(host.Tmpfs ?? {})) if (path !== "/tmp") return `tmpfs ${path} is refused`;
  if (host.RestartPolicy?.Name && host.RestartPolicy.Name !== "no") return "a restart policy is refused: the broker starts what it needs";
  if (host.Runtime && host.Runtime !== policy.runtime) return `runtime ${host.Runtime} is not the tenant's`;
  if (!Number.isFinite(host.PidsLimit) || host.PidsLimit <= 0) return "a process limit is required";
  if (!Number.isFinite(host.Memory) || host.Memory <= 0 || host.MemorySwap !== host.Memory) return "a memory limit with no swap is required";

  // Networks: the browser's own internal network, or the default bridge for the sidecar; never the host's.
  const net = host.NetworkMode;
  if (sidecar ? !(net === "bridge" || owned(policy, net)) : !(owned(policy, net) && net.endsWith("--net"))) return `network ${JSON.stringify(net)} is not allowed for this container`;
  // Volumes: named volumes of this harness only, at the two data paths. A path on the host (a leading / or .) is refused.
  const binds = host.Binds ?? [];
  if (sidecar && binds.length) return "the egress sidecar mounts nothing";
  for (const bind of binds) {
    const [source, target, mode, extra] = String(bind).split(":");
    if (extra !== undefined || (mode && mode !== "rw") || !owned(policy, source) || !/--(profile|workspace)$/.test(source) || !["/data/profile", "/data/workspace"].includes(target)) return `mount ${bind} is not a named volume of this harness at a data path`;
  }
  // Ports: only the front's, on loopback, on a port the tenant's voices own, and only on the sidecar.
  const published = Object.entries(host.PortBindings ?? {});
  if (!sidecar && published.length) return "the browser container publishes nothing";
  for (const [container, bindings] of published) {
    if (container !== `${FRONT_PORT}/tcp`) return `port ${container} is not the front's`;
    for (const b of bindings ?? []) if (b.HostIp !== "127.0.0.1" || !portAllowed(policy, Number(b.HostPort))) return `host port ${b.HostIp}:${b.HostPort} is not a loopback port of one of the tenant's browsers`;
  }
  return null;
}

/** The three names a run on a repository the GitHub App covers is given, an address and a key for its own channel and the host (`run-github.mjs`): the one exception to the product's `VERA_` names. Never a token. */
const AGENT_ENV_ALLOWED = /^(?:VERA_RUN_CHANNEL|VERA_RUN_KEY|VERA_GITHUB_HOST)=/;
/**
 * And the three kinds of `GIT_CONFIG_*` that point a covered run's git at its channel (`github-run-env.mjs`): the count, and `url.<the run's channel>/git/<repo>.git.insteadOf` set to the repository's
 * own https address. Nothing else of git's environment (a program git would run, a proxy, a config file) is one a run may set.
 */
const AGENT_GIT_ROUTE_ENV = [
  /^GIT_CONFIG_COUNT=[1-9]$/,
  /^GIT_CONFIG_KEY_[0-9]=url\.http:\/\/127\.0\.0\.1:[0-9]{1,5}\/worker\/[A-Za-z0-9._-]{1,64}\/git\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\.git\.insteadOf$/,
  /^GIT_CONFIG_VALUE_[0-9]=https:\/\/[A-Za-z0-9.:-]{1,253}\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/,
];
// A digit is part of a name (`GIT_CONFIG_KEY_0`, which names any setting git has): `[A-Z0-9_]`, not `[A-Z_]`.
const AGENT_ENV_FORBIDDEN = /^(PATH|HOME|LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|NODE_[A-Z0-9_]+|NPM_[A-Z0-9_]+|GIT_[A-Z0-9_]+|DOCKER_[A-Z0-9_]+|VERA_[A-Z0-9_]+)=/;
const BIND = /^([^:]+):([^:]+)(?::(ro|rw))?$/;

/**
 * The reason a `src:dst[:mode]` bind is refused for an agent, or `null`: same path both sides, absolute, no `..`, under a root the tenant's dispatch settings name.
 * The stage directory (`~/.cache/tmp`) is never mounted whole, and a run's staged omp directory (`dispatch-<run slug>.omp-agent`: the memory gate's address and
 * the run's token) only read-only and only into the container whose name carries that run's slug: another run's directory is refused.
 */
function agentBindProblem(policy, bind, name) {
  const m = BIND.exec(String(bind));
  if (!m) return `bind ${bind} is not src:dst[:ro|rw]`;
  const [, src, dst, mode] = m;
  if (!isAbsolute(src) || src.split("/").includes("..") || normalize(src) !== src.replace(/\/+$/, "")) return `bind ${bind} is not a clean absolute path`;
  if (policy.socketsDir) {
    if (src === policy.socketsDir) return dst === AGENT_SOCKETS_TARGET && mode === "ro" ? null : `bind ${bind}: the agents' socket directory is mounted read-only at ${AGENT_SOCKETS_TARGET}`;
    if (policy.socketsDir.startsWith(`${src}/`) || src.startsWith(`${policy.socketsDir}/`)) return `bind ${bind} holds or is inside the agents' socket directory, which is bound only as itself`;
  }
  if (dst === AGENT_SOCKETS_TARGET) return `bind ${bind}: ${AGENT_SOCKETS_TARGET} is where the agents' socket directory is mounted, from nowhere else`;
  if (!policy.roots.some((root) => src === root || src.startsWith(`${root}/`))) return `bind ${bind} is outside the directories a run may use (${policy.roots.join(", ")})`;
  if (src !== dst) return `bind ${bind} maps a path to another one`;
  if (src === policy.stageRoot) return `bind ${bind} is the stage directory, which holds what every run was given: a run mounts only what was staged for it`;
  for (const segment of src.split("/")) {
    const staged = OMP_STAGED_DIR.exec(segment);
    if (!staged) continue;
    const own = String(name).startsWith(policy.prefix) ? /^(.+)-[0-9a-f]{6}$/.exec(String(name).slice(policy.prefix.length))?.[1] : undefined;
    if (staged[1] !== own) return `bind ${bind} is the omp directory staged for run ${staged[1]}, not for this container (${name})`;
    if (mode !== "ro") return `bind ${bind}: a run's staged omp directory is mounted read-only`;
  }
  return null;
}

/**
 * One agent container-create body (a run: its worktree and its sockets, no volume) against the confined shape.
 * @returns {string | null}
 */
export function checkAgentCreate(policy, name, body) {
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const stray = unknownKey(body, TOP_KEYS);
  if (stray) return `field ${stray} is not spelt as one the agents harness sets`;
  if (body.Image !== policy.image) return `image ${JSON.stringify(body.Image)} is not the worker image ${policy.image}`;
  if (body.User !== "1000:1000") return "an agent runs as 1000:1000";
  if ((body.Labels ?? {})[policy.label] !== "true") return `the container is not labelled ${policy.label}=true`;
  if (!zero(body.Entrypoint)) return "an entrypoint override is refused";
  const proxyEnv = policy.egressNetwork ? new RegExp(`^${EGRESS_PROXY_ENV}=http://run:[0-9a-f]{48}@${escapeRegExp(policy.prefix)}[a-z0-9]+(?:[_-][a-z0-9]+)*${EGRESS_SUFFIX}:${EGRESS_PORT}$`) : null;
  for (const entry of body.Env ?? []) if (AGENT_ENV_FORBIDDEN.test(entry) && !/^HOME=\/tmp$/.test(entry) && !AGENT_ENV_ALLOWED.test(entry) && !AGENT_GIT_ROUTE_ENV.some((allowed) => allowed.test(entry)) && !proxyEnv?.test(entry)) return `environment ${String(entry).split("=")[0]} is not one a run may set`;
  for (const key of ["ExposedPorts", "Healthcheck", "OnBuild", "Shell", "NetworkDisabled", "MacAddress"]) if (!zero(body[key])) return `field ${key} must be empty`;
  // `zero` reads {"/data": {}} (an anonymous volume at /data) as empty, since its one value is: any entry of this map is a volume, so the map must have no key.
  if (body.Volumes !== undefined && body.Volumes !== null && (!objectOrNull(body.Volumes) || Object.keys(body.Volumes).length > 0)) return "field Volumes must be empty: an agent has its binds and no anonymous volume";
  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  const strayHost = unknownKey(host, HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is not spelt as one the agents harness sets`;
  if (host.Privileged) return "a privileged container is refused";
  // The resolver is the one thing of DNS an agent may set, and only the one that routes nowhere, which is required when it has a sidecar: with none, docker's own would answer a name from outside the network.
  const allowedNonZero = new Set(["Init", "CapDrop", "SecurityOpt", "ReadonlyRootfs", "Tmpfs", "PidsLimit", "Memory", "MemorySwap", "ShmSize", "RestartPolicy", "NetworkMode", "Binds", "LogConfig", "AutoRemove", ...(policy.egressNetwork ? ["Dns"] : [])]);
  for (const key of Object.keys(host)) if (!allowedNonZero.has(key) && !hostZero(key, host[key])) return `host setting ${key} is refused (privilege, a host namespace, a device, a port or a DNS override)`;
  if (policy.egressNetwork && JSON.stringify(host.Dns) !== JSON.stringify([NO_ROUTE_DNS])) return `the container's resolver must be ${NO_ROUTE_DNS}, which routes nowhere: a name is resolved by the run's egress proxy, never from the network`;
  if (host.Init !== true) return "the container must run under an init process";
  if (JSON.stringify(host.CapDrop) !== JSON.stringify(["ALL"])) return "every Linux capability must be dropped";
  const securityOpt = agentSecurityOptSent();
  if (!Array.isArray(host.SecurityOpt) || host.SecurityOpt.length !== securityOpt.length || !securityOpt.every((opt) => host.SecurityOpt.includes(opt))) {
    return "an agent's container runs with exactly no-new-privileges, the agents' seccomp profile (agent-seccomp.json) and apparmor=unconfined: any other security option, profile or the lack of one is refused";
  }
  if (host.ReadonlyRootfs !== true) return "the root filesystem must be read-only";
  for (const path of Object.keys(host.Tmpfs ?? {})) if (path !== "/tmp") return `tmpfs ${path} is refused`;
  if (host.RestartPolicy?.Name && host.RestartPolicy.Name !== "no") return "a restart policy is refused";
  if (host.NetworkMode !== policy.network) return `network ${JSON.stringify(host.NetworkMode)} is not the agents' network ${policy.network}`;
  const nc = body.NetworkingConfig;
  if (nc !== undefined && nc !== null) {
    if (!objectOrNull(nc) || unknownKey(nc, new Set(["EndpointsConfig"]))) return "NetworkingConfig names something other than EndpointsConfig";
    for (const [endpoint, config] of Object.entries(nc.EndpointsConfig ?? {})) if (endpoint !== host.NetworkMode || !zero(config)) return "NetworkingConfig attaches the container to a network HostConfig does not name";
  }
  const log = host.LogConfig;
  if (log !== undefined && log !== null && (!objectOrNull(log) || unknownKey(log, new Set(["Type", "Config"])) || !["", "json-file", "local"].includes(log.Type ?? "") || !zero(log.Config ?? {}))) return "a log driver other than json-file or local, or with options, is refused";
  if (!Number.isFinite(host.PidsLimit) || host.PidsLimit <= 0) return "a process limit is required";
  if (!Number.isFinite(host.Memory) || host.Memory <= 0 || host.MemorySwap !== host.Memory) return "a memory limit with no swap is required";
  if (!(host.Binds ?? []).length) return "an agent needs its worktree";
  for (const bind of host.Binds ?? []) {
    const why = agentBindProblem(policy, bind, name);
    if (why) return why;
  }
  if (!zero(host.Mounts)) return "an agent is given no mount (a volume, a tmpfs): its worktree and its sockets are binds";
  return null;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * One run's egress sidecar's create body (`egress-sidecar-container.mjs`): the worker image running exactly the sidecar's program, as 1000:1000 with no capability, a read-only root, one small tmpfs, the
 * agents' socket directory read-only and nothing else, and the ROUTE-OUT network, which an agent's container never is on. Its environment is its proxy token, its run and its egress key, each in the one shape it has.
 * @returns {string | null}
 */
export function checkEgressCreate(policy, name, body) {
  if (!policy.egressNetwork || !policy.socketsDir) return "this installation has no egress network or no agents' socket directory, so no run's sidecar is made";
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const stray = unknownKey(body, TOP_KEYS);
  if (stray) return `field ${stray} is not spelt as one the egress sidecar's creation sets`;
  if (body.Image !== policy.image) return `image ${JSON.stringify(body.Image)} is not the worker image ${policy.image}`;
  if (body.User !== "1000:1000") return "the sidecar runs as 1000:1000";
  const labels = body.Labels ?? {};
  if (labels[EGRESS_LABEL] !== "true" || Object.keys(labels).length !== 1) return `the sidecar carries the label ${EGRESS_LABEL}=true and no other`;
  if (!zero(body.Entrypoint)) return "an entrypoint override is refused";
  if (JSON.stringify(body.Cmd) !== JSON.stringify(["node", AGENT_ENTRY, "node", EGRESS_SIDECAR_FILE])) return "the sidecar runs exactly the agent entry and the egress sidecar's program";
  const envShapes = [/^HOME=\/tmp$/, new RegExp(`^${EGRESS_ENV.token}=[0-9a-f]{48}$`), new RegExp(`^${EGRESS_ENV.key}=[0-9a-f]{64}$`), new RegExp(`^${EGRESS_ENV.run}=[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)];
  for (const entry of body.Env ?? []) if (!envShapes.some((shape) => shape.test(String(entry)))) return `environment ${String(entry).split("=")[0]} is not one the egress sidecar is given`;
  for (const key of ["ExposedPorts", "Healthcheck", "OnBuild", "Shell", "NetworkDisabled", "MacAddress"]) if (!zero(body[key])) return `field ${key} must be empty`;
  if (body.Volumes !== undefined && body.Volumes !== null && (!objectOrNull(body.Volumes) || Object.keys(body.Volumes).length > 0)) return "field Volumes must be empty";
  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  const strayHost = unknownKey(host, HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is not spelt as one the egress sidecar's creation sets`;
  if (host.Privileged) return "a privileged container is refused";
  const allowedNonZero = new Set(["Init", "CapDrop", "SecurityOpt", "ReadonlyRootfs", "Tmpfs", "PidsLimit", "Memory", "MemorySwap", "RestartPolicy", "NetworkMode", "Binds", "LogConfig", "AutoRemove"]);
  for (const key of Object.keys(host)) if (!allowedNonZero.has(key) && !hostZero(key, host[key])) return `host setting ${key} is refused for the egress sidecar`;
  if (host.Init !== true) return "the container must run under an init process";
  if (JSON.stringify(host.CapDrop) !== JSON.stringify(["ALL"])) return "every Linux capability must be dropped";
  if (JSON.stringify(host.SecurityOpt) !== JSON.stringify(["no-new-privileges:true"])) return "the sidecar runs with exactly no-new-privileges";
  if (host.ReadonlyRootfs !== true) return "the root filesystem must be read-only";
  if (JSON.stringify(Object.keys(host.Tmpfs ?? {})) !== JSON.stringify(["/tmp"]) || host.Tmpfs["/tmp"] !== EGRESS_LIMITS.tmpfs) return "the sidecar has one tmpfs, /tmp, of the size it is given";
  if (host.RestartPolicy?.Name && host.RestartPolicy.Name !== "no") return "a restart policy is refused";
  if (host.NetworkMode !== policy.egressNetwork) return `network ${JSON.stringify(host.NetworkMode)} is not the route-out network ${policy.egressNetwork}`;
  const nc = body.NetworkingConfig;
  if (nc !== undefined && nc !== null) {
    if (!objectOrNull(nc) || unknownKey(nc, new Set(["EndpointsConfig"]))) return "NetworkingConfig names something other than EndpointsConfig";
    for (const [endpoint, config] of Object.entries(nc.EndpointsConfig ?? {})) if (endpoint !== host.NetworkMode || !zero(config)) return "NetworkingConfig attaches the container to a network HostConfig does not name";
  }
  const log = host.LogConfig;
  if (log !== undefined && log !== null && (!objectOrNull(log) || unknownKey(log, new Set(["Type", "Config"])) || !["", "json-file", "local"].includes(log.Type ?? "") || !zero(log.Config ?? {}))) return "a log driver other than json-file or local, or with options, is refused";
  if (host.PidsLimit !== EGRESS_LIMITS.pids) return `the sidecar's process limit is ${EGRESS_LIMITS.pids}`;
  if (host.Memory !== EGRESS_LIMITS.memory || host.MemorySwap !== EGRESS_LIMITS.memory) return "the sidecar's memory limit is the one it is given, with no swap";
  if (JSON.stringify(host.Binds) !== JSON.stringify([`${policy.socketsDir}:${AGENT_SOCKETS_TARGET}:ro`])) return "the sidecar's one bind is the agents' socket directory, read-only";
  if (!zero(host.Mounts)) return "the sidecar is given no mount";
  return null;
}

/** The verdict for one request under the agents policy. */
export function decideAgents(policy, { method, path, query = new URLSearchParams(), body }) {
  const no = (reason) => ({ allow: false, reason });
  try {
    decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const p = unversioned(path);
  let m;
  if ((method === "GET" || method === "HEAD") && p === "/_ping") return { allow: true };
  if (method === "GET" && p === "/version") return { allow: true };
  if (method === "GET" && (m = p.match(/^\/images\/(.+)\/json$/))) return decodeURIComponent(m[1]) === policy.image ? { allow: true } : no("image is not the worker image");
  if (method === "POST" && p === "/containers/create") {
    const name = query.get("name");
    if (typeof name !== "string" || !name.startsWith(policy.prefix) || !NAME_TAIL.test(name.slice(policy.prefix.length))) return no(`container name ${JSON.stringify(name)} is not under ${policy.prefix}`);
    const why = name.endsWith(EGRESS_SUFFIX) ? checkEgressCreate(policy, name, body) : checkAgentCreate(policy, name, body);
    return why ? no(why) : { allow: true };
  }
  // The run's sidecar joins the internal network the agents are on before it starts: that one container, that one network, nothing set on the endpoint.
  if (method === "POST" && policy.egressNetwork && (m = p.match(/^\/networks\/([^/]+)\/connect$/))) {
    if (decodeURIComponent(m[1]) !== policy.network) return no(`only the agents' network ${policy.network} may be joined`);
    if (!objectOrNull(body) || foldCollision(body) || unknownKey(body, new Set(["Container", "EndpointConfig"])) || !zero(body.EndpointConfig ?? {})) return no("network connect names a container and nothing set on its endpoint");
    const container = containerName(policy, body.Container);
    if (!(typeof container === "string" && container.startsWith(policy.prefix) && container.endsWith(EGRESS_SUFFIX) && NAME_TAIL.test(container.slice(policy.prefix.length)))) return no("only a run's egress sidecar joins the agents' network after it is made");
    return { allow: true, owns: { kind: "container", name: container, label: [EGRESS_LABEL, "true"] } };
  }
  if ((m = p.match(/^\/containers\/([^/]+)\/(json|logs|start|stop|kill|wait|attach|resize)$/)) || (m = p.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const name = policy.ids.get(ref) ?? ref;
    const verb = m[2];
    if (!(typeof name === "string" && name.startsWith(policy.prefix) && NAME_TAIL.test(name.slice(policy.prefix.length)))) return no(`container ${ref} is not one of this harness's`);
    if (method === "GET" && (verb === "json" || verb === "logs")) return { allow: true };
    if (method === "POST" && ["wait", "attach", "resize"].includes(verb)) return { allow: true };
    // A run's egress sidecar carries its own label, which the daemon is asked for before a verb that changes it (an agent's carries the agent label, which the guard's `labelOk` reads by default).
    const owns = { kind: "container", name: ref, ...(name.endsWith(EGRESS_SUFFIX) ? { label: [EGRESS_LABEL, "true"] } : {}) };
    if (method === "POST" && ["start", "stop", "kill"].includes(verb)) return { allow: true, owns };
    if (method === "DELETE" && verb === "") return { allow: true, owns };
  }
  return no(`${method} ${p} is not a call the agents harness makes`);
}

// -- the sandbox policy --------------------------------------------------------------------------------
// What the workspace service asks the daemon for to run code on a person's files (`src/services/workspace/sandbox.mjs`, docs/servers/workspace.md): one container per call, of the
// sandbox image, with the calling voice's folder and that voice's home as its mounts, no network interface and, where the installation runs the sandbox egress service, one more mount: the directory
// of the calling person's own egress socket, read-only. Its own mode and its own guard container, so the service that can start
// a run cannot start a coding agent or a browser, and dispatch cannot start a run. The shape is `sandboxCreateBody` (`src/services/workspace/sandbox-shape.mjs`), which the service builds and this checks.

const SANDBOX_ID = /^[0-9a-f]{12}$/;
const SANDBOX_LOG_SIZE = /^(\d{1,5})m$/;

/**
 * The sandbox policy (`DOCKER_GUARD_MODE=sandbox`): one image, the network `none`, exactly two binds under the workspace directory (`workspaceRoot`, as the daemon sees it on the host):
 * `people/u-<id>/files/<voice>` read-write at `/work` and `people/u-<id>/home/<voice>` read-write at `/home/sandbox`, both of one person and one voice. Which person and voice is the service's to
 * choose, from the signed identity, and not the guard's to know: the guard confines a run to one voice's two directories of this tenant's workspace.
 *
 * With `egressRoot` (the sandbox egress service's directory of sockets, as the daemon sees it on the host) a run may also have a third bind, and only that: `<egressRoot>/u-<id>` of the SAME
 * person, read-only, at `/run/vera/egress`. That directory holds the one socket of that person's proxy, so a run reaches the internet only through the proxy of the person it runs for, and no
 * run is ever given the root (another person's directory, the control socket) or a socket of its own making. Without `egressRoot` the guard allows two binds and a run has no way out.
 *
 * @param {{ id: string, workspace?: { jobs: { cpus: number, memoryMb: number, outputMb: number } } }} tenant
 * @param {{ image?: string, workspaceRoot: string, egressRoot?: string }} options `image` is the release's sandbox image or the tenant's own; without one no run is allowed.
 */
export function sandboxPolicyFromTenant(tenant, { image, workspaceRoot, egressRoot }) {
  if (!workspaceRoot) throw new Error("docker-guard: the sandbox policy needs VERA_WORKSPACE_HOST_DIR");
  if (!tenant.workspace?.jobs) throw new Error(`docker-guard: tenant ${tenant.id} has no workspace.jobs caps to hold a sandbox run to`);
  const root = normalize(workspaceRoot).replace(/\/+$/, "");
  if (!isAbsolute(root) || root === "") throw new Error(`docker-guard: ${workspaceRoot} is not an absolute directory of its own`);
  let egress = null;
  if (egressRoot) {
    egress = normalize(egressRoot).replace(/\/+$/, "");
    if (!isAbsolute(egress) || egress === "" || egress === root || egress.startsWith(`${root}/`) || root.startsWith(`${egress}/`)) {
      throw new Error(`docker-guard: ${egressRoot} is not an absolute directory of its own, apart from the workspace directory`);
    }
  }
  // An installation whose release names no sandbox image still runs this guard (the workspace service waits for it): it allows no run, and says why.
  return { kind: "sandbox", tenantId: tenant.id, image: image || null, prefix: SANDBOX_PREFIX(tenant.id), label: SANDBOX_LABEL, workspace: root, egress, caps: capsOf(tenant.workspace.jobs), ids: new Map() };
}

/**
 * The reason a run's binds are refused, or `null`: one person's voice folder at `/work` and that same person's and voice's home at `/home/sandbox`, both read-write, and, when the policy has an
 * egress root, optionally that same person's socket directory at `/run/vera/egress`, read-only, and nothing else.
 */
function sandboxBindProblem(policy, binds) {
  const most = policy.egress ? 3 : 2;
  if (!Array.isArray(binds) || binds.length < 2 || binds.length > most) return policy.egress ? "a run is given its voice's folder and its home, and may be given its own person's egress directory: nothing else" : "a run is given exactly two directories: its voice's folder and its home";
  const wanted = new Map([
    [SANDBOX_WORK, new RegExp(`^${escapeRe(policy.workspace)}/people/u-(${SANDBOX_PERSON})/files/(${SANDBOX_VOICE})$`)],
    [SANDBOX_HOME, new RegExp(`^${escapeRe(policy.workspace)}/people/u-(${SANDBOX_PERSON})/home/(${SANDBOX_VOICE})$`)],
  ]);
  if (policy.egress) wanted.set(SANDBOX_EGRESS_DIR, new RegExp(`^${escapeRe(policy.egress)}/u-(${SANDBOX_PERSON})$`));
  const owners = new Map();
  for (const bind of binds) {
    const m = BIND.exec(String(bind));
    if (!m) return `bind ${bind} is not src:dst[:rw]`;
    const [, src, dst, mode] = m;
    const rule = wanted.get(dst);
    if (!rule || owners.has(dst)) return `bind ${bind}: a run has ${SANDBOX_WORK} and ${SANDBOX_HOME}${policy.egress ? ` and may have ${SANDBOX_EGRESS_DIR}` : ""}, once each, and nothing else`;
    const own = src.split("/").includes("..") || normalize(src) !== src ? null : rule.exec(src);
    if (dst === SANDBOX_EGRESS_DIR) {
      if (!own) return `bind ${bind}: ${dst} is one person's egress socket directory under ${policy.egress}`;
      if (mode !== "ro") return `bind ${bind}: ${dst} is mounted read-only`;
      owners.set(dst, own[1]);
      continue;
    }
    if (!own) return `bind ${bind}: ${dst} is ${dst === SANDBOX_WORK ? "one voice's folder" : "one voice's home"} of one person under ${policy.workspace}/people`;
    if ((mode ?? "rw") !== "rw") return `bind ${bind}: ${dst} is mounted read-write`;
    owners.set(dst, `${own[1]}/${own[2]}`);
  }
  if (!owners.has(SANDBOX_WORK) || !owners.has(SANDBOX_HOME)) return "a run is given its voice's folder and its home";
  if (owners.get(SANDBOX_WORK) !== owners.get(SANDBOX_HOME)) return "the folder and the home of a run are of one person and one voice";
  return owners.has(SANDBOX_EGRESS_DIR) && owners.get(SANDBOX_EGRESS_DIR) !== owners.get(SANDBOX_WORK).split("/")[0] ? "the egress socket of a run is its own person's: the folder, the home and the socket directory are of one person" : null;
}

/**
 * One run's container-create body against the confined shape: the sandbox image, uid 1000, no capability, no privilege gain, Docker's own seccomp profile, a read-only root with a
 * bounded tmpfs `/tmp`, no network at all, no stdin, bounded memory (no swap), processes, CPU and log, the two binds of `sandboxBindProblem`, one fixed set of environment names and one
 * of three interpreters given the code as its argument. A model decides what the code says; it never decides any of this.
 * @returns {string | null}
 */
export function checkSandboxCreate(policy, name, body) {
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  // Exactly the keys the service builds: a stdin, a terminal, an entrypoint, a volume, a network or a path list of the daemon's own is refused whatever its value.
  const stray = unknownKey(body, SANDBOX_TOP_KEYS);
  if (stray) return `field ${stray} is not one a run sends (it sends ${[...SANDBOX_TOP_KEYS].join(", ")}): a stdin, a terminal, an entrypoint, a volume or a network is refused`;
  if (!policy.image) return "this installation has no sandbox image: its release names none and the tenant file sets none";
  if (body.Image !== policy.image) return `image ${JSON.stringify(body.Image)} is not the sandbox image ${policy.image}`;
  if (body.User !== SANDBOX_USER) return `a run is ${SANDBOX_USER}`;
  const labels = body.Labels ?? {};
  if (!objectOrNull(labels) || labels[policy.label] !== "true" || Object.keys(labels).length !== 1) return `a run carries the one label ${policy.label}=true`;
  if (body.WorkingDir !== SANDBOX_WORK) return `a run starts in ${SANDBOX_WORK}`;
  // The fixed names, and one more: a job's lease token, which is the one value that differs from run to run (its shape is checked, and it is only useful where the socket is bound, below).
  let leaseTokens = 0;
  for (const entry of body.Env ?? []) {
    const text = String(entry);
    if (SANDBOX_ENV.includes(text)) continue;
    if (text.startsWith(`${SANDBOX_LEASE_TOKEN_ENV}=`) && SANDBOX_LEASE_TOKEN.test(text.slice(SANDBOX_LEASE_TOKEN_ENV.length + 1))) {
      leaseTokens += 1;
      if (leaseTokens > 1) return `a run has one ${SANDBOX_LEASE_TOKEN_ENV}`;
      continue;
    }
    return `environment ${text.split("=")[0]} is not one a run may set`;
  }
  const cmd = body.Cmd;
  if (!Array.isArray(cmd) || cmd.length !== 3 || !cmd.every((a) => typeof a === "string" && !a.includes("\0"))) return "a run is an interpreter, its flag and the code";
  if (!Object.values(SANDBOX_RUNTIMES).some(([bin, flag]) => bin === cmd[0] && flag === cmd[1])) return "a run is python3 -c, node -e or bash -c, with the code as the argument, and nothing else";
  if (Buffer.byteLength(cmd[2]) > SANDBOX_MAX_CODE_BYTES) return `the code of a run is at most ${SANDBOX_MAX_CODE_BYTES} bytes`;
  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  if (host.Privileged) return "a privileged container is refused";
  const strayHost = unknownKey(host, SANDBOX_HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is refused: a run sets only ${[...SANDBOX_HOST_KEYS].join(", ")} (a privilege, a host namespace, a device, a port, a mount, a DNS override, a restart policy and the daemon's own masked or read-only path lists are not among them)`;
  if (host.AutoRemove !== false) return "AutoRemove is false: the service removes its own run";
  if (host.Init !== true) return "the container must run under an init process";
  if (JSON.stringify(host.CapDrop) !== JSON.stringify(["ALL"])) return "every Linux capability must be dropped";
  if (!Array.isArray(host.SecurityOpt) || host.SecurityOpt.length !== 1 || host.SecurityOpt[0] !== "no-new-privileges:true") return "a run has no-new-privileges and Docker's own seccomp profile, nothing else (not the agents' profile, which allows user namespaces)";
  if (host.ReadonlyRootfs !== true) return "the root filesystem must be read-only";
  const tmpfs = Object.entries(host.Tmpfs ?? {});
  if (tmpfs.length !== 1 || tmpfs[0][0] !== "/tmp" || tmpfs[0][1] !== SANDBOX_TMPFS_OPTIONS) return `a run's only tmpfs is /tmp, ${SANDBOX_TMPFS_OPTIONS}`;
  if (host.NetworkMode !== "none") return `a run has no network: NetworkMode ${JSON.stringify(host.NetworkMode)} is not "none"`;
  const log = host.LogConfig;
  const logSize = SANDBOX_LOG_SIZE.exec(String(log?.Config?.["max-size"] ?? ""));
  if (!objectOrNull(log) || unknownKey(log, new Set(["Type", "Config"])) || log.Type !== "json-file" || !objectOrNull(log.Config) || unknownKey(log.Config, new Set(["max-size", "max-file"])) || log.Config["max-file"] !== "1" || !logSize) return "a run's log is the json-file driver with a max-size and one file";
  if (Number(logSize[1]) * 1024 ** 2 > policy.caps.logBytes) return `a run's log is at most ${policy.caps.logBytes} bytes`;
  if (!Number.isFinite(host.PidsLimit) || host.PidsLimit <= 0 || host.PidsLimit > policy.caps.pids) return `a process limit of at most ${policy.caps.pids} is required`;
  if (!Number.isFinite(host.Memory) || host.Memory <= 0 || host.Memory > policy.caps.memory || host.MemorySwap !== host.Memory) return `a memory limit of at most ${policy.caps.memory} bytes, with no swap, is required`;
  if (!Number.isFinite(host.NanoCpus) || host.NanoCpus <= 0 || host.NanoCpus > policy.caps.nanoCpus) return `a CPU limit of at most ${policy.caps.nanoCpus / 1e9} CPUs is required`;
  const binds = sandboxBindProblem(policy, host.Binds);
  if (binds) return binds;
  // A token is for the lease socket, which lives in the person's egress directory: without that bind it would be a credential carried into a run for nothing.
  if (leaseTokens > 0 && !host.Binds.some((bind) => BIND.exec(String(bind))?.[2] === SANDBOX_EGRESS_DIR)) return `${SANDBOX_LEASE_TOKEN_ENV} is for a run that has ${SANDBOX_EGRESS_DIR}, where the lease socket is`;
  return null;
}

/** The verdict for one request under the sandbox policy: create (checked), the one list the service sweeps leftovers with, and the verbs a run makes on a container this guard saw created. */
export function decideSandbox(policy, { method, path, query = new URLSearchParams(), body }) {
  const no = (reason) => ({ allow: false, reason });
  try {
    decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const p = unversioned(path);
  let m;
  const runName = (name) => typeof name === "string" && name.startsWith(policy.prefix) && SANDBOX_ID.test(name.slice(policy.prefix.length));
  if ((method === "GET" || method === "HEAD") && p === "/_ping") return { allow: true };
  if (method === "GET" && p === "/version") return { allow: true };
  if (method === "GET" && (m = p.match(/^\/images\/(.+)\/json$/))) return policy.image && decodeURIComponent(m[1]) === policy.image ? { allow: true } : no("image is not the sandbox image");
  if (method === "GET" && p === "/containers/json") {
    // The leftovers of a run whose service died: the containers carrying the sandbox label, and no other list.
    let filters = null;
    try {
      filters = JSON.parse(query.get("filters") ?? "null");
    } catch {
      // not JSON: refused below
    }
    return JSON.stringify(filters) === JSON.stringify({ label: [`${policy.label}=true`] }) ? { allow: true } : no(`the one list a sandbox run's service may ask for is the containers labelled ${policy.label}=true`);
  }
  if (method === "POST" && p === "/containers/create") {
    const name = query.get("name");
    if (!runName(name)) return no(`container name ${JSON.stringify(name)} is not ${policy.prefix} and 12 hex digits`);
    const why = checkSandboxCreate(policy, name, body);
    return why ? no(why) : { allow: true };
  }
  if ((m = p.match(/^\/containers\/([^/]+)\/(json|logs|start|stop|kill|wait|attach|resize)$/)) || (m = p.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const name = policy.ids.get(ref) ?? ref;
    const verb = m[2];
    if (!runName(name)) return no(`container ${ref} is not one of this harness's`);
    if (method === "GET" && (verb === "json" || verb === "logs")) return { allow: true };
    if (method === "POST" && ["wait", "attach", "resize"].includes(verb)) return { allow: true };
    if (method === "POST" && ["start", "stop", "kill"].includes(verb)) return { allow: true, owns: { kind: "container", name: ref } };
    if (method === "DELETE" && verb === "") return { allow: true, owns: { kind: "container", name: ref } };
  }
  return no(`${method} ${p} is not a call the sandbox harness makes`);
}

// -- the backup's helpers -------------------------------------------------------------------
// "Back up now" in Settings reads the install's volumes and writes a copy into a directory of the owner's choosing. The service has no daemon of its own to do that with, so
// it asks this guard for throwaway containers of exactly two kinds (`src/install/backup/helper.mjs` is the one definition of both, and this guard imports it):
//   - a volume read: root with `DAC_READ_SEARCH` and nothing else, no network, a read-only root, one volume of this project (or this tenant's browser profile) mounted
//     READ-ONLY, and `tar` of it to stdout;
//   - a directory helper: uid 1000, no capability, no network, a read-only root, ONE bind of the directory the owner configured (read-write), and one of the fixed commands
//     of `TARGET_COMMANDS` (write, rename, discard, list and remove the copies this product names): never a shell command of the caller's choosing.
// From one image, the one the install runs for its services; named `vera-backup-<16 hex>` and labelled `com.vera.backup=true`, which the daemon is asked
// for before a verb changes one. A volume is never mounted read-write here: a restore is the owner's command line on the machine, with the daemon's own socket.
const BACKUP_CHECKED = new Set(["Image", "User", "Cmd", "Entrypoint", "Labels", "HostConfig", "NetworkingConfig", "AttachStdin", "AttachStdout", "AttachStderr", "OpenStdin", "StdinOnce"]);
const BACKUP_HOST_NONZERO = new Set(["NetworkMode", "RestartPolicy", "AutoRemove", "CapAdd", "CapDrop", "ReadonlyRootfs", "SecurityOpt", "Mounts"]);
const BACKUP_BROWSER_PROFILE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

/** The directory the owner configured for copies (the Settings service's record, mounted read-only into this guard), or the default one; `null` when it is one a copy may not go to. */
function configuredBackupDir({ record, defaultDir, keepOut }) {
  let dir = defaultDir || null;
  try {
    const data = JSON.parse(readFileSync(record, "utf8"));
    if (typeof data?.dir === "string" && data.dir !== "") dir = data.dir;
  } catch {
    // no record yet: the default directory
  }
  return dir && !badBackupDir(dir, { keepOut }) ? dir : null;
}

/** The reason a volume is not one a backup may read, or `null`: this project's own, or one of this tenant's browser profiles. */
function backupVolumeProblem(policy, name) {
  if (typeof name !== "string" || name === "") return "a volume read names no volume";
  if (policy.project.volume.test(name)) return null;
  if (owned(policy, name) && /--(profile|workspace)$/.test(name)) return null;
  return `volume ${JSON.stringify(name)} is neither this project's nor one of this tenant's browser profiles`;
}

/** One backup-helper container-create body against the two shapes above. @returns {string | null} */
export function checkBackupCreate(policy, body) {
  const b = policy.backup;
  if (!b) return "this guard was given no backup image: no backup container is started through it";
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const stray = unknownKey(body, TOP_KEYS);
  if (stray) return `field ${stray} is not spelt as one the backup sets`;
  for (const key of Object.keys(body)) if (!BACKUP_CHECKED.has(key) && !zero(body[key])) return `field ${key} must be empty`;
  if (body.Image !== b.image) return `image ${JSON.stringify(body.Image)} is not the install's services image ${b.image}`;
  const labels = body.Labels ?? {};
  if (Object.keys(labels).length !== 1 || labels[HELPER_LABEL] !== "true") return `a backup container carries the label ${HELPER_LABEL}=true and no other`;
  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  const strayHost = unknownKey(host, HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is not spelt as one the backup sets`;
  if (host.Privileged) return "a privileged container is refused";
  for (const key of Object.keys(host)) if (!BACKUP_HOST_NONZERO.has(key) && !hostZero(key, host[key])) return `host setting ${key} is refused (a bind, a device, a host namespace, a limit the backup does not set)`;
  if (!zero(body.NetworkingConfig ?? {})) return "a backup container is attached to no network";
  if (host.NetworkMode !== "none") return "a backup container has no network";
  if (host.AutoRemove !== true) return "a backup container removes itself when it ends";
  if (host.ReadonlyRootfs !== true) return "the root filesystem must be read-only";
  if (JSON.stringify(host.CapDrop) !== JSON.stringify(["ALL"])) return "every Linux capability must be dropped";
  if (JSON.stringify(host.SecurityOpt) !== JSON.stringify(["no-new-privileges:true"])) return "the container must run with no-new-privileges and no other security option";
  if (host.RestartPolicy && !["", "no"].includes(host.RestartPolicy.Name ?? "")) return "a restart policy is refused";
  const stdin = body.OpenStdin === true;
  if (body.AttachStdin !== stdin || body.StdinOnce !== stdin) return "stdin is attached or not, all three ways";
  const mounts = host.Mounts;
  if (!Array.isArray(mounts) || mounts.length !== 1 || !objectOrNull(mounts[0])) return "a backup container has exactly one mount";
  const mount = mounts[0];
  const strayMount = unknownKey(mount, new Set(["Type", "Source", "Target", "ReadOnly"]));
  if (strayMount) return `mount field ${strayMount} is not one the backup sets`;

  const entry = JSON.stringify(body.Entrypoint);
  if (entry === '["tar"]') {
    if (body.User !== "0") return "a volume read runs as root, the only user that can read every file of a volume";
    if (stdin) return "a volume read takes no input";
    if (JSON.stringify(body.Cmd) !== JSON.stringify(VOLUME_READ)) return "a volume read runs the one tar command of the backup";
    const caps = host.CapAdd ?? [];
    if (caps.length !== 1 || !["DAC_READ_SEARCH", "CAP_DAC_READ_SEARCH"].includes(caps[0])) return "a volume read adds DAC_READ_SEARCH and no other capability";
    if (mount.Type !== "volume" || mount.Target !== VOLUME_AT) return `a volume read mounts one volume at ${VOLUME_AT}`;
    if (mount.ReadOnly !== true) return "a volume is mounted read-only: only a restore from the command line writes one";
    return backupVolumeProblem(policy, mount.Source);
  }
  if (entry === '["sh"]') {
    if (body.User !== "1000:1000") return "a directory helper runs as 1000:1000";
    if (!zero(host.CapAdd ?? [])) return "a directory helper adds no capability";
    const cmd = body.Cmd;
    if (!Array.isArray(cmd) || cmd.length < 3 || cmd[0] !== "-c" || cmd[2] !== "sh" || cmd.some((c) => typeof c !== "string")) return "a directory helper runs one of the backup's fixed commands";
    if (targetCommandOf(cmd[1], cmd.slice(3), { stdin }) === null) return "a directory helper runs one of the backup's fixed commands (write, rename, discard, list, remove or probe a copy), not a command of the caller's";
    const dir = b.dir();
    if (dir === null) return "the backup directory is not one a copy may go to";
    if (mount.Type !== "bind" || mount.Target !== TARGET_AT) return `a directory helper mounts the backup directory at ${TARGET_AT}`;
    if (mount.ReadOnly) return "the backup directory is the one read-write mount";
    if (mount.Source !== dir) return "the one bind is the backup directory the owner configured, and nothing else";
    return null;
  }
  return "a backup container runs tar (a volume read) or sh (a fixed command on the backup directory), nothing else";
}

/** The verdict for the backup's own calls (`claimed`: a request that names an `vera-backup-...` container is this policy's to explain, not the project's). */
function decideBackup(policy, { method, path, query = new URLSearchParams(), body }) {
  let claimed = false;
  const no = (reason) => ({ allow: false, reason, claimed });
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const p = unversioned(path);
  const named = p === "/containers/create" ? query.get("name") : unversioned(decoded).match(/^\/containers\/([^/]+)/)?.[1];
  const resolved = policy.ids.get(named) ?? named;
  claimed = typeof resolved === "string" && resolved.replace(/^[0-9a-f]{12}_/, "").startsWith(HELPER_PREFIX);
  const b = policy.backup;
  let m;

  // The running browsers of this tenant, by the harness's labels (`runningWithLabels`): which of them hold a profile that is about to be read.
  if (method === "GET" && p === "/containers/json") {
    const wanted = labelFilters(query);
    const tenantLabel = `${TENANT_LABEL}=${policy.tenantId}`;
    const known = (w) => w === `${OWNER_LABEL}=true` || w === tenantLabel || (w.startsWith(`${PROFILE_LABEL}=`) && BACKUP_BROWSER_PROFILE.test(w.slice(PROFILE_LABEL.length + 1)));
    if ([...query.keys()].some((k) => k !== "filters") || !wanted.includes(tenantLabel) || !wanted.every(known)) return no("a container list is filtered to this project's label, or to this tenant's browsers");
    return { allow: true };
  }
  if (!b) return no("this guard was given no backup image: no backup container is started through it");
  if (method === "POST" && p === "/containers/create") {
    const name = query.get("name");
    if (typeof name !== "string" || !HELPER_NAME.test(name)) return no(`container name ${JSON.stringify(name)} is not a backup's (${HELPER_PREFIX}<16 hex>)`);
    const why = checkBackupCreate(policy, body);
    return why ? no(why) : { allow: true };
  }
  if ((m = p.match(/^\/containers\/([^/]+)\/(json|logs|start|stop|kill|wait|attach)$/)) || (m = p.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const verb = m[2];
    if (!HELPER_NAME.test(policy.ids.get(ref) ?? ref)) return no(`container ${ref} is not a backup's`);
    const owns = { kind: "container", name: ref, label: [HELPER_LABEL, "true"], mutating: true };
    if (method === "GET" && (verb === "json" || verb === "logs")) return { allow: true, owns };
    if (method === "POST" && ["wait", "attach", "start", "stop", "kill"].includes(verb)) return { allow: true, owns };
    if (method === "DELETE" && verb === "") return { allow: true, owns };
  }
  return no(`${method} ${p} is not a call the backup makes`);
}

// -- the updater ----------------------------------------------------------------------------
// "Update now" in Settings starts ONE kind of container through this guard: the updater, a throwaway container of the services image that runs `veractl update` or
// `veractl rollback` for the install (`src/install/update/helper.mjs` is the one definition of its shape, and this guard imports it). It mounts the install's root and
// the daemon's own socket: the one place this guard hands a container the socket, so the create is pinned to the letter there (`updaterCreateProblem`). Once made, it is
// started, waited on, inspected, read for its logs and removed; never exec'd into, stopped or killed from here: an update is not interrupted from the service it replaces,
// the updater ends itself.

/** The verdict for the updater's own calls (`claimed`: a request that names an `vera-update-...` container is this policy's to explain, not the project's). */
function decideUpdate(policy, { method, path, query = new URLSearchParams(), body }) {
  let claimed = false;
  const no = (reason) => ({ allow: false, reason, claimed });
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const p = unversioned(path);
  const named = p === "/containers/create" ? query.get("name") : unversioned(decoded).match(/^\/containers\/([^/]+)/)?.[1];
  const resolved = policy.ids.get(named) ?? named;
  claimed = typeof resolved === "string" && resolved.replace(/^[0-9a-f]{12}_/, "").startsWith(UPDATER_PREFIX);
  if (!claimed) return no("not an updater's call");
  const u = policy.update;
  if (!u) return no(updaterWhy("this guard was given no update image: no updater container is started through it"));
  let m;
  if (method === "POST" && p === "/containers/create") {
    const name = query.get("name");
    if (typeof name !== "string" || !UPDATER_NAME.test(name)) return no(updaterWhy(`container name ${JSON.stringify(name)} is not an updater's (${UPDATER_PREFIX}<16 hex>)`));
    const folded = objectOrNull(body) ? foldCollision(body) : null;
    if (folded) return no(updaterWhy(folded));
    const stray = objectOrNull(body) ? (unknownKey(body, TOP_KEYS) ?? (objectOrNull(body.HostConfig) ? unknownKey(body.HostConfig, HOST_KEYS) : null)) : null;
    if (stray) return no(updaterWhy(`field ${stray} is not spelt as one the updater sets`));
    const why = updaterCreateProblem({ body, image: u.image, root: u.root, tenant: policy.tenantId });
    return why ? no(why) : { allow: true };
  }
  if ((m = p.match(/^\/containers\/([^/]+)\/(json|logs|start|wait|stop|kill|restart|pause|unpause|update|rename|exec|attach|resize|top|archive)$/)) || (m = p.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const verb = m[2];
    if (!UPDATER_NAME.test(policy.ids.get(ref) ?? ref)) return no(`container ${ref} is not an updater's`);
    const owns = { kind: "container", name: ref, label: [UPDATER_LABEL, "true"], mutating: true };
    if (method === "GET" && (verb === "json" || verb === "logs")) return { allow: true, owns };
    if (method === "POST" && (verb === "start" || verb === "wait")) return { allow: true, owns };
    if (method === "DELETE" && verb === "") return { allow: true, owns };
    if (verb === "exec") return no("an updater container is never exec'd into");
    if (verb === "stop" || verb === "kill") return no("an update is not interrupted from the Settings service: the updater stops itself");
  }
  return no(`${method} ${p} is not a call an updater makes (an updater container is created, started, waited on, inspected, read for its logs and removed)`);
}

// -- the settings policy ------------------------------------------------------------------------------
// What the Settings service (`src/services/settings`) asks the daemon for. It asks two kinds of thing. In process, the container
// browser harness's own calls (a made profile's volumes, its containers' start and stop for a cookie import): those are the browser
// policy above, unchanged. And through the `docker compose` CLI, the administration of the install's own project (`up -d`, `restart`,
// `stop`, `rm`, `ps`, `exec`): those are judged here. A compose project is made of containers whose shapes the product's own compose
// file decides, so the policy cannot be one fixed shape. It is what a container of this project may not be: a name outside the
// project's, an image the install does not run, a privilege, a host namespace, a device, a bind outside the install's own directories,
// the daemon's socket (the guards, and only the guards, run with it, and only as the guard's own command), and a verb on a
// container, network or volume the project did not label. The one container it will not touch is the settings guard itself: it is
// recreated by the installer, never by the service it confines.
const PROJECT_LABEL = "com.docker.compose.project";
const DOCKER_SOCK = "/var/run/docker.sock";
const GUARD_CMD = JSON.stringify(["node", "src/install/docker-guard.mjs"]);
const HEX64 = /^[0-9a-f]{64}$/;
const BARE_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{12})$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A host setting of a project container that may carry a value; every other key must hold the zero the CLI sends, or is checked by name below.
const PROJECT_HOST_NONZERO = new Set(["Init", "CapDrop", "CapAdd", "SecurityOpt", "ReadonlyRootfs", "Tmpfs", "PidsLimit", "Memory", "MemorySwap", "MemoryReservation", "ShmSize", "NanoCpus", "CpuShares", "CpuPeriod", "CpuQuota", "RestartPolicy", "Dns", "DnsOptions", "DnsSearch", "ExtraHosts", "GroupAdd", "PortBindings", "PublishAllPorts", "LogConfig", "Ulimits", "Annotations", "ConsoleSize", "AutoRemove", "OomScoreAdj", "CgroupnsMode", "ContainerIDFile", "PidMode", "IpcMode", "NetworkMode", "Binds", "Mounts", "CpusetCpus", "CpusetMems"]);
// The most an exec start's body may carry: `{"Detach":false,"Tty":false}` and a console size.
const EXEC_START_BODY_MAX = 1024;
// How long a client may take to send it: a connection that has sent its upgrade headers is no longer under the server's own request timeout, so a stalled body would hold the socket for good.
const EXEC_START_BODY_MS = 10_000;
const EXEC_KEYS = new Set(["AttachStdin", "AttachStdout", "AttachStderr", "Tty", "Cmd", "Env", "WorkingDir", "User", "Privileged", "DetachKeys", "ConsoleSize"]);

/**
 * The settings policy (`DOCKER_GUARD_MODE=settings`): the browser policy of the tenant plus the administration of its compose project.
 *
 * @param {Parameters<typeof policyFromTenant>[0]} tenant
 * @param {{ project?: string, images?: string[], imageRepos?: string[], bindRoots?: string[], guards?: string[], self?: string }} [options]
 *   `images` are exact references (a pinned digest, a local tag); `imageRepos` are repositories whose tag may move (the head's overlay image is retagged by a rebuild).
 */
export function settingsPolicyFromTenant(tenant, { project = "vera", images = [], imageRepos = [], bindRoots = [], guards = ["vera-docker-guard", "vera-docker-guard-agents", "vera-docker-guard-sandbox", "vera-docker-guard-monitor", "vera-docker-guard-lazy"], self = "vera-docker-guard-settings", backupImage, backupRecord, backupDefaultDir, backupKeepOut = [], updateImage, updateRoot } = {}) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error(`docker-guard: ${JSON.stringify(project)} is not a compose project name`);
  const roots = bindRoots.filter((r) => typeof r === "string" && isAbsolute(r)).map((r) => normalize(r).replace(/\/+$/, "")).filter((r) => r !== "" && r !== "/");
  return {
    // An installation with no browser (the minimal and standard presets) has no `containerBrowser` block: the browser part of this policy is then empty (no voice, no port of
    // a voice) and the rest, the project's administration, is what the guard is for.
    ...policyFromTenant(tenant.containerBrowser ? tenant : { ...tenant, containerBrowser: { voices: {} } }),
    kind: "settings",
    execs: new Set(),
    // The backup's throwaway containers: the one image, and the one directory the owner configured for copies (read from the Settings service's record at each call).
    backup: backupImage ? { image: backupImage, dir: () => configuredBackupDir({ record: backupRecord ?? "", defaultDir: backupDefaultDir, keepOut: backupKeepOut }) } : null,
    // The updater, the one container that holds the daemon's socket: the services image and the install's root it is created with (the tenant is this guard's own).
    update: updateImage ? { image: updateImage, root: updateRoot ?? "" } : null,
    project: {
      name: project,
      images: new Set(images.filter(Boolean)),
      repos: new Set(imageRepos.filter(Boolean)),
      roots,
      guards: new Set(guards),
      self,
      container: new RegExp(`^(?:[0-9a-f]{12}_)?(?:vera-[a-z0-9][a-z0-9-]*|${escapeRe(project)}-[a-z0-9][a-z0-9-]*-[0-9]+)$`),
      network: new RegExp(`^(?:${escapeRe(project)}_[a-z0-9][a-z0-9_.-]*|vera-[a-z0-9][a-z0-9-]*)$`),
      volume: new RegExp(`^${escapeRe(project)}_[a-z0-9][a-z0-9_.-]*$`),
    },
  };
}

/** The reason an image reference is not one this install runs, or `null`. */
function projectImageProblem(policy, given) {
  if (typeof given !== "string" || given === "") return "the container names no image";
  // The engine's own spelling of a Docker Hub reference (`docker.io/library/mongo:8`) is the one a pull names; the compose file spells it short.
  const ref = given.replace(/^(?:index\.)?docker\.io\//, "").replace(/^library\//, "");
  if (policy.project.images.has(ref) || policy.project.images.has(given)) return null;
  const repo = ref.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
  if (!ref.includes("@") && policy.project.repos.has(repo)) return null;
  return `image ${JSON.stringify(ref)} is not one this install runs`;
}

/** The reason a mount source is refused for a project container, or `null`. A leading `/` is a host path; anything else is a named volume. */
function projectSourceProblem(policy, source, isGuard) {
  const p = policy.project;
  if (source === DOCKER_SOCK) return isGuard ? null : "the daemon's socket is mounted by the guards and by no other container";
  if (typeof source !== "string" || source === "") return "a mount names no source";
  if (source.startsWith("/")) {
    if (source.split("/").includes("..") || normalize(source).replace(/\/+$/, "") !== source.replace(/\/+$/, "")) return `mount source ${source} is not a clean absolute path`;
    if (!p.roots.some((root) => source === root || source.startsWith(`${root}/`))) return `mount source ${source} is outside the install's own directories`;
    return null;
  }
  return p.volume.test(source) ? null : `volume ${source} is not one of this project's`;
}

/** One compose container-create body against what a container of this project may be. @returns {string | null} */
export function checkProjectCreate(policy, name, body) {
  const p = policy.project;
  if (!objectOrNull(body)) return "the create body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const stray = unknownKey(body, TOP_KEYS);
  if (stray) return `field ${stray} is not one compose sets`;
  const bare = name.replace(/^[0-9a-f]{12}_/, "");
  if (bare === p.self) return `${p.self} is recreated by the installer, not by the service it confines`;
  const isGuard = p.guards.has(bare);
  const imageWhy = projectImageProblem(policy, body.Image);
  if (imageWhy) return imageWhy;
  if ((body.Labels ?? {})[PROJECT_LABEL] !== p.name) return `the container is not labelled ${PROJECT_LABEL}=${p.name}`;
  if (isGuard) {
    if (JSON.stringify(body.Cmd) !== GUARD_CMD || !zero(body.Entrypoint)) return "a guard container runs the guard and nothing else";
  }
  const host = body.HostConfig ?? {};
  if (!objectOrNull(host)) return "HostConfig is not an object";
  const strayHost = unknownKey(host, HOST_KEYS);
  if (strayHost) return `host setting ${strayHost} is not one compose sets`;
  if (host.Privileged) return "a privileged container is refused";
  for (const key of Object.keys(host)) if (!PROJECT_HOST_NONZERO.has(key) && !hostZero(key, host[key])) return `host setting ${key} is refused (privilege, a host namespace or a host device)`;
  if (!["", undefined, null].includes(host.PidMode) && !/^container:[0-9a-f]{64}$/.test(host.PidMode)) return `pid mode ${JSON.stringify(host.PidMode)} is refused: a container may share another container's, never the host's`;
  if (!["", "private", "shareable", "none", undefined, null].includes(host.IpcMode)) return `ipc mode ${JSON.stringify(host.IpcMode)} is refused`;
  // The one capability a project container may add is the one a Caddy needs to bind: compose 5.6 sends it as the daemon spells it, `CAP_NET_BIND_SERVICE` (`HostConfig.CapAdd` of a created container), where compose 5.1 sent the short name.
  for (const cap of host.CapAdd ?? []) if (!["NET_BIND_SERVICE", "CAP_NET_BIND_SERVICE"].includes(cap)) return `capability ${cap} is refused`;
  for (const opt of host.SecurityOpt ?? []) if (!/^no-new-privileges(:true)?$/.test(opt)) return `security option ${opt} is refused`;
  const net = host.NetworkMode;
  if (!["", "host", "default", "bridge", "none", undefined, null].includes(net) && !p.network.test(net)) return `network ${JSON.stringify(net)} is not one of this project's`;
  const log = host.LogConfig;
  if (log !== undefined && log !== null && (!objectOrNull(log) || !["", "json-file", "local"].includes(log.Type ?? "") || !zero(log.Config ?? {}))) return "a log driver other than json-file or local, or with options, is refused";
  for (const bind of host.Binds ?? []) {
    const [source, target, mode, extra] = String(bind).split(":");
    if (extra !== undefined || !target || (mode && !/^(ro|rw|z|Z|[a-z,]+)$/.test(mode))) return `bind ${bind} is not src:dst[:options]`;
    const why = projectSourceProblem(policy, source, isGuard);
    if (why) return why;
  }
  for (const m of host.Mounts ?? []) {
    if (!objectOrNull(m)) return "a mount is not an object";
    if (m.Type === "tmpfs") continue;
    if (m.Type === "bind") {
      const why = projectSourceProblem(policy, m.Source, isGuard);
      if (why) return why;
    } else if (m.Type === "volume") {
      if (m.Source) {
        const why = projectSourceProblem(policy, m.Source, false);
        if (why) return why;
      }
      if (!zero(m.VolumeOptions?.DriverConfig ?? {})) return "a volume driver option is refused: it can bind a host path";
    } else return `mount type ${JSON.stringify(m.Type)} is refused`;
  }
  return null;
}

/** The filters of a list call, as the list of labels they require. */
function labelFilters(query) {
  try {
    const label = JSON.parse(query.get("filters") ?? "{}").label;
    return Array.isArray(label) ? label : objectOrNull(label) ? Object.keys(label).filter((k) => label[k]) : [];
  } catch {
    return [];
  }
}

/** The verdict for the project half of a settings request. */
export function decideProject(policy, { method, path, query = new URLSearchParams(), body }) {
  const no = (reason) => ({ allow: false, reason });
  const p = policy.project;
  const scope = [PROJECT_LABEL, p.name];
  const own = (kind, name, mutating) => ({ allow: true, owns: { kind, name, label: scope, mutating } });
  const scoped = () => labelFilters(query).includes(scope.join("="));
  const refOk = (ref, re) => HEX64.test(ref) || /^[0-9a-f]{12}$/.test(ref) || re.test(ref);
  try {
    decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const pth = unversioned(path);
  let m;
  if ((method === "GET" || method === "HEAD") && pth === "/_ping") return { allow: true };
  if (method === "GET" && (pth === "/version" || pth === "/info")) return { allow: true };
  if (method === "GET" && pth === "/events") return scoped() ? { allow: true } : no("events are served for this project's own objects only");

  if (method === "GET" && (m = pth.match(/^\/images\/(.+)\/json$/))) {
    const ref = decodeURIComponent(m[1]);
    return /^(sha256:)?[0-9a-f]{12,64}$/.test(ref) || !projectImageProblem(policy, ref) ? { allow: true } : no(projectImageProblem(policy, ref));
  }
  if (method === "POST" && pth === "/images/create") {
    const from = query.get("fromImage");
    const tag = query.get("tag");
    const ref = tag ? (tag.startsWith("sha256:") ? `${from}@${tag}` : `${from}:${tag}`) : from;
    return projectImageProblem(policy, ref) ? no(`pull: ${projectImageProblem(policy, ref)}`) : { allow: true };
  }

  if (method === "GET" && pth === "/containers/json") return scoped() ? { allow: true } : no("a container list must be filtered to this project's label");
  if (method === "POST" && pth === "/containers/create") {
    const name = query.get("name");
    if (typeof name !== "string" || !p.container.test(name)) return no(`container name ${JSON.stringify(name)} is not one of this project's`);
    const why = checkProjectCreate(policy, name, body);
    return why ? no(why) : { allow: true };
  }
  if ((m = pth.match(/^\/containers\/([^/]+)\/(json|logs|top|start|stop|restart|kill|wait|rename|exec)$/)) || (m = pth.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const verb = m[2];
    const name = containerName(policy, ref);
    // A bare id is judged by the name the daemon gave it (the server resolves it into `policy.ids` before judging), never by its shape: an id nobody resolved is refused.
    if (BARE_ID.test(ref) && !policy.ids.has(ref)) return no(`container ${ref} is a bare id the guard could not resolve to a name at the daemon`);
    if (!p.container.test(name)) return no(`container ${ref} is not one of this project's`);
    if (method === "GET" && ["json", "logs", "top"].includes(verb)) return own("container", ref, false);
    if (method === "POST" && verb === "wait") return own("container", ref, false);
    if (method === "POST" && verb === "rename") return p.container.test(query.get("name") ?? "") ? own("container", ref, true) : no(`container name ${JSON.stringify(query.get("name"))} is not one of this project's`);
    if (method === "POST" && verb === "exec") {
      const shape = checkShape(body, { allowed: [...EXEC_KEYS], nonzero: ["AttachStdin", "AttachStdout", "AttachStderr", "Cmd", "Env", "WorkingDir", "User", "ConsoleSize", "DetachKeys"] });
      return shape ? no(`exec: ${shape}`) : { ...own("container", ref, true), execFor: name };
    }
    if (method === "POST" && ["start", "stop", "restart", "kill"].includes(verb)) return own("container", ref, true);
    if (method === "DELETE" && verb === "") return own("container", ref, true);
    return no(`${method} ${pth} is not a call the settings service makes`);
  }
  if ((m = pth.match(/^\/exec\/([0-9a-f]{64})\/(start|json|resize)$/))) {
    if (!policy.execs.has(m[1])) return no("an exec this guard did not see created is not this project's");
    if (m[2] === "start" && method === "POST") {
      const shape = checkShape(body ?? {}, { allowed: ["Detach", "Tty", "ConsoleSize"], nonzero: ["Detach", "Tty", "ConsoleSize"] });
      return shape ? no(`exec start: ${shape}`) : { allow: true };
    }
    if ((m[2] === "json" && method === "GET") || (m[2] === "resize" && method === "POST")) return { allow: true };
  }

  if (method === "GET" && pth === "/networks") return scoped() ? { allow: true } : no("a network list must be filtered to this project's label");
  if ((m = pth.match(/^\/networks\/([^/]+)$/)) && (method === "GET" || method === "DELETE")) {
    const ref = decodeURIComponent(m[1]);
    if (!refOk(ref, p.network)) return no(`network ${ref} is not one of this project's`);
    return method === "GET" ? own("network", ref, false) : own("network", ref, true);
  }
  if (method === "POST" && pth === "/networks/create") {
    const shape = checkShape(body, { allowed: ["Name", "Driver", "Scope", "EnableIPv6", "IPAM", "Internal", "Attachable", "Ingress", "ConfigOnly", "ConfigFrom", "Options", "Labels", "CheckDuplicate"], nonzero: ["Name", "Driver", "Internal", "Labels", "CheckDuplicate", "IPAM", "EnableIPv6", "Attachable"] });
    if (shape) return no(`network create: ${shape}`);
    if (!p.network.test(body.Name ?? "")) return no(`network name ${JSON.stringify(body.Name)} is not one of this project's`);
    if (body.Labels?.[PROJECT_LABEL] !== p.name) return no(`the network is not labelled ${PROJECT_LABEL}=${p.name}`);
    if (body.Driver && body.Driver !== "bridge") return no("only the bridge network driver");
    if (!zero(body.Options ?? {})) return no("network driver options are refused");
    return { allow: true };
  }
  if (method === "POST" && (m = pth.match(/^\/networks\/([^/]+)\/(connect|disconnect)$/))) {
    const network = decodeURIComponent(m[1]);
    const shape = checkShape(body, { allowed: ["Container", "EndpointConfig", "Force"], nonzero: ["Container", "EndpointConfig", "Force"] });
    if (shape) return no(`network ${m[2]}: ${shape}`);
    if (!refOk(network, p.network) || typeof body.Container !== "string") return no("only this project's own container may join or leave this project's own network");
    return { ...own("container", body.Container, true), also: { kind: "network", name: network, label: scope } };
  }

  if (method === "GET" && pth === "/volumes") return scoped() ? { allow: true } : no("a volume list must be filtered to this project's label");
  if ((m = pth.match(/^\/volumes\/([^/]+)$/)) && (method === "GET" || method === "DELETE")) {
    const name = decodeURIComponent(m[1]);
    return p.volume.test(name) ? own("volume", name, method === "DELETE") : no(`volume ${name} is not one of this project's`);
  }
  if (method === "POST" && pth === "/volumes/create") {
    const shape = checkShape(body, { allowed: ["Name", "Labels", "Driver", "DriverOpts"], nonzero: ["Name", "Labels", "Driver"] });
    if (shape) return no(`volume create: ${shape}`);
    if (!p.volume.test(body.Name ?? "")) return no(`volume name ${JSON.stringify(body.Name)} is not one of this project's`);
    if (body.Labels?.[PROJECT_LABEL] !== p.name) return no(`the volume is not labelled ${PROJECT_LABEL}=${p.name}`);
    if (body.Driver && body.Driver !== "local") return no("only the local volume driver");
    if (!zero(body.DriverOpts)) return no("volume driver options are refused: they can bind a host path");
    return { allow: true };
  }
  return no(`${method} ${pth} is not a call the settings service makes`);
}

/**
 * The monitor policy (`DOCKER_GUARD_MODE=monitor`): what the installation's own check asks the daemon for, and nothing else. It reads one list, the containers of
 * the compose project with their state and health, so a service that stopped is seen; it creates, starts, stops, execs and reads no log.
 *
 * @param {{ id: string }} tenant
 * @param {{ project?: string }} [options]
 */
export function monitorPolicyFromTenant(tenant, { project = "vera" } = {}) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error(`docker-guard: ${JSON.stringify(project)} is not a compose project name`);
  return { kind: "monitor", tenantId: tenant.id, project: { name: project }, prefix: project, image: "(none: read only)", ids: new Map() };
}

/** The verdict for the monitor policy: the daemon's ping, and the list of this project's containers. */
export function decideMonitor(policy, { method, path, query = new URLSearchParams() }) {
  const no = (reason) => ({ allow: false, reason });
  let pth;
  try {
    pth = unversioned(decodeURIComponent(path));
  } catch {
    return no("the path has a malformed percent-escape");
  }
  if ((method === "GET" || method === "HEAD") && pth === "/_ping") return { allow: true };
  if (method === "GET" && pth === "/containers/json") return labelFilters(query).includes(`${PROJECT_LABEL}=${policy.project.name}`) ? { allow: true } : no("a container list must be filtered to this project's label");
  return no(`${method} ${pth} is not a call the installation's check makes`);
}

/**
 * The lazy policy (`DOCKER_GUARD_MODE=lazy`): what the activator asks the daemon for, and nothing else. It may read the state of, start and stop exactly the named containers (the services that
 * start on request and what they need, `src/install/lazy-services.mjs`); it creates nothing, removes nothing, execs nothing, reads no log and names no other container, by name or by id.
 *
 * @param {{ containers: string[], project?: string }} options
 */
export function lazyPolicy({ containers, project = "vera" }) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error(`docker-guard: ${JSON.stringify(project)} is not a compose project name`);
  if (!Array.isArray(containers) || containers.length === 0) throw new Error("docker-guard: the lazy mode needs the names of the containers it may start and stop (DOCKER_GUARD_LAZY_CONTAINERS)");
  for (const name of containers) if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error(`docker-guard: ${JSON.stringify(name)} is not a container name`);
  return { kind: "lazy", tenantId: "(none)", project: { name: project }, prefix: project, image: "(none: no container is created)", containers: new Set(containers), ids: new Map() };
}

/** The longest a stop may wait for a container before the daemon kills it, in seconds. */
const LAZY_STOP_MAX_SECONDS = 60;

/**
 * The verdict for the lazy policy: the daemon's ping, and for each named container its state (`GET /containers/<name>/json`), `POST /containers/<name>/start` and `POST /containers/<name>/stop`
 * (with, at most, the seconds the container is given). A body or any other query is refused: the daemon would read a start's body as a host configuration on an old API.
 */
export function decideLazy(policy, { method, path, query = new URLSearchParams(), body, bodyBytes = 0 }) {
  const no = (reason) => ({ allow: false, reason });
  let pth;
  try {
    pth = unversioned(decodeURIComponent(path));
  } catch {
    return no("the path has a malformed percent-escape");
  }
  if ((method === "GET" || method === "HEAD") && pth === "/_ping") return { allow: true };
  const m = pth.match(/^\/containers\/([^/]+)\/(json|start|stop)$/);
  if (!m) return no(`${method} ${pth} is not a call the activator makes`);
  const [, name, verb] = m;
  if (!policy.containers.has(name)) return no(`container ${name} is not one that starts on request`);
  if (body !== undefined || bodyBytes > 0) return no(`${verb} takes no body`);
  const wanted = verb === "json" ? "GET" : "POST";
  if (method !== wanted) return no(`${verb} is a ${wanted} call, not ${method}`);
  const keys = [...query.keys()];
  if (verb !== "stop") return keys.length === 0 ? { allow: true } : no(`${verb} takes no query`);
  if (keys.some((key) => key !== "t") || query.getAll("t").length > 1) return no("a stop takes only the seconds the container is given (t)");
  const seconds = query.get("t");
  if (seconds !== null && !(/^\d{1,2}$/.test(seconds) && Number(seconds) <= LAZY_STOP_MAX_SECONDS)) return no(`t is a whole number of seconds, at most ${LAZY_STOP_MAX_SECONDS}`);
  return { allow: true };
}

/**
 * The profile a browser object's name carries (`<prefix><profile>` and its `--egress`, `--net`, `--profile` and `--workspace` siblings), or `null` for a name that is not
 * under this tenant's prefix.
 */
const profileOfObject = (policy, name) => (typeof name === "string" && name.startsWith(policy.prefix) ? name.slice(policy.prefix.length).replace(/--(egress|net|profile|workspace)$/, "") : null);

/**
 * Settings removes a profile it made (its containers, network and both volumes), so a DELETE of a browser object is allowed, and only for a profile that is
 * not a voice of the tenant file: those are the operator's, and the one door that reaches them is the CLI's own guard (`DOCKER_GUARD_MODE=browser`). `null` when the call is
 * not a delete of a voice's object.
 */
function voiceDeleteProblem(policy, { method, path }) {
  if (method !== "DELETE") return null;
  let m;
  try {
    m = unversioned(path).match(/^\/(containers|volumes|networks)\/([^/]+)$/);
    if (!m) return null;
    const ref = decodeURIComponent(m[2]);
    const name = m[1] === "containers" ? containerName(policy, ref) : ref;
    const profile = profileOfObject(policy, name);
    return profile !== null && policy.voices.includes(profile) ? `${name} belongs to the profile ${profile}, which the tenant file names: the operator removes it, not Settings` : null;
  } catch {
    return null;
  }
}

/** The verdict for one settings request: the browser harness's own calls first, then the backup's, the updater's and the project's. */
export function decideSettings(policy, req) {
  const voiceDelete = voiceDeleteProblem(policy, req);
  if (voiceDelete) return { allow: false, reason: voiceDelete };
  const browser = decideBrowser(policy, req);
  if (browser.allow) return browser;
  const backup = decideBackup(policy, req);
  if (backup.allow) return backup;
  if (backup.claimed) return { allow: false, reason: backup.reason };
  const update = decideUpdate(policy, req);
  if (update.allow) return update;
  if (update.claimed) return { allow: false, reason: update.reason };
  const project = decideProject(policy, req);
  return project.allow ? project : { allow: false, reason: project.reason === browser.reason ? project.reason : `${project.reason} (and as a browser call: ${browser.reason})` };
}

/** A small body: an object whose keys are all in `allowed`, spelt exactly, none equal to another once case-folded, and holding a non-zero value only under `nonzero`. */
function checkShape(body, { allowed, nonzero }) {
  if (!objectOrNull(body)) return "the body is not an object";
  const folded = foldCollision(body);
  if (folded) return folded;
  const list = new Set(allowed);
  const stray = unknownKey(body, list);
  if (stray) return `field ${stray} is not one the browser harness sets`;
  for (const [key, value] of Object.entries(body)) if (!nonzero.includes(key) && !zero(value)) return `field ${key} must be empty`;
  return null;
}

/**
 * The verdict for one request.
 *
 * @param {ReturnType<typeof policyFromTenant>} policy
 * @param {{ method: string, path: string, query?: URLSearchParams, body?: any }} req
 * @returns {{ allow: true, owns?: { kind: "container" | "network" | "volume", name: string } } | { allow: false, reason: string }}
 */
export function decide(policy, req) {
  if (policy.kind === "agents") return decideAgents(policy, req);
  if (policy.kind === "sandbox") return decideSandbox(policy, req);
  if (policy.kind === "settings") return decideSettings(policy, req);
  if (policy.kind === "monitor") return decideMonitor(policy, req);
  if (policy.kind === "lazy") return decideLazy(policy, req);
  return decideBrowser(policy, req);
}

/** The browser harness's own calls: the policy of `DOCKER_GUARD_MODE=browser`, and the first half of the settings one. */
export function decideBrowser(policy, { method, path, query = new URLSearchParams(), body }) {
  const no = (reason) => ({ allow: false, reason });
  // A path that does not decode is a refusal, not a crash: every decodeURIComponent below sees only paths that did.
  try {
    decodeURIComponent(path);
  } catch {
    return no("the path has a malformed percent-escape");
  }
  const p = unversioned(path);
  let m;
  if ((method === "GET" || method === "HEAD") && p === "/_ping") return { allow: true };
  if (method === "GET" && p === "/version") return { allow: true };
  if (method === "GET" && (m = p.match(/^\/images\/(.+)\/json$/))) return decodeURIComponent(m[1]) === policy.image ? { allow: true } : no(`image ${decodeURIComponent(m[1])} is not the browser image`);

  if (method === "POST" && p === "/containers/create") {
    const name = query.get("name");
    if (!owned(policy, name)) return no(`container name ${JSON.stringify(name)} is not under this harness's prefix ${policy.prefix}`);
    const why = checkCreateBody(policy, name, body);
    return why ? no(why) : { allow: true };
  }

  if ((m = p.match(/^\/containers\/([^/]+)\/(json|logs|start|stop|wait|kill)$/)) || (m = p.match(/^\/containers\/([^/]+)()$/))) {
    const ref = decodeURIComponent(m[1]);
    const name = containerName(policy, ref);
    const verb = m[2];
    if (!owned(policy, name)) return no(`container ${ref} is not one of this harness's`);
    if (method === "GET" && (verb === "json" || verb === "logs")) return { allow: true };
    if (method === "POST" && verb === "wait") return { allow: true };
    if (method === "POST" && (verb === "start" || verb === "stop" || verb === "kill")) return { allow: true, owns: { kind: "container", name: ref } };
    if (method === "DELETE" && verb === "") return { allow: true, owns: { kind: "container", name: ref } };
    return no(`${method} ${p} is not a call the browser harness makes`);
  }

  if ((m = p.match(/^\/volumes\/([^/]+)$/)) && (method === "GET" || method === "DELETE")) {
    const name = decodeURIComponent(m[1]);
    return owned(policy, name) ? { allow: true, ...(method === "DELETE" ? { owns: { kind: "volume", name } } : {}) } : no(`volume ${name} is not one of this harness's`);
  }
  if (method === "GET" && p === "/volumes") {
    const why = volumeListProblem(policy, query);
    return why ? no(`volume list: ${why}`) : { allow: true };
  }
  if (method === "POST" && p === "/volumes/create") {
    const shape = checkShape(body, { allowed: ["Name", "Labels", "Driver", "DriverOpts"], nonzero: ["Name", "Labels", "Driver"] });
    if (shape) return no(`volume create: ${shape}`);
    if (!owned(policy, body?.Name) || !/--(profile|workspace)$/.test(body.Name)) return no(`volume name ${JSON.stringify(body?.Name)} is not one of this harness's`);
    const labelProblem = volumeLabelProblem(policy, body.Name, body.Labels);
    if (labelProblem) return no(labelProblem);
    if (body.Driver && body.Driver !== "local") return no("only the local volume driver");
    if (!zero(body.DriverOpts)) return no("volume driver options are refused: they can bind a host path");
    return { allow: true };
  }

  if ((m = p.match(/^\/networks\/([^/]+)$/)) && (method === "GET" || method === "DELETE")) {
    const name = decodeURIComponent(m[1]);
    return owned(policy, name) ? { allow: true, ...(method === "DELETE" ? { owns: { kind: "network", name } } : {}) } : no(`network ${name} is not one of this harness's`);
  }
  if (method === "POST" && p === "/networks/create") {
    const shape = checkShape(body, { allowed: ["Name", "Driver", "Scope", "EnableIPv6", "IPAM", "Internal", "Attachable", "Ingress", "ConfigOnly", "ConfigFrom", "Options", "Labels", "CheckDuplicate"], nonzero: ["Name", "Driver", "Internal", "Labels", "CheckDuplicate", "IPAM"] });
    if (shape) return no(`network create: ${shape}`);
    // The CLI sends `IPAM: {Driver: "default"}` when it was given no address options; anything that picks a subnet, a gateway or a driver is refused.
    const ipam = body.IPAM;
    if (ipam !== undefined && ipam !== null && (!objectOrNull(ipam) || unknownKey(ipam, new Set(["Driver", "Options", "Config"])) || !["", "default"].includes(ipam.Driver ?? "") || !zero(ipam.Options ?? {}) || !zero(ipam.Config ?? []))) return no("network create: IPAM may be the default driver and nothing else");
    if (!owned(policy, body?.Name) || !body.Name.endsWith("--net")) return no(`network name ${JSON.stringify(body?.Name)} is not one of this harness's`);
    if (body.Internal !== true) return no("the browser's network must be internal: no route out");
    if (body.Labels?.[OWNER_LABEL] !== "true") return no(`the network is not labelled ${OWNER_LABEL}=true`);
    if (body.Driver && body.Driver !== "bridge") return no("only the bridge network driver");
    return { allow: true };
  }
  if (method === "POST" && (m = p.match(/^\/networks\/([^/]+)\/connect$/))) {
    const network = decodeURIComponent(m[1]);
    const shape = checkShape(body, { allowed: ["Container", "EndpointConfig"], nonzero: ["Container"] });
    if (shape) return no(`network connect: ${shape}`);
    if (!owned(policy, network) || !owned(policy, body?.Container)) return no("only this harness's own container may join this harness's own network");
    return { allow: true };
  }
  return no(`${method} ${p} is not a call the browser harness makes`);
}

// -- the server ---------------------------------------------------------------------------------------

/**
 * Asks the daemon whether the object a verb names carries the label that makes it this harness's (the browser label, or for the
 * settings policy the compose project's), and, for a verb that changes it, is not the settings guard itself.
 * @returns {Promise<string | null>} the reason it is refused, or `null`.
 */
async function labelOk(upstream, owns, policy = {}) {
  const path = owns.kind === "container" ? `/containers/${encodeURIComponent(owns.name)}/json` : `/${owns.kind}s/${encodeURIComponent(owns.name)}`;
  const reply = await forward(upstream, { method: "GET", path, headers: {} });
  if (reply.status === 404) return null; // nothing to protect: the daemon answers the verb itself
  if (reply.status !== 200) return `${owns.kind} ${owns.name} could not be read`;
  const info = JSON.parse(reply.body.toString("utf8"));
  const labels = (owns.kind === "container" ? info.Config?.Labels : info.Labels) ?? {};
  if (owns.mutating && owns.kind === "container" && policy.project?.self && info.Name === `/${policy.project.self}`) return `${policy.project.self} is the guard this service is confined by: the installer changes it, nothing else`;
  const made = owns.label ? labels[owns.label[0]] === owns.label[1] : labels[policy.label ?? OWNER_LABEL] === "true";
  return made ? null : `${owns.kind} ${owns.name} was not made by this harness`;
}

/** When `path` names a container by a bare id the guard has not seen made, asks the daemon for its name and remembers it in `policy.ids`. */
async function resolveBareContainerId(policy, upstream, path) {
  const m = path.replace(/^\/v\d+\.\d+/, "").match(/^\/containers\/([^/]+)(?:\/|$)/);
  const ref = m ? decodeURIComponent(m[1]) : "";
  if (!BARE_ID.test(ref) || policy.ids.has(ref)) return;
  const reply = await forward(upstream, { method: "GET", path: `/containers/${ref}/json`, headers: {} });
  if (reply.status !== 200) return;
  const name = String(JSON.parse(reply.body.toString("utf8")).Name ?? "").replace(/^\//, "");
  if (name) policy.ids.set(ref, name);
}

function forward(upstream, { method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: upstream, method, path, headers: { ...headers, ...(body ? { "content-length": String(body.length) } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Forwards a request and streams the answer as it arrives. Not buffered: `docker run` opens `POST /containers/<id>/wait` and starts the
 * container only once the daemon has answered with its headers, and the body of that call ends when the container does.
 */
function forwardStreaming(upstream, { method, path, headers, body }, res) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: upstream, method, path, headers: { ...headers, ...(body ? { "content-length": String(body.length) } : {}) } }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      res.flushHeaders();
      up.pipe(res);
      up.on("end", resolve);
      up.on("error", reject);
    });
    req.on("error", reject);
    res.on("close", () => req.destroy());
    req.end(body);
  });
}

/**
 * @param {{ policy: ReturnType<typeof policyFromTenant>, socket: string, upstream: string, log?: (line: string) => void }} args
 */
export function serve({ policy, socket, upstream, log = (line) => console.error(line), bodyTimeoutMs = EXEC_START_BODY_MS }) {
  if (existsSync(socket)) rmSync(socket);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    let url;
    try {
      url = new URL(req.url, "http://docker");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ message: "docker-guard: the request line is not a URL" }));
    }
    let body;
    if (raw.length) {
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        body = undefined;
      }
    }
    // A container named by its id is resolved at the daemon first (its name, from the daemon's own answer), so the policy judges the name and never the id's shape.
    try {
      await resolveBareContainerId(policy, upstream, url.pathname);
    } catch {
      // not resolved: the policy refuses a bare id it has no name for
    }
    let verdict;
    try {
      verdict = decide(policy, { method: req.method, path: url.pathname, query: url.searchParams, body, bodyBytes: raw.length });
    } catch (err) {
      verdict = { allow: false, reason: `the request could not be judged (${err.message})` };
    }
    const refuse = (reason) => {
      log(`[docker-guard] refused ${req.method} ${url.pathname}: ${reason}`);
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `docker-guard: ${reason}` }));
    };
    if (!verdict.allow) return refuse(verdict.reason);
    try {
      const notOurs = (verdict.owns ? await labelOk(upstream, verdict.owns, policy) : null) ?? (verdict.also ? await labelOk(upstream, verdict.also, policy) : null);
      if (notOurs) return refuse(notOurs);
      // What it let through is on the record beside what it refused: every call that changes something, with the object it names (never a body).
      if (req.method !== "GET" && req.method !== "HEAD") log(`[docker-guard] allowed ${req.method} ${url.pathname}${url.searchParams.get("name") ? ` name=${url.searchParams.get("name")}` : ""}${typeof body?.Name === "string" ? ` name=${body.Name}` : ""}`);
      // What is forwarded is this guard's own serialisation of the body it judged, never the bytes it was sent: the daemon's JSON reader and
      // this one cannot then disagree about a duplicate or a differently cased key.
      // The path forwarded is the one that was judged: `url` is URL-normalised, so a dot-segment (`/v1.56/containers/../../x`) is resolved before the decision and not by the daemon after it.
      const call = { method: req.method, path: `${url.pathname}${url.search}`, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: body !== undefined && raw.length ? Buffer.from(JSON.stringify(body)) : raw.length ? raw : undefined };
      const isCreate = url.pathname.endsWith("/containers/create");
      const isExec = policy.execs && /\/containers\/[^/]+\/exec$/.test(url.pathname);
      if (!isCreate && !isExec) return await forwardStreaming(upstream, call, res);
      // A create is small and its answer carries the id the later calls will name the container by; so is an exec's, which `exec/<id>/start` is judged on.
      const reply = await forward(upstream, call);
      if (reply.status === 201) {
        try {
          const { Id } = JSON.parse(reply.body.toString("utf8"));
          if (isCreate) policy.ids.set(Id, url.searchParams.get("name"));
          else policy.execs.add(Id);
        } catch {
          // no id to remember: the verbs by name still work
        }
      }
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    } catch (err) {
      // A client that hangs up on a long call (docker run drops its `wait` when it is done) ends the forward with an error after the headers went out.
      if (res.headersSent) return res.destroy();
      log(`[docker-guard] the daemon could not be reached: ${err.message}`);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "docker-guard: the daemon could not be reached" }));
    }
  });
  // `docker run -i` attaches by upgrading the connection (a hijacked, bidirectional stream). The guard judges the request like any other and then
  // joins the two sockets.
  server.on("upgrade", (req, client, head) => {
    const refuse = (reason) => {
      log(`[docker-guard] refused upgrade ${req.method} ${req.url}: ${reason}`);
      client.end("HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n");
    };
    let url;
    try {
      url = new URL(req.url, "http://docker");
    } catch {
      return refuse("the request line is not a URL");
    }
    const execStart = /^\/(v\d+\.\d+\/)?exec\/[0-9a-f]{64}\/start$/.test(url.pathname);
    const attach = /^\/(v\d+\.\d+\/)?containers\/[^/]+\/attach$/.test(url.pathname);
    if (req.method !== "POST" || !(attach || (execStart && policy.execs))) return refuse("only attach (and, for the settings service, an exec's start) may be upgraded");
    // An exec's start carries a small JSON body (`Detach`, `Tty`) that the policy reads. Node's parser reads a request's body as the request's own, so it arrives on `req`
    // (never in `head`, which is only what follows the whole request, the hijacked stream's first input). Waiting for it on the socket instead never ends: the CLI sends the
    // body in the same write as the headers and then waits for the 101, so every exec of the settings service hung, silently, until its caller's own timeout.
    const readBody = () => new Promise((resolve, reject) => {
      if (!execStart) return resolve(undefined);
      const chunks = [];
      let size = 0;
      setTimeout(() => reject(new Error("the exec start body did not arrive")), bodyTimeoutMs).unref();
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > EXEC_START_BODY_MAX) return reject(new Error("the exec start body is too large"));
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
      req.on("close", () => reject(new Error("the request ended before its body")));
    });
    // Nothing of the stream's input is read until the daemon has answered 101: the socket is held until then. Until then nothing else listens to it either, and an error on it
    // (a reset, a timeout) would be uncaught and end the guard.
    client.pause();
    client.on("error", () => client.destroy());
    const proceed = (bodyBytes) => {
      const rest = head ?? Buffer.alloc(0);
      let body;
      if (execStart) {
        try {
          body = JSON.parse(bodyBytes.toString("utf8"));
        } catch {
          return refuse("the exec start body is not JSON");
        }
      }
      let verdict;
      try {
        verdict = decide(policy, { method: req.method, path: url.pathname, query: url.searchParams, body });
      } catch (err) {
        verdict = { allow: false, reason: `the request could not be judged (${err.message})` };
      }
      if (!verdict.allow) return refuse(verdict.reason);
      // The daemon is asked through an HTTP client, for the one request that was judged, at the path that was judged (URL-normalised, so a dot-segment
      // cannot walk out of it). Nothing the client sends is passed on before the daemon has answered 101: bytes that follow the request in the same write
      // (`rest`) are only ever the hijacked stream's input, never a request, because they are written after the upgrade and to its raw socket.
      const payload = execStart ? Buffer.from(JSON.stringify(body)) : undefined;
      const upstreamReq = request({ socketPath: upstream, method: "POST", path: `${url.pathname}${url.search}`, headers: { Connection: "Upgrade", Upgrade: "tcp", "Content-Type": req.headers["content-type"] ?? "application/vnd.docker.raw-stream", ...(payload ? { "Content-Length": String(payload.length) } : {}) } });
      upstreamReq.on("upgrade", (res, daemon, daemonHead) => {
        const lines = [`HTTP/1.1 101 ${res.statusMessage || "UPGRADED"}`];
        for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
        client.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (daemonHead?.length) client.write(daemonHead);
        if (rest.length) daemon.write(rest);
        client.pipe(daemon);
        daemon.pipe(client);
        daemon.on("error", () => client.destroy());
        client.on("error", () => daemon.destroy());
        daemon.on("close", () => client.destroy());
        client.on("close", () => daemon.destroy());
      });
      // An answer that is not an upgrade (the daemon refused, or the container is gone) is passed on as a closed answer, status and nothing more.
      upstreamReq.on("response", (res) => {
        res.resume();
        client.end(`HTTP/1.1 ${res.statusCode} ${res.statusMessage || ""}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n`);
      });
      upstreamReq.on("error", () => client.destroy());
      client.once("close", () => upstreamReq.destroy());
      upstreamReq.end(payload);
    };
    readBody().then(proceed, (err) => refuse(err.message));
  });
  server.listen(socket, () => {
    chmodSync(socket, 0o660);
    log(`[docker-guard] forwarding ${socket} to ${upstream} for ${policy.prefix}* (image ${policy.image})`);
  });
  return server;
}

/** The settings policy's own configuration, read from the guard's environment (set by the compose file, which the service it confines cannot rewrite). */
export function settingsOptionsFromEnv(env = process.env) {
  const list = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const head = String(env.DOCKER_GUARD_HEAD_IMAGE ?? "").replace(/@.*$/, "").replace(/:[^/:]*$/, "");
  const colons = (v) => String(v ?? "").split(":").filter(Boolean);
  return {
    project: env.DOCKER_GUARD_PROJECT || undefined,
    images: list(env.DOCKER_GUARD_IMAGES),
    imageRepos: [...list(env.DOCKER_GUARD_IMAGE_REPOS), head],
    bindRoots: colons(env.DOCKER_GUARD_BIND_ROOTS),
    // The image the backup's helpers run in (the one the install runs its services from), the Settings service's record of the owner's backup directory, the directory
    // used when the record names none, and the directories holding the install's keys, where a copy is never written.
    backupImage: env.DOCKER_GUARD_BACKUP_IMAGE || undefined,
    backupRecord: env.DOCKER_GUARD_BACKUP_RECORD || undefined,
    backupDefaultDir: env.DOCKER_GUARD_BACKUP_DEFAULT_DIR || undefined,
    backupKeepOut: colons(env.DOCKER_GUARD_BACKUP_KEEP_OUT),
    // The image and the root of the updater Settings starts (the services image, the install's root).
    updateImage: env.DOCKER_GUARD_UPDATE_IMAGE || undefined,
    updateRoot: env.DOCKER_GUARD_UPDATE_ROOT || undefined,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadInstallEnv();
  const mode = process.env.DOCKER_GUARD_MODE;
  // The lazy guard serves no tenant: the containers it may touch are the ones its compose entry names.
  const tenant = mode === "lazy" ? null : loadTenant(process.env.VERA_TENANT_DIR);
  const policy = mode === "lazy" ? lazyPolicy({ containers: String(process.env.DOCKER_GUARD_LAZY_CONTAINERS ?? "").split(",").map((s) => s.trim()).filter(Boolean) }) : mode === "agents" ? agentsPolicyFromTenant(tenant, { image: process.env.VERA_AGENT_IMAGE, network: process.env.VERA_AGENT_NETWORK, egressNetwork: process.env.VERA_AGENT_EGRESS_NETWORK, socketsDir: process.env[AGENT_SOCKETS_ENV] }) : mode === "sandbox" ? sandboxPolicyFromTenant(tenant, { image: process.env.VERA_SANDBOX_IMAGE, workspaceRoot: process.env.VERA_WORKSPACE_HOST_DIR, egressRoot: process.env[SANDBOX_SOCKETS_ENV] }) : mode === "settings" ? settingsPolicyFromTenant(tenant, settingsOptionsFromEnv()) : mode === "monitor" ? monitorPolicyFromTenant(tenant, { project: process.env.DOCKER_GUARD_PROJECT || undefined }) : policyFromTenant(tenant);
  serve({ policy, socket: process.env.DOCKER_GUARD_SOCKET ?? "/var/run/docker-guard/docker.sock", upstream: process.env.DOCKER_GUARD_UPSTREAM ?? "/var/run/docker.sock" });
}

