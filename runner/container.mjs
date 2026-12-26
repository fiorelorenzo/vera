// A run's container (docs/develop/servers/run-container.md): every omp of the run, and every git that reads a checkout the run could write, is started
// in the runner image with the run's directories mounted at the same path as outside and nothing of the machine beside them. The runner stays
// outside, drives omp over the engine client's stdin and stdout, and removes what it started by name and by the run's label.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

/** Where the image puts them. */
export const IMAGE_OMP = "/opt/vera/omp/omp";
export const IMAGE_GATE = "/opt/vera/gate.mjs";

export const POSTURES = Object.freeze({
  strict: ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
  nested: ["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined", "--security-opt", "systempaths=unconfined", "--device", "/dev/fuse", "--device", "/dev/net/tun"],
});

/** git that runs no hook and no monitor a checkout's configuration could name. */
const SAFE_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** What the engine's client is started with: enough to find itself and its daemon, and nothing that reaches the container. */
const engineEnv = (env = process.env) =>
  Object.fromEntries(["PATH", "HOME", "XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"].filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));

const bind = (path, mode = "") => {
  if (path.includes(",")) throw new Error(`${path} cannot be mounted: it has a comma`);
  return ["--mount", `type=bind,src=${path},dst=${path}${mode}`];
};

function shape({ posture, memory, uid, gid }) {
  return [
    "--rm",
    "--user", `${uid}:${gid}`,
    "--read-only",
    "--pids-limit", "8192",
    "--shm-size", "1g",
    "--memory", memory,
    ...POSTURES[posture],
    ...["/tmp", "/var/tmp"].flatMap((path) => ["--tmpfs", `${path}:exec`]),
    "--tmpfs", `/home/node:exec,uid=${uid},gid=${gid}`,
  ];
}

/**
 * The container of one run.
 *
 * @param {object} args
 * @param {string} args.image
 * @param {string} args.id - the run's session: what its containers are labelled with, so a runner started again removes what it left running.
 * @param {string} [args.owner] - the runner's own directory, the other label: two runners that share an engine remove only their own.
 * @param {string} args.runDir - the run's directory, mounted and writable by the run.
 * @param {string} args.worktree - the card's checkout, mounted and writable by the run.
 * @param {string} args.stateDir - the runner's own directory for this run, never mounted: the environment files are written there.
 * @param {string} [args.nativesDir] - filled by the runner before a run (an omp outside unpacks its addon there) and read-only in every run: the
 *   runs of a machine share it, and one that could write it would choose the code the next one loads.
 * @param {"strict" | "nested"} [args.posture]
 * @param {string} [args.memory]
 * @param {string} [args.network]
 * @param {string[]} [args.mounts] - further `--mount` values, the cache volumes among them.
 */
export function createRunContainer({ engine = "docker", image, id, owner, runDir, worktree, stateDir, nativesDir, posture = "strict", memory = "8g", network, mounts = [], uid = process.getuid(), gid = process.getgid(), env: hostEnv }) {
  if (!Object.hasOwn(POSTURES, posture)) throw new Error(`there is no posture ${posture}`);
  // The subordinate ids of nested containers are the image's, and name the user 1000.
  if (posture === "nested" && uid !== 1000) throw new Error(`the nested posture needs the run to be user 1000, and this runner is user ${uid}`);
  const label = `vera.run=${id}`;
  const client = engineEnv(hostEnv);
  const tmpDir = join(runDir, "tmp");
  const names = new Set();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  /** `engine run ...` for one command of the run. The environment goes through a file, so no key of the run is on a command line. */
  function command({ command: inner, args = [], env = {}, cwd }, { interactive = true, mounted = [...bind(runDir), ...bind(worktree), ...(nativesDir ? bind(nativesDir, ",readonly") : []), ...mounts.flatMap((mount) => ["--mount", mount])], network: net = network } = {}) {
    const name = `vera-run-${randomUUID()}`;
    const envFile = join(stateDir, `${name}.env`);
    const lines = Object.entries(env).map(([key, value]) => {
      if (/[\r\n]/.test(value)) throw new Error(`${key} has a line break, which a container's environment file cannot carry`);
      return `${key}=${value}`;
    });
    writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    names.add(name);
    return {
      command: engine,
      args: ["run", ...(interactive ? ["-i"] : []), "--name", name, "--label", label, ...(owner ? ["--label", `vera.owner=${owner}`] : []), ...shape({ posture, memory, uid, gid }), ...(net ? ["--network", net] : []), ...mounted, "--env-file", envFile, ...(cwd ? ["--workdir", cwd] : []), image, inner, ...args],
      env: client,
      cwd: stateDir,
      cleanup: () => remove([name]),
    };
  }

  /** Removes containers and their environment files; one that is gone already is no error. */
  async function remove(list) {
    if (!list.length) return;
    await promisify(execFile)(engine, ["rm", "--force", ...list], { env: client }).catch(() => {});
    for (const name of list) {
      names.delete(name);
      rmSync(join(stateDir, `${name}.env`), { force: true });
    }
  }

  const gitArgs = (args, cwd) => ({ command: "git", args: [...SAFE_GIT, ...args], cwd, env: { HOME: "/home/node", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } });

  return {
    binary: IMAGE_OMP,
    gate: IMAGE_GATE,
    tmpDir,
    command,

    /**
     * The project's check `script` on the commit `head` alone: a fresh clone of the checkout in `dir`, a directory of its own, so that nothing
     * uncommitted or ignored counts, and nothing of the run's directory (its token) is in reach. The command of the container and its cleanup.
     */
    check({ script, head, dir }) {
      const clone = `git -c core.hooksPath=/dev/null clone --quiet --no-hardlinks "$1" "$2/repo" && git -C "$2/repo" checkout --quiet --detach "$3" && cd "$2/repo" && exec sh -c "$4"`;
      return command({ command: "sh", args: ["-c", clone, "check", worktree, dir, head, script], env: { HOME: "/home/node" }, cwd: dir }, { interactive: false, mounted: [...bind(worktree, ",readonly"), ...bind(dir)] });
    },

    /** The image's own omp, with nothing of a run in reach, unpacks its native addon into the natives directory, which every run only reads. */
    async unpack() {
      const run = command({ command: IMAGE_OMP, args: ["config", "list"], env: { HOME: "/home/node", PI_NATIVES_DIR: nativesDir }, cwd: "/home/node" }, { interactive: false, mounted: bind(nativesDir), network: "none" });
      try {
        await promisify(execFile)(run.command, run.args, { env: run.env, cwd: run.cwd, timeout: 120_000 });
      } finally {
        await run.cleanup();
      }
    },

    /** Removes every container of this run: the ones started here and the ones a runner killed before this one left. */
    async reap() {
      const { stdout } = await promisify(execFile)(engine, ["ps", "--all", "--quiet", "--filter", `label=${label}`], { env: client });
      await remove([...stdout.split("\n").filter(Boolean), ...names]);
    },

    /** git on a checkout the run has written, synchronously: for what `startRun` does to it before a start, which writes (the sparse checkout of `hideHarnessFiles`). */
    git(args, { cwd = worktree } = {}) {
      const run = command(gitArgs(args, cwd), { interactive: false, mounted: bind(cwd), network: "none" });
      try {
        return execFileSync(run.command, run.args, { env: run.env, cwd: run.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
      } finally {
        const name = run.args[run.args.indexOf("--name") + 1];
        names.delete(name);
        rmSync(join(stateDir, `${name}.env`), { force: true });
      }
    },

    /** The same, trimmed and awaited: `inspect` of `createCheckouts`. The checkout is read-only here. */
    async inspect(args, { cwd }) {
      const run = command(gitArgs(args, cwd), { interactive: false, mounted: bind(cwd, ",readonly"), network: "none" });
      try {
        const { stdout } = await promisify(execFile)(run.command, run.args, { env: run.env, cwd: run.cwd, maxBuffer: 16 * 1024 * 1024 });
        return stdout.trim();
      } finally {
        await run.cleanup();
      }
    },

    /**
     * The run writes its own directory, and the runner writes there before the next start: a link the run planted in the way is removed, never
     * followed to a file of the machine. Called once the run's containers are gone.
     */
    unlinkPlanted(paths) {
      for (const path of paths) {
        let at = runDir;
        for (const part of relative(runDir, path).split(sep)) {
          at = join(at, part);
          let stat;
          try {
            stat = lstatSync(at);
          } catch (error) {
            if (error.code === "ENOENT") break;
            throw error;
          }
          if (stat.isSymbolicLink()) {
            rmSync(at, { force: true });
            break;
          }
        }
      }
    },
  };
}
