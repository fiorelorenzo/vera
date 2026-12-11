// LOR-641: a coding agent in a container of its own. On the compose install the dispatch service runs each worker's supervisor
// (a trusted process that owns the run's record, its gates and its finish command), and the AGENT, the model-driven process that
// reads a repository and runs what it likes, is started in a container made for it: its own network (no loopback of the host, so no
// database and no service of the project), its own mount namespace (the worktree, the repository's git directory and what the run staged for
// it, nothing else), no capability, a read-only root filesystem, and only the environment the run names. A prompt-injected agent therefore finds
// no credential of the installation, no state of the project and no way to write what the next `docker compose up` runs.
//
// The agent still speaks its protocol (omp's RPC) over stdio: `docker run -i` carries the two pipes, so `worker-supervisor.mjs` changes nothing but the command
// it spawns. What the agent reaches of the installation (its run's channel, the memory gate, the model relay) is a directory of Unix sockets, mounted read-only, and a forwarder
// (`agent-entry.mjs`) that the container starts before the agent: the agent is given `http://127.0.0.1:<port>` as it always was, and no packet goes to an address of the host,
// which a host firewall would drop (LOR-816). Docker is reached through `docker-guard`'s agents socket (`packages/install/docker-guard.mjs`), which creates only containers of this
// shape from the worker image on this network, with binds only under the roots the tenant's dispatch settings name.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pinMismatch, readPin } from "./worktree-pin.mjs";
import { AGENT_SOCKETS_ENV, AGENT_SOCKETS_TARGET } from "../core/agent-sockets.mjs";

/** The variable that carries the address of the run's egress proxy into the agent's container, and the resolver its container is given when it has one. */
export const EGRESS_PROXY_ENV = "ASSISTANT_EGRESS_PROXY";
export const NO_ROUTE_DNS = "192.0.2.1";

/** What of a repository's git directory an agent may read and not write. */
export const GIT_READONLY = ["config", "hooks", "info"];

export const AGENT_LABEL = "com.assistant.agent";
export const AGENT_PREFIX = (tenantId) => `assistant-agent-${tenantId}--`;
/** The program a run's container starts first (the forwarders to its sockets, then the agent), in the worker image. */
export const AGENT_ENTRY = "/opt/assistant/packages/harness-local/agent-entry.mjs";

/**
 * The seccomp profile of an agent's container: Docker's own default plus the five calls a sandbox inside the container needs (a user namespace of its own, its mounts and its
 * pivot_root), `agent-seccomp.json` (widened for Codex's inner sandbox, which is gone: narrowing it back is its own change, with the guard's fixtures). The docker CLI reads the file where it runs (the dispatch service) and sends its contents to the daemon, so the agents' guard compares against the same file.
 */
export const AGENT_SECCOMP_FILE = fileURLToPath(new URL("./agent-seccomp.json", import.meta.url));

/**
 * An agent's container's security options as `docker run` is given them: no new privileges, that seccomp profile (by its file) and no AppArmor profile. Docker's default AppArmor profile denies the mounts
 * bubblewrap makes and a profile of our own would have to be loaded on the host by whoever installs, so the profile is switched off for these containers alone; the rest of the confinement (no capability,
 * a read-only root, its own network, the limits) is unchanged.
 */
export const AGENT_SECURITY_OPT = ["no-new-privileges:true", `seccomp=${AGENT_SECCOMP_FILE}`, "apparmor=unconfined"];

/** The same options as the daemon receives them, the profile's file replaced by its contents as the CLI sends them (compact JSON): what the agents' guard allows for an agent's container, and nothing else. */
export const agentSecurityOptSent = () => AGENT_SECURITY_OPT.map((opt) => (opt === `seccomp=${AGENT_SECCOMP_FILE}` ? `seccomp=${JSON.stringify(JSON.parse(readFileSync(AGENT_SECCOMP_FILE, "utf8")))}` : opt));

/** The settings of the isolation, from the environment the compose service gives dispatch; `null` when there is none (no worker image: no run can start). */
export function agentContainerFromEnv(env = process.env, tenantId) {
  if (!env.ASSISTANT_AGENT_IMAGE || !env.ASSISTANT_AGENT_NETWORK) return null;
  return {
    image: env.ASSISTANT_AGENT_IMAGE,
    network: env.ASSISTANT_AGENT_NETWORK,
    tenantId,
    ...(env[AGENT_SOCKETS_ENV] ? { sockets: env[AGENT_SOCKETS_ENV] } : {}),
    // LOR-1170: with a route-out network named, `network` is the INTERNAL network the agent is on and every run is given an egress sidecar on both (`egress-sidecar-container.mjs`, `egress-proxy.mjs`); the compose
    // install always names it. Without it the agent is on `network` and nothing stands between it and that network's route out: a container configuration of a test, not of an installation.
    ...(env.ASSISTANT_AGENT_EGRESS_NETWORK ? { egress: { network: env.ASSISTANT_AGENT_EGRESS_NETWORK } } : {}),
  };
}

/** The name a run's container is made under, and the word its staged omp directory carries: `LOR-9` is `lor-9`. */
export const runSlug = (identifier) => String(identifier).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "run";

/** What a run's staged omp directory (memory's gate address and the run's token, `agent-stage.mjs` `stageOmpContainerDir`) is called: `dispatch-<run slug>.omp-agent`. */
export const OMP_STAGED_DIR = /^dispatch-([a-z0-9][a-z0-9-]*)\.omp-agent$/;

/**
 * What a run staged for omp, read-only: the settings overlay file (`worker-skills.mjs`, `worker-runner.mjs`) and the permission gate extension (`omp-gate-extension.mjs`), each as THE FILE, and (LOR-925) the directory of the skills of the run's person,
 * which the overlay names. Never the directory that holds them: that is the stage directory every run of the installation stages into, and the run would see what the others were given.
 */
export function stagedMounts(skills = {}, ompGate = null) {
  return [...new Set([skills.ompConfig, skills.personDir, ompGate].filter(Boolean))];
}

/**
 * The mount of the run's staged omp directory (the gate's address and the run's token in a `config.yml`): that directory alone, read-only, and only when it is the one staged for
 * THIS run: a directory another run staged is a mistake of the caller, refused here, and the agents' docker guard refuses it again (`checkAgentCreate`).
 * @param {string|undefined} dir
 * @param {string} slug the run's slug (`runSlug`).
 */
function ompDirMount(dir, slug) {
  if (!dir) return [];
  const m = OMP_STAGED_DIR.exec(basename(dir));
  if (!m || m[1] !== slug) throw new Error(`agent container: ${dir} is not the omp directory staged for this run (dispatch-${slug}.omp-agent)`);
  return [dir];
}

/**
 * What of the repository a worktree's agent is given, in mount order: the repository's git directory and the worktree's entry in it read-write (the agent
 * commits there), and read-only inside them what the trusted side's git would run: configuration, hooks, info, and the pointers.
 *
 * @param {string} cwd the worktree.
 * @param {string} who what to call the caller in an error.
 * @returns {{ path: string, mode: "rw"|"ro" }[]}
 */
export function gitMounts(cwd, who) {
  const mounts = [];
  const add = (path, mode) => { if (!mounts.some((m) => m.path === path)) mounts.push({ path, mode }); };
  // The repository's git directory comes from the RECORD the trusted side made when it created the worktree (worktree-pin.mjs), never from the `.git` file in the
  // worktree: that file is the agent's to write, and a mount taken from it would let one run mount whatever directory it named into the next.
  const pin = readPin(cwd);
  if (!pin) throw new Error(`${who}: ${cwd} has no record of its git directory (worktree-pin.mjs): it was not made by this harness`);
  const why = pinMismatch(pin);
  if (why) throw new Error(`${who}: ${cwd}: ${why}`);
  add(pin.commonDir, "rw");
  // The worktree's entry directory is a mount of its own (read-write: HEAD and the index change with every commit), so the agent cannot rename it away and put another in its place.
  add(pin.gitDir, "rw");
  // The agent commits into the repository's git directory but cannot change what git runs on the trusted side: the configuration, the hooks and the
  // attributes/exclude files are read-only inside its container, and so are the three files that say where its worktree's git directory is (the worktree's own
  // `.git` pointer and the entry's `gitdir` and `commondir`: a file mounted over cannot be replaced or have its directory renamed). safe-git.mjs is the other half.
  for (const name of GIT_READONLY) add(join(pin.commonDir, name), "ro");
  const pointers = [join(pin.gitDir, "gitdir"), join(pin.gitDir, "commondir"), join(cwd, ".git")];
  // Per-worktree configuration, where the repository enables it, is read by git and can name programs: read-only too.
  if (pin.worktreeConfig?.enabled) pointers.push(join(pin.gitDir, "config.worktree"));
  for (const file of pointers) add(file, "ro");
  return mounts;
}

/**
 * Wraps omp's launch (`{ command, args, env }`, what `ompLaunch` returns) in a `docker run -i` of the worker image.
 *
 * @param {{ command: string, args: string[], env: Record<string,string> }} launch
 * A research run (`research`) works in a scratch directory with no repository: it is given that directory and nothing of git (`gitMounts` would refuse it, having no record of a git
 * directory to read).
 *
 * @param {{ container: { image: string, network: string, tenantId: string, sockets?: string, passEnv?: string[], egress?: { network: string, proxy?: string } }, cwd: string, identifier: string, skills?: object, ompGate?: string, ompDir?: string, research?: boolean }} run
 * @returns {{ command: string, args: string[], env: Record<string,string> }} the launch to spawn: the docker CLI, with the environment the container is to see passed by NAME (the values stay in the CLI's own environment and never in an argument).
 */
export function containerLaunch(launch, { container, cwd, identifier, skills, ompGate, ompDir, research = false, rand = () => randomBytes(3).toString("hex") }) {
  const slug = runSlug(identifier);
  const name = `${AGENT_PREFIX(container.tenantId)}${slug}-${rand()}`;
  const mounts = [];
  const add = (path, mode) => { if (!mounts.some((m) => m.path === path)) mounts.push({ path, mode }); };
  add(cwd, "rw");
  const git = research ? [] : gitMounts(cwd, "agent container");
  for (const m of git) add(m.path, m.mode);
  for (const path of stagedMounts(skills, ompGate)) add(path, "ro");
  for (const path of ompDirMount(ompDir, slug)) add(path, "ro");
  // The address of the run's egress proxy (`egress-sidecar-container.mjs`, its token in it) is given by name like every secret of the run: the value is in the docker CLI's environment, not an argument.
  const proxy = container.egress?.proxy;
  const names = [...new Set([...Object.keys(launch.env ?? {}).filter((k) => k !== "PATH"), ...(container.passEnv ?? []), ...(proxy ? [EGRESS_PROXY_ENV] : [])])];
  const args = [
    "run", "--rm", "-i", "--init",
    "--name", name,
    "--label", `${AGENT_LABEL}=true`,
    "--user", "1000:1000",
    "--cap-drop", "ALL",
    ...AGENT_SECURITY_OPT.flatMap((opt) => ["--security-opt", opt]),
    "--read-only",
    // Docker mounts a tmpfs `noexec` unless told otherwise. omp is a binary that unpacks its native addon under its home (/tmp here) and maps it from there, which a noexec mount refuses
    // ("failed to map segment from shared object", measured 2026-11-01 on omp 18.12.2).
    "--tmpfs", `/tmp:rw,${launch.command === "omp" || launch.execTmp ? "exec," : ""}nosuid,nodev,size=2g`,
    "--pids-limit", "2048",
    "--memory", "4g", "--memory-swap", "4g",
    "--network", container.network,
    // On the internal network the only name that resolves is a container's; the resolver behind docker's own is one that routes nowhere (`NO_ROUTE_DNS`), so a name is not a way out either.
    ...(proxy ? ["--dns", NO_ROUTE_DNS] : []),
    "--workdir", cwd,
    ...mounts.flatMap((m) => ["-v", `${m.path}:${m.path}${m.mode === "ro" ? ":ro" : ""}`]),
    // The one directory of the installation an agent is given: the sockets of its run's channel, the memory gate and the model relay (LOR-816). Read-only is enough to connect.
    ...(container.sockets ? ["-v", `${container.sockets}:${AGENT_SOCKETS_TARGET}:ro`] : []),
    "-e", "HOME=/tmp",
    ...names.flatMap((n) => ["-e", n]),
    "--",
    container.image,
    ...(container.sockets ? ["node", AGENT_ENTRY] : []),
    launch.command,
    ...launch.args,
  ];
  const values = { ...(launch.env ?? {}), ...(proxy ? { [EGRESS_PROXY_ENV]: proxy } : {}) };
  return { command: "docker", args, env: Object.fromEntries(names.filter((n) => values[n] !== undefined).map((n) => [n, values[n]])) };
}
