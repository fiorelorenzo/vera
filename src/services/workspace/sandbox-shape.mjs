// The one definition of a sandbox run's container (docs/servers/workspace.md, "Running code"): the workspace service builds its create body here and the sandbox
// guard (`src/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) judges the same shape, so what the service asks for and what the guard allows cannot drift.
//
// A run is one container of the sandbox image, as uid 1000 (the service's own, so the files it writes are the person's to move and trash), with no capability, no privilege
// gain, Docker's own seccomp profile, a read-only root, no network at all, and exactly two directories: the calling voice's folder read-write at `/work` and the person's
// home for that voice at `/home/sandbox`. The code is the command's own argument (`python3 -c`, `node -e`, `bash -c`), so nothing is staged on the host.

export const SANDBOX_LABEL = "com.vera.sandbox";
export const SANDBOX_PREFIX = (tenantId) => `vera-sandbox-${tenantId}--`;
export const SANDBOX_USER = "1000:1000";
/** The shape of a person's id (the head's user id, after `u-` in the directory name) and of a voice's name: what a bind source may hold, which the guard and the service both hold to. */
export const SANDBOX_PERSON = "[A-Za-z0-9][A-Za-z0-9_-]{0,63}";
export const SANDBOX_VOICE = "[A-Za-z0-9][A-Za-z0-9._-]{0,63}";
export const SANDBOX_WORK = "/work";
export const SANDBOX_HOME = "/home/sandbox";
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

/** The two bind sources of a run, as the daemon sees them: `hostRoot` is the workspace directory on the host. */
export function sandboxBinds(hostRoot, userId, voice) {
  const person = `${hostRoot}/people/u-${userId}`;
  return [`${person}/files/${voice}:${SANDBOX_WORK}`, `${person}/home/${voice}:${SANDBOX_HOME}`];
}

/** The caps of a tenant's `workspace.jobs` as the daemon takes them. */
export const capsOf = (jobs) => ({ memory: jobs.memoryMb * MIB, nanoCpus: Math.round(jobs.cpus * 1e9), pids: SANDBOX_PIDS, tmpfs: SANDBOX_TMPFS_BYTES, logBytes: jobs.outputMb * MIB });

/**
 * The create body of one run. `binds` come from `sandboxBinds`, `caps` from `capsOf`. Only the keys the guard knows are present.
 * @param {{ image: string, runtime: keyof typeof SANDBOX_RUNTIMES, code: string, binds: string[], caps: ReturnType<typeof capsOf> }} run
 */
export function sandboxCreateBody({ image, runtime, code, binds, caps }) {
  return {
    Image: image,
    User: SANDBOX_USER,
    Labels: { [SANDBOX_LABEL]: "true" },
    Env: [...SANDBOX_ENV],
    Cmd: [...SANDBOX_RUNTIMES[runtime], code],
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
