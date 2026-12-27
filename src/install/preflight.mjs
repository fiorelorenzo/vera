// What `veractl install` says about the host before it pulls and starts anything: its architecture, memory and free disk against the services the chosen preset runs, and whether
// the places the install calls out to can be reached. It only warns, never refuses: a small host may be what the owner chose on purpose (a trial, a `--no-memory` box), and a host that
// cannot reach a place now may reach it by the time the install needs it. A fact that cannot be read is left out of the report, not guessed.
//
// The installer runs in a container on the host's network (`deploy/install/install.sh`), so the engine's own answers (`docker info`: architecture, memory, CPUs) and the reach probes are the
// host's. The one thing it cannot see is the disk under Docker's root: `install.sh` reads that on the host and hands it over as `VERA_DOCKER_ROOT_FREE_KB`.
//
// The figures are estimates, written down here and in `docs/self-host/install.md` ("What you need"): memory is the page's own (4 GB for the head, its database and `minimal`, 4 more for Hindsight,
// about 2 more each for a browser and a sandbox run), disk is the images of the 2026-12-21 measurements of a release's pulled images (uncompressed) plus Hindsight's volume and a margin.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { ANTHROPIC_API_URL, GOOGLE_API_URL, OPENAI_API_URL } from "../providers/provider-client.mjs";
import { canKeepHostOff } from "../browsers/docker.mjs";
import { EMBEDDING_MODEL_HOST } from "../services/memory-gate/hindsight-compose.mjs";

const GIB = 2 ** 30;

/** The engine's own names (`docker info`) for the two architectures every release is published for. */
const SUPPORTED_ARCHITECTURES = ["x86_64", "amd64", "aarch64", "arm64"];

/** A host reports a little less than its nominal memory (a "4 GB" machine shows about 3.8): a host at 90% of what a preset wants is the size the page names. */
const MEMORY_TOLERANCE = 0.9;

/** GiB of memory the services of a set of features hold at once, with a browser and a sandbox run counted as running. */
export function memoryNeedGiB(features) {
  return 4 + (features.memory ? 4 : 0) + (features.browser ? 2 : 0) + (features.workspace ? 2 : 0);
}

/** GiB free where Docker keeps its images and volumes: the images pulled (head 4.8, services 0.8, Mongo 2.5, Meilisearch 0.3; Hindsight 4.1 and its volume 2.6; browser 2.8; sandbox 2.4) and a margin of 5. */
export function dockerDiskNeedGiB(features) {
  return 9 + (features.memory ? 7 : 0) + (features.browser ? 3 : 0) + (features.workspace ? 3 : 0) + 5;
}

/** GiB free under the installation's root, for the database, the uploads and a backup or two. */
export const ROOT_DISK_NEED_GIB = 5;

const gib = (bytes) => (bytes / GIB).toFixed(1);

/** The preset's words for a person: what the features say the services are. */
function describe(features) {
  const parts = ["the head and its database", ...(features.memory ? ["memory (Hindsight)"] : []), ...(features.browser ? ["a browser"] : []), ...(features.workspace ? ["sandbox runs"] : [])];
  return parts.join(", ");
}

/**
 * What the engine and the filesystem say of the host. Every field is `null` when it could not be read.
 *
 * @param {{ io: { exec: Function }, root: string, env: NodeJS.ProcessEnv }} args
 * @returns {Promise<{ arch: string | null, memoryBytes: number | null, cpus: number | null, rootFreeBytes: number | null, dockerFreeBytes: number | null, docker: string | null }>}
 */
export async function readHostFacts({ io, root, env }) {
  let info = {};
  try {
    const result = await io.exec("docker", ["info", "--format", "{{json .}}"]);
    if (result.code === 0) info = JSON.parse(result.stdout.trim());
  } catch {
    // the engine's answer is not JSON: nothing is known of the machine from it
  }
  const positive = (n) => (Number.isFinite(n) && n > 0 ? n : null);
  let rootFreeBytes = null;
  for (let dir = root; ; dir = dirname(dir)) {
    try {
      const fs = statfsSync(dir);
      rootFreeBytes = fs.bavail * fs.bsize;
      break;
    } catch {
      if (dirname(dir) === dir) break;
    }
  }
  const dockerFreeKb = positive(Number(env.VERA_DOCKER_ROOT_FREE_KB));
  return {
    arch: typeof info.Architecture === "string" && info.Architecture ? info.Architecture : null,
    memoryBytes: positive(Number(info.MemTotal)),
    cpus: positive(Number(info.NCPU)),
    rootFreeBytes,
    dockerFreeBytes: dockerFreeKb === null ? null : dockerFreeKb * 1024,
    docker: typeof info.ServerVersion === "string" && info.ServerVersion ? info.ServerVersion : null,
  };
}

/**
 * The warnings the host's size and architecture earn against the features the install will run.
 *
 * @param {{ features: Record<string, boolean>, facts: Awaited<ReturnType<typeof readHostFacts>>, root: string }} args
 * @returns {string[]}
 */
export function judgeHost({ features, facts, root }) {
  const warnings = [];
  if (facts.arch !== null && !SUPPORTED_ARCHITECTURES.includes(facts.arch)) {
    warnings.push(`the engine reports the architecture ${facts.arch}, and the product's images are published for amd64 and arm64 only: a pull may find no image for this host`);
  }
  if (features.browser && facts.docker !== null && !canKeepHostOff(facts.docker)) {
    warnings.push(`this is Docker ${facts.docker}, and only 28 and later can keep this host off a browser's network: until then a program inside a browser reaches what listens here beyond 127.0.0.1, unless a firewall stops it`);
  }
  const needMemory = memoryNeedGiB(features);
  if (facts.memoryBytes !== null && facts.memoryBytes < needMemory * GIB * MEMORY_TOLERANCE) {
    const smaller = features.memory ? " Install with --no-memory (or --features minimal) to run without Hindsight, or use a host with more memory." : " Use a host with more memory.";
    warnings.push(`this host has ${gib(facts.memoryBytes)} GiB of memory and ${describe(features)} want about ${needMemory} GiB: services may be killed under load.${smaller}`);
  }
  const needDocker = dockerDiskNeedGiB(features);
  if (facts.dockerFreeBytes !== null && facts.dockerFreeBytes < needDocker * GIB) {
    warnings.push(`${gib(facts.dockerFreeBytes)} GiB is free where Docker keeps its images and volumes and ${describe(features)} take about ${needDocker} GiB of images, volumes and margin: a pull may fill the disk`);
  }
  if (facts.rootFreeBytes !== null && facts.rootFreeBytes < ROOT_DISK_NEED_GIB * GIB) {
    warnings.push(`${gib(facts.rootFreeBytes)} GiB is free under ${root}, where the database, the uploads and the backups live (about ${ROOT_DISK_NEED_GIB} GiB to start): put --root on a larger volume`);
  }
  return warnings;
}

/**
 * The registry host a registry prefix (`ghcr.io/owner`) or an image reference (`ghcr.io/owner/vera-librechat:1`) names, `null` for a local one (a loopback registry is plain http, and is not asked over
 * TLS here) and for a bare image name (a build or a `docker load`, nothing to pull it from).
 */
function registryHost(ref, { prefix = false } = {}) {
  const parts = String(ref ?? "").split("/");
  const first = parts[0];
  if (!first || (parts.length === 1 && !prefix)) return null;
  if (/^(localhost|127\.|\[::1\])/.test(first)) return null;
  return first.includes(".") || first.includes(":") ? first : "registry-1.docker.io";
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

/** The addresses a provider's models are called at, or `[]` for a kind with no address of its own to ask (a plan goes through the subscription proxy, which the services image ships). */
function providerEndpoints(provider) {
  switch (provider.kind) {
    case "anthropic": return [provider.baseURL ?? ANTHROPIC_API_URL];
    case "openai": return [provider.baseURL ?? OPENAI_API_URL];
    case "google": return [provider.baseURL ?? GOOGLE_API_URL];
    case "openai-compatible": return provider.baseURL ? [provider.baseURL] : [];
    case "bedrock": return provider.region ? [`https://bedrock-runtime.${provider.region}.amazonaws.com`] : [];
    default: return [];
  }
}

/**
 * The places the install calls out to and what depends on each, one entry per host.
 *
 * @param {{ registry?: string, headImage?: string, providers?: Array<{ kind: string, baseURL?: string, region?: string, label?: string, id?: string }>, features: Record<string, boolean>, localEmbedding?: boolean }} args
 * @returns {{ host: string, url: string, needed: string }[]}
 */
export function reachTargets({ registry, headImage, providers = [], features, localEmbedding = false }) {
  const targets = new Map();
  const add = (host, url, needed) => {
    if (!host) return;
    const known = targets.get(host);
    if (known) known.needed = known.needed.includes(needed) ? known.needed : `${known.needed}; ${needed}`;
    else targets.set(host, { host, url, needed });
  };
  const registryAt = registryHost(registry, { prefix: true });
  if (registryAt) add(registryAt, `https://${registryAt}/v2/`, "the installer and every later update pull the product's images from it");
  const headAt = registryHost(headImage);
  if (headAt) add(headAt, `https://${headAt}/v2/`, "the head's base image is pulled from it");
  for (const provider of providers) {
    for (const url of providerEndpoints(provider)) add(hostOf(url), url, `the models of ${provider.label ?? provider.id ?? provider.kind} are called there`);
  }
  if (features.memory && !localEmbedding) add(EMBEDDING_MODEL_HOST, `https://${EMBEDDING_MODEL_HOST}/`, "Hindsight downloads its embedding model from it on its first start (118 MB, once), and memory does not start without it");
  return [...targets.values()];
}

/**
 * Asks each target with a HEAD and counts any HTTP answer, a refusal included, as reached: what is being asked is whether a connection can be made, not whether a credential is accepted.
 *
 * @param {{ fetch: typeof fetch }} io
 * @param {{ host: string, url: string, needed: string }[]} targets
 * @returns {Promise<{ host: string, needed: string, error: string | null }[]>}
 */
export async function probeReach(io, targets) {
  return Promise.all(targets.map(async ({ host, url, needed }) => {
    try {
      await io.fetch(url, { method: "HEAD", redirect: "manual" });
      return { host, needed, error: null };
    } catch (err) {
      return { host, needed, error: String(err?.cause?.code ?? err?.name ?? err?.message ?? err) };
    }
  }));
}

/**
 * The preflight: reads the host, reports it, and returns every warning. It stops nothing: a fact it cannot read is left out of the report, and a host that does not answer is a warning.
 *
 * @param {{ io: { log: (line: string) => void, exec: Function, fetch: typeof fetch }, root: string, env: NodeJS.ProcessEnv, features: Record<string, boolean>, registry?: string, headImage?: string, providers?: Array<Record<string, any>> }} args
 * @returns {Promise<string[]>}
 */
export async function runPreflight({ io, root, env, features, registry, headImage, providers, localEmbedding }) {
  const { log } = io;
  const facts = await readHostFacts({ io, root, env });
  const seen = [
    facts.arch && `architecture ${facts.arch}`,
    facts.cpus && `${facts.cpus} CPUs`,
    facts.memoryBytes && `${gib(facts.memoryBytes)} GiB memory`,
    facts.rootFreeBytes !== null && `${gib(facts.rootFreeBytes)} GiB free under ${root}`,
    facts.dockerFreeBytes !== null && `${gib(facts.dockerFreeBytes)} GiB free for Docker's images and volumes`,
  ].filter(Boolean);
  log(`preflight: this host has ${seen.length ? seen.join(", ") : "nothing the engine would say"}`);
  const warnings = judgeHost({ features, facts, root });
  const reach = await probeReach(io, reachTargets({ registry, headImage, providers, features, localEmbedding }));
  const reached = reach.filter((r) => r.error === null).map((r) => r.host);
  if (reached.length) log(`preflight: reaches ${reached.join(", ")}`);
  for (const r of reach.filter((entry) => entry.error !== null)) warnings.push(`${r.host} cannot be reached from this host (${r.error}): ${r.needed}`);
  for (const warning of warnings) log(`preflight warning: ${warning}`);
  if (warnings.length) log(`preflight: ${warnings.length} warning${warnings.length === 1 ? "" : "s"}, and the install goes on; none of them stops it`);
  return warnings;
}
