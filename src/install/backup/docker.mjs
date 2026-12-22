// Every call a backup or a restore makes to the Docker engine and to the tools it shells out to, in one place, so the sequences in
// `run.mjs` and `restore.mjs` are tested against a fake of this object and the proof against a real engine uses the same code.
//
// Nothing here is a shell: each call is `docker` and an argument list. A value that must not be seen on a command line (a database password)
// is passed to the child by NAME in its environment (`-e NAME`), never as an argument.
import { spawn as nodeSpawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { volumeReadArgs } from "./helper.mjs";

const TAIL = 600;
const tailOf = (text) => String(text).trim().split("\n").slice(-4).join(" ").slice(-TAIL);

/** What a child process is: its output as an async iterable that throws at the end if it failed, and a way to wait for it. */
function watch(child, what, okCodes = [0]) {
  let stderr = "";
  child.stderr?.on("data", (d) => { stderr = (stderr + d).slice(-4096); });
  const closed = new Promise((resolve) => {
    child.on("error", (err) => resolve({ code: 127, error: err }));
    child.on("close", (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  const check = async () => {
    const { code, error, signal } = await closed;
    if (!okCodes.includes(code)) throw new Error(`${what} failed (${error ? error.message : signal ? `stopped by ${signal}` : `exit ${code}`})${stderr ? `: ${tailOf(stderr)}` : ""}`);
  };
  return { closed, check, stderr: () => stderr };
}

/**
 * @param {{ bin?: string, spawn?: typeof nodeSpawn, env?: NodeJS.ProcessEnv }} [options]
 */
export function createDocker({ bin = "docker", spawn = nodeSpawn, env = process.env } = {}) {
  const base = (extra) => ({ ...env, ...extra });

  /** Runs to completion; never throws: `{ code, stdout, stderr }`. */
  function run(args, { input, env: childEnv, cmd = bin, cwd } = {}) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { env: base(childEnv), cwd, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (err) => resolve({ code: 127, stdout, stderr: err.message }));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
  }

  /** `run`, but a non-zero exit throws with what the tool said. */
  async function must(args, what, opts) {
    const r = await run(args, opts);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${tailOf(r.stderr || r.stdout)}`);
    return r;
  }

  /** A child whose stdout is the bytes of an entry. Reading it to the end throws when the child failed; `onExit(code)` is called with the exit code of one that did not. */
  function source(args, what, { env: childEnv, cmd = bin, cwd, okCodes, onExit } = {}) {
    const child = spawn(cmd, args, { env: base(childEnv), cwd, stdio: ["ignore", "pipe", "pipe"] });
    const w = watch(child, what, okCodes);
    return (async function* read() {
      // A child closes its stdout a moment before it exits: only a reader that stops early ends it. Ending one that had
      // said everything turned its exit 0 into "stopped by SIGTERM" whenever the box was busy (restore.test.mjs).
      let drained = false;
      try {
        for await (const chunk of child.stdout) yield chunk;
        drained = true;
      } finally {
        if (!drained && child.exitCode === null && !child.killed) child.kill("SIGTERM");
      }
      await w.check();
      // A code the reader accepted that is not 0 (tar's 1: a file changed while it was read) is told to whoever asked to hear of it.
      if (onExit) onExit((await w.closed).code);
    })();
  }

  /** A child that reads an entry's bytes on its stdin. Resolves when it exited 0 and took every byte. */
  async function sink(args, what, readable, { env: childEnv, cmd = bin, cwd } = {}) {
    const child = spawn(cmd, args, { env: base(childEnv), cwd, stdio: ["pipe", "ignore", "pipe"] });
    const w = watch(child, what);
    let writeError = null;
    try {
      await pipeline(readable, child.stdin);
    } catch (err) {
      writeError = err;
    }
    await w.check();
    if (writeError) throw writeError;
  }

  const api = {
    run,
    must,
    source,
    sink,

    /** The volume's labels, or null when it does not exist. */
    async volumeLabels(name) {
      const r = await run(["volume", "inspect", "--format", "{{json .Labels}}", "--", name]);
      if (r.code !== 0) return null;
      return JSON.parse(r.stdout.trim() || "null") ?? {};
    },
    async createVolume(name, labels = {}) {
      await must(["volume", "create", ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]), "--", name], `creating the volume ${name}`);
    },
    /** Volume names carrying every one of `labels`. */
    async listVolumes(labels) {
      const r = await must(["volume", "ls", "--quiet", ...Object.entries(labels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`])], "listing volumes");
      return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    },
    /** Names of the running containers that mount the volume. */
    async containersUsing(volume) {
      const r = await must(["ps", "--filter", `volume=${volume}`, "--format", "{{.Names}}"], `finding what uses ${volume}`);
      return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    },
    /** Names of the running containers carrying every one of `labels`. */
    async runningWithLabels(labels) {
      const r = await must(["ps", ...Object.entries(labels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]), "--format", "{{.Names}}"], "listing containers");
      return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    },
    /**
     * What the engine says a container is: `{ status, image }` (`status` is `running`, `exited`, `created`, `paused`, `restarting` ...; `image` the reference it was created from, as written
     * in compose.yml), or null when there is no such container. A refusal or an engine that does not answer is an error, never a "no".
     */
    async stateOf(name) {
      const r = await run(["container", "inspect", "--format", "{{.State.Status}}\t{{.Config.Image}}", "--", name]);
      if (r.code !== 0) {
        if (/no such (container|object)/i.test(r.stderr)) return null;
        throw new Error(`reading the state of ${name} failed (exit ${r.code}): ${tailOf(r.stderr || r.stdout)}`);
      }
      const [status, image] = r.stdout.trim().split("\t");
      return { status, image };
    },
    async isRunning(name) {
      const r = await run(["container", "inspect", "--format", "{{.State.Running}}", "--", name]);
      return r.code === 0 && r.stdout.trim() === "true";
    },
    /** The container's health (`healthy`, `starting`, `unhealthy`), or `none` when its image has no check or it does not exist. */
    async healthOf(name) {
      const r = await run(["container", "inspect", "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", "--", name]);
      return r.code === 0 ? r.stdout.trim() : "none";
    },
    async stop(names) {
      if (names.length) await must(["stop", "--time", "30", ...names], `stopping ${names.join(", ")}`);
    },
    async start(names) {
      if (names.length) await must(["start", ...names], `starting ${names.join(", ")}`);
    },
    async removeContainers(names) {
      if (names.length) await run(["rm", "--force", ...names]);
    },
  };

  /**
   * The files of a volume as a tar stream, read through a throwaway container that mounts it read-only. Root inside it, with only the capability
   * that lets root read a file another user made 0600, and no network (`helper.mjs`, the one definition of it: the Settings guard allows exactly that shape). Mounted at /vol,
   * not /data: the image may be the database's, which declares volumes under /data.
   */
  api.tarVolumeOut = (volume, image, { onExit } = {}) => source(volumeReadArgs(volume, image), `reading the volume ${volume}`, { okCodes: [0, 1], onExit });

  /** Which of `paths` exist under the host directory `where`, asked through a container that mounts it (a directory this process does not see itself). */
  api.pathsPresent = async (where, image, paths) => {
    const r = await run(["run", "--rm", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--mount", `type=bind,src=${where},dst=/vol,readonly`, "--entrypoint", "sh", image, "-c", 'for p in "$@"; do [ -e "/vol/$p" ] && echo "$p"; done; true', "sh", ...paths]);
    // A path that is not there is a container that did not start (the engine refuses a bind of a directory that does not exist): nothing to carry. A guard's refusal is not that.
    if (r.code !== 0 && /docker-guard:/.test(r.stderr)) throw new Error(`reading ${where} was refused: ${tailOf(r.stderr)}`);
    return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
  };

  /**
   * Some paths of a directory this process cannot read itself (a directory of another home) as a tar, through a throwaway container that mounts it
   * read-only: `where` is a host directory. Exit 1 of tar ("a file changed while it was read") is a warning, as for a local tar.
   */
  api.tarPathsOut = (where, image, { paths = ["."], excludes = [], what = String(where), onExit } = {}) => source(
    ["run", "--rm", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--mount", `type=bind,src=${where},dst=/vol,readonly`, "--entrypoint", "tar", image, "-C", "/vol", "--numeric-owner", ...excludes.map((e) => `--exclude=${e}`), "-cf", "-", "--", ...paths],
    `reading ${what}`,
    { okCodes: [0, 1], onExit },
  );

  /**
   * Empties a volume and unpacks a tar stream into it, owners and modes as they were. `owner` (a uid) makes everything in the volume that user's afterwards: a
   * directory imported from another machine belongs to whoever runs the thing that reads it here.
   */
  api.tarVolumeIn = (volume, image, readable, { owner } = {}) => sink(
    ["run", "--rm", "-i", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER", "--security-opt", "no-new-privileges:true", "-v", `${volume}:/vol`, "--entrypoint", "sh", image, "-c", 'find /vol -mindepth 1 -delete && tar -C /vol --numeric-owner -xpf - && if [ -n "$1" ]; then chown -R "$1:$1" /vol; fi', "sh", owner === undefined ? "" : String(Number(owner))],
    `writing the volume ${volume}`,
    readable,
  );

  /** An empty volume is emptied; a volume is not deleted. */
  api.emptyVolume = (volume, image, { keep } = {}) => api.must(
    ["run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges:true", "-v", `${volume}:/vol`, "--entrypoint", "sh", image, "-c", `find /vol -mindepth 1 -maxdepth 1 ${keep ? `! -name '${keep}' ` : ""}-exec rm -rf {} +`],
    `emptying the volume ${volume}`,
  );

  return api;
}
