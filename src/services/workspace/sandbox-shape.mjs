// The one definition of a sandbox run's container (docs/develop/servers/workspace.md, "Running code"): the workspace service builds its create body here and the sandbox
// guard (`src/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) judges the same shape, so what the service asks for and what the guard allows cannot drift.
//
// A run is one container of the sandbox image, as uid 1000 (the service's own, so the files it writes are the person's to move and trash), with no capability, no privilege
// gain, Docker's own seccomp profile, a read-only root, no network interface at all (`NetworkMode: none`), and two directories: the calling voice's folder read-write at `/work` and the person's
// home for that voice at `/home/sandbox`. Where the installation runs the sandbox egress service (`src/services/sandbox-egress`) a third one is bound, read-only: the directory that holds the
// person's own egress socket, at `SANDBOX_EGRESS_DIR`. The image's entry (`deploy/sandbox/sandbox-entry`) then listens on 127.0.0.1 inside the container and pipes it to that socket, which is
// the only way out. The code is the command's own argument (`python3 -c`, `node -e`, `bash -c`), so nothing is staged on the host.

export const SANDBOX_LABEL = "com.vera.sandbox";
/**
 * The second label of an offline run (`offline` of `workspace_run`). The guard then allows it one mount and no other, a directory the service made for that run alone under
 * `scratch/` of the workspace directory: no voice's folder, no home, no way out and no key, whatever else the create body asks.
 */
export const SANDBOX_OFFLINE_LABEL = "com.vera.sandbox.offline";
export const SANDBOX_SCRATCH = "scratch";
export const SANDBOX_SCRATCH_NAME = "[0-9a-f]{32}";
/** An offline run has no home: what a library writes for itself goes to the tmpfs. */
export const SANDBOX_OFFLINE_ENV = Object.freeze(["HOME=/tmp", "MPLBACKEND=Agg", "LANG=C.UTF-8"]);
/**
 * The second label of a project's check (`repo_check`, `workspace/check.mjs`). The guard then allows it a directory made for that run alone under `scratch/` at `/work` and, at
 * `SANDBOX_EGRESS_DIR`, only the directory of the package registries' socket: no voice's folder, no home, no person's socket and no key.
 */
export const SANDBOX_CHECK_LABEL = "com.vera.sandbox.check";
/** The directory, in the egress sockets' root, of a socket that reaches the package registries, to read, and nothing else: one made for each check (`<prefix><12 hex>`, shorter than a person's: a Unix socket's path has a limit of about 100 bytes), so that what was refused is that check's. */
export const SANDBOX_REGISTRIES_PREFIX = "r-";
export const SANDBOX_REGISTRIES_NAME = `${SANDBOX_REGISTRIES_PREFIX}[0-9a-f]{12}`;
/** The file of a check's directory with the word only that run's setup knows, which it prints to stderr once the copy is unpacked: the command, whose output is all on stdout, never has it. */
export const SANDBOX_CHECK_MARK = "setup.mark";
/** A check's home and caches are in its own directory, on disk, and go with it. */
export const SANDBOX_CHECK_ENV = Object.freeze([
  "HOME=/work/.home",
  "PIP_TARGET=/work/.home/.local/pypkgs",
  "PYTHONPATH=/work/.home/.local/pypkgs",
  "NODE_PATH=/work/.home/.local/lib/node_modules",
  "MPLBACKEND=Agg",
  "LANG=C.UTF-8",
  // A test runner or a package manager then asks nothing and does not watch for changes.
  "CI=true",
  "NO_COLOR=1",
  // A tool that would report on its use asks for a host a check does not reach, which would leave the run with no verdict.
  "DO_NOT_TRACK=1",
  // npm sends the dependency list to its audit at each install unless told not to; `npm audit` itself is another matter (`workspace.checks.npmAudit`).
  "npm_config_audit=false",
  "NEXT_TELEMETRY_DISABLED=1",
]);
export const SANDBOX_PREFIX = (tenantId) => `vera-sandbox-${tenantId}--`;
export const SANDBOX_USER = "1000:1000";
/** The shape of a person's id (the head's user id, after `u-` in the directory name) and of a voice's name: what a bind source may hold, which the guard and the service both hold to. */
export const SANDBOX_PERSON = "[A-Za-z0-9][A-Za-z0-9_-]{0,63}";
export const SANDBOX_VOICE = "[A-Za-z0-9][A-Za-z0-9._-]{0,63}";
export const SANDBOX_WORK = "/work";
export const SANDBOX_HOME = "/home/sandbox";
/** Where the directory of the person's egress socket is bound inside a run, and the socket's name in it (`<sockets>/u-<id>/egress.sock` on the host). */
export const SANDBOX_EGRESS_DIR = "/run/vera/egress";
export const SANDBOX_EGRESS_SOCKET = "egress.sock";
/** The socket beside it that a job with a lease token asks the secrets broker through (`src/services/sandbox-egress/lease-relay.mjs`), and the variable that carries the token into the run (`sandbox-entry` hands it to `vera-lease`). */
export const SANDBOX_LEASE_SOCKET = "lease.sock";
export const SANDBOX_LEASE_TOKEN_ENV = "VERA_LEASE_TOKEN";
/** The shape of a job's token (`secrets-broker/leases.mjs`, `mintJob`): the one value of a run's environment that is not fixed, and only where the run has the socket. */
export const SANDBOX_LEASE_TOKEN = /^jt_[0-9a-f]{64}$/;
/** The directory, in the egress sockets' root, that holds one person's socket. It is the only thing of the root a run is given. */
export const sandboxEgressDirName = (userId) => `u-${userId}`;
/** The interpreters a run may use and the flag that hands them the code. The image's entry (`sandbox-entry`) points the package caches at the home and then runs this. */
export const SANDBOX_RUNTIMES = Object.freeze({ python: ["python3", "-c"], node: ["node", "-e"], shell: ["bash", "-c"] });
/** The longest code a call may carry: Linux refuses one argument over 128 KiB. */
export const SANDBOX_MAX_CODE_BYTES = 100 * 1024;
export const SANDBOX_PIDS = 1024;
export const SANDBOX_TMPFS_BYTES = 512 * 1024 ** 2;
export const SANDBOX_TMPFS_OPTIONS = `rw,nosuid,nodev,size=${SANDBOX_TMPFS_BYTES / 1024 ** 2}m`;
const MIB = 1024 ** 2;

/**
 * What a run's environment holds, and nothing else (the guard refuses any other name or value). Python's `pip install` has no user site inside the image's virtual environment, so
 * `PIP_TARGET` sends what it installs to the home (found through `PYTHONPATH`), and `npm install -g` goes to `~/.local` (`sandbox-entry`), found through `NODE_PATH`: both stay for the next call.
 */
export const SANDBOX_ENV = Object.freeze([
  `HOME=${SANDBOX_HOME}`,
  `PIP_TARGET=${SANDBOX_HOME}/.local/pypkgs`,
  `PYTHONPATH=${SANDBOX_HOME}/.local/pypkgs`,
  `NODE_PATH=${SANDBOX_HOME}/.local/lib/node_modules`,
  "MPLBACKEND=Agg",
  "LANG=C.UTF-8",
]);

/** The two directories of a run of a voice, as the daemon sees them: `hostRoot` is the workspace directory on the host. */
export function sandboxMounts(hostRoot, userId, voice) {
  const person = `${hostRoot}/people/u-${userId}`;
  return [{ from: `${person}/files/${voice}`, to: SANDBOX_WORK }, { from: `${person}/home/${voice}`, to: SANDBOX_HOME }];
}

/** A mount as the daemon takes it. */
export const bindOf = ({ from, to, readOnly = false }) => `${from}:${to}${readOnly ? ":ro" : ""}`;

/**
 * The bind sources of a run. With `egressRoot` (the directory of the egress sockets on the host) the person's own socket directory comes third,
 * read-only.
 */
export function sandboxBinds(hostRoot, userId, voice, egressRoot = null) {
  return [...sandboxMounts(hostRoot, userId, voice).map(bindOf), ...(egressRoot ? [bindOf({ from: `${egressRoot}/${sandboxEgressDirName(userId)}`, to: SANDBOX_EGRESS_DIR, readOnly: true })] : [])];
}

/** The caps of a tenant's `workspace.jobs` as the daemon takes them. */
export const capsOf = (jobs) => ({ memory: jobs.memoryMb * MIB, nanoCpus: Math.round(jobs.cpus * 1e9), pids: SANDBOX_PIDS, tmpfs: SANDBOX_TMPFS_BYTES, logBytes: jobs.outputMb * MIB });

/**
 * The create body of one run. `binds` come from `sandboxBinds`, `caps` from `capsOf`. Only the keys the guard knows are present.
 * With `leaseToken` (a job's token, `SANDBOX_LEASE_TOKEN`) the environment carries it as `SANDBOX_LEASE_TOKEN_ENV`: the run's own way to lease the keys it was given, and only with the socket bound.
 * The command is `runtime` and its `code`, or the same already put together.
 * @param {{ image: string, runtime?: keyof typeof SANDBOX_RUNTIMES, code?: string, command?: string[], binds: string[], caps: ReturnType<typeof capsOf>, leaseToken?: string, offline?: boolean, check?: boolean }} run
 */
export function sandboxCreateBody({ image, runtime, code, command = [...SANDBOX_RUNTIMES[runtime], code], binds, caps, leaseToken, offline = false, check = false }) {
  return {
    Image: image,
    User: SANDBOX_USER,
    Labels: { [SANDBOX_LABEL]: "true", ...(offline ? { [SANDBOX_OFFLINE_LABEL]: "true" } : {}), ...(check ? { [SANDBOX_CHECK_LABEL]: "true" } : {}) },
    Env: offline ? [...SANDBOX_OFFLINE_ENV] : check ? [...SANDBOX_CHECK_ENV] : [...SANDBOX_ENV, ...(leaseToken ? [`${SANDBOX_LEASE_TOKEN_ENV}=${leaseToken}`] : [])],
    Cmd: command,
    WorkingDir: SANDBOX_WORK,
    HostConfig: {
      Binds: binds,
      NetworkMode: "none",
      AutoRemove: false,
      Init: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": SANDBOX_TMPFS_OPTIONS },
      PidsLimit: caps.pids,
      Memory: caps.memory,
      MemorySwap: caps.memory,
      NanoCpus: caps.nanoCpus,
      LogConfig: { Type: "json-file", Config: { "max-size": `${Math.max(1, Math.floor(caps.logBytes / MIB))}m`, "max-file": "1" } },
    },
  };
}

// The keys of a create body, which is all the guard allows: any other key, set or zero, is refused (a daemon reads `MaskedPaths: []` or a `Mounts` list as a weaker container).
const SAMPLE = sandboxCreateBody({ image: "i", runtime: "shell", code: "", binds: [], caps: capsOf({ cpus: 1, memoryMb: 1, outputMb: 1 }) });
export const SANDBOX_TOP_KEYS = new Set(Object.keys(SAMPLE));
export const SANDBOX_HOST_KEYS = new Set(Object.keys(SAMPLE.HostConfig));
