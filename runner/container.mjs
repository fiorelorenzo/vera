// A run's container (docs/develop/servers/run-container.md): every omp of the run, and every git that reads a checkout the run could write, is started
// in the runner image with the run's directories mounted at the same path as outside and nothing of the machine beside them. The runner stays
// outside, drives omp over the engine client's stdin and stdout, and removes what it started by name and by the run's label. The engine is held
// behind the runtime interface (`runtime.mjs`, `engineRuntime`); what is in this file of a run's directories and its git is the runner's.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { defineRuntime } from "./runtime.mjs";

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

/** A directory mounted where it is outside. */
const same = (path, readOnly = false) => ({ from: path, to: path, readOnly });

const mountOf = ({ from, to, readOnly }) => {
  for (const path of [from, to]) if (path.includes(",")) throw new Error(`${path} cannot be mounted: it has a comma`);
  return ["--mount", `type=bind,src=${from},dst=${to}${readOnly ? ",readonly" : ""}`];
};

function shape({ posture, limits, uid, gid }) {
  return [
    "--rm",
    "--user", `${uid}:${gid}`,
    "--read-only",
    "--pids-limit", String(limits.pids),
    "--shm-size", "1g",
    "--memory", limits.memory,
    ...POSTURES[posture],
    ...["/tmp", "/var/tmp"].flatMap((path) => ["--tmpfs", `${path}:exec`]),
    "--tmpfs", `/home/node:exec,uid=${uid},gid=${gid}`,
  ];
}

/**
 * The engine adapter of the runtime interface (`runtime.mjs`): containers of the `docker` or `podman` CLI on this machine, each gone when its
 * program ends, the caller attached to its stdin and stdout. A handle is the container's name. `session` and `holder` label every one, so a
 * runner started again removes what it left running.
 *
 * @param {object} args
 * @param {string} [args.engine]
 * @param {string} args.stateDir - a directory of the caller's own, never mounted: the environment files are written there.
 * @param {string} args.session
 * @param {string} [args.holder]
 */
export function engineRuntime({ engine = "docker", env: hostEnv, stateDir, session, holder, uid = process.getuid(), gid = process.getgid() }) {
  const label = `vera.run=${session}`;
  const client = engineEnv(hostEnv);
  /** The containers started here and not removed, each with its command line. */
  const started = new Map();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  /** Drops what is kept of containers that are gone, their environment files with it. */
  function forget(...names) {
    for (const name of names) {
      started.delete(name);
      rmSync(join(stateDir, `${name}.env`), { force: true });
    }
  }

  return defineRuntime(
    { attach: true, sweep: true, outbound: ["open"], takes: ["image", "command", "env", "secrets", "cwd", "stdin", "nested", "mounts", "limits"], limits: ["memory", "pids"] },
    {
      forget,
      create({ image, command, env = {}, secrets = {}, cwd, stdin = false, nested = false, mounts = [], limits, outbound }) {
        const name = `vera-run-${randomUUID()}`;
        const envFile = join(stateDir, `${name}.env`);
        // Every variable goes through a file, so no key of the run is on a command line.
        const lines = Object.entries({ ...env, ...secrets }).map(([key, value]) => {
          if (/[\r\n]/.test(value)) throw new Error(`${key} has a line break, which a container's environment file cannot carry`);
          return `${key}=${value}`;
        });
        const network = outbound ? (outbound.open === true ? [] : ["--network", outbound.open]) : ["--network", "none"];
        const args = ["run", ...(stdin ? ["-i"] : []), "--name", name, "--label", label, ...(holder ? ["--label", `vera.owner=${holder}`] : []), ...shape({ posture: nested ? "nested" : "strict", limits, uid, gid }), ...network, ...mounts.flatMap(mountOf), "--env-file", envFile, ...(cwd ? ["--workdir", cwd] : []), image, ...command];
        writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
        started.set(name, args);
        return name;
      },
      attach: (name) => ({ command: engine, args: started.get(name), env: client, cwd: stateDir }),
      /** Removes containers and their environment files; one that is gone already is no error. */
      async destroy(...names) {
        if (!names.length) return;
        await promisify(execFile)(engine, ["rm", "--force", ...names], { env: client }).catch(() => {});
        forget(...names);
      },
      /** Every container of this session: the ones the engine holds, a runner before this one's included, and the ones started here. */
      async list() {
        const { stdout } = await promisify(execFile)(engine, ["ps", "--all", "--quiet", "--filter", `label=${label}`], { env: client });
        return [...stdout.split("\n").filter(Boolean), ...started.keys()];
      },
    },
  );
}

/**
 * The container of one run.
 *
 * @param {object} args
 * @param {string} args.image
 * @param {string} args.id - the run's session: what its containers are labelled with, so a runner started again removes what it left running.
 * @param {string} [args.owner] - the runner's own directory, the other label: two runners that share an engine remove only their own.
 * @param {string} [args.installation] - the Vera the card is worked for, which the runtime records as the tenant it belongs to.
 * @param {string} args.runDir - the run's directory, mounted and writable by the run.
 * @param {string} args.worktree - the card's checkout, mounted and writable by the run.
 * @param {string} args.stateDir - the runner's own directory for this run, never mounted: the environment files are written there.
 * @param {string} [args.nativesDir] - filled by the runner before a run (an omp outside unpacks its addon there) and read-only in every run: the
 *   runs of a machine share it, and one that could write it would choose the code the next one loads.
 * @param {"strict" | "nested"} [args.posture]
 * @param {string} [args.memory]
 * @param {string} [args.network] - the engine's network a run's processes and its checks are opened to; unset, the engine's default.
 */
export function createRunContainer({ engine = "docker", image, id, owner, installation = "local", runDir, worktree, stateDir, nativesDir, posture = "strict", memory = "8g", network, uid = process.getuid(), gid = process.getgid(), env: hostEnv }) {
  if (!Object.hasOwn(POSTURES, posture)) throw new Error(`there is no posture ${posture}`);
  // The subordinate ids of nested containers are the image's, and name the user 1000.
  if (posture === "nested" && uid !== 1000) throw new Error(`the nested posture needs the run to be user 1000, and this runner is user ${uid}`);
  const tmpDir = join(runDir, "tmp");
  const containers = engineRuntime({ engine, env: hostEnv, stateDir, session: id, holder: owner, uid, gid });
  const open = { open: network || true };

  /** One command of the run in a container of its own, as the process to start. The run and its checks are opened to the network; `closed` leaves the runtime's default. */
  function command({ command: inner, args = [], env = {}, cwd }, { interactive = true, mounts = [same(runDir), same(worktree), ...(nativesDir ? [same(nativesDir, true)] : [])], closed = false, use = "card-run" } = {}) {
    const name = containers.create({
      owner: { tenant: installation, person: null, use },
      image,
      command: [inner, ...args],
      // The run's environment holds its keys.
      secrets: env,
      cwd,
      stdin: interactive,
      nested: posture === "nested",
      mounts,
      limits: { memory, pids: 8192 },
      outbound: closed ? undefined : open,
    });
    return { ...containers.attach(name), name, cleanup: () => containers.destroy(name) };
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
      return command({ command: "sh", args: ["-c", clone, "check", worktree, dir, head, script], env: { HOME: "/home/node" }, cwd: dir }, { interactive: false, mounts: [same(worktree, true), same(dir)], use: "check" });
    },

    /** The image's own omp, with nothing of a run in reach, unpacks its native addon into the natives directory, which every run only reads. */
    async unpack() {
      const run = command({ command: IMAGE_OMP, args: ["config", "list"], env: { HOME: "/home/node", PI_NATIVES_DIR: nativesDir }, cwd: "/home/node" }, { interactive: false, mounts: [same(nativesDir)], closed: true });
      try {
        await promisify(execFile)(run.command, run.args, { env: run.env, cwd: run.cwd, timeout: 120_000 });
      } finally {
        await run.cleanup();
      }
    },

    /** Removes every container of this run: the ones started here and the ones a runner killed before this one left. */
    async reap() {
      await containers.destroy(...(await containers.list()));
    },

    /** git on a checkout the run has written, synchronously: for what `startRun` does to it before a start, which writes (the sparse checkout of `hideHarnessFiles`). */
    git(args, { cwd = worktree } = {}) {
      const run = command(gitArgs(args, cwd), { interactive: false, mounts: [same(cwd)], closed: true });
      try {
        return execFileSync(run.command, run.args, { env: run.env, cwd: run.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
      } finally {
        containers.forget(run.name);
      }
    },

    /** The same, trimmed and awaited: `inspect` of `createCheckouts`. The checkout is read-only here. */
    async inspect(args, { cwd }) {
      const run = command(gitArgs(args, cwd), { interactive: false, mounts: [same(cwd, true)], closed: true });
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
