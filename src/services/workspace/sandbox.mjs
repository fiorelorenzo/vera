// The run tool of the workspace service: code in a container of its own, on the calling voice's folder (docs/servers/workspace.md, "Running code").
//
// One container per call, from the sandbox image, started through the sandbox guard (`docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) and never the daemon's own socket. The voice's folder is
// mounted read-write, the person's home for that voice beside it, and nothing else: no network (the egress socket of LOR-1206 is not in place), no capability, no privilege. What the run
// deletes or rewrites goes to the person's trash (`run-snapshot.mjs`). Whatever the call started is gone when it ends: the container is killed on a timeout and always removed, and a container
// left by a service that died is removed when the next one starts (`sweep`).
//
// Who runs comes only from the signed identity (`caller`), as for the file tools; the caps are the tenant's `workspace.jobs`, which the guard enforces too.
import { randomBytes } from "node:crypto";
import { SANDBOX_LABEL, SANDBOX_MAX_CODE_BYTES, SANDBOX_PREFIX, SANDBOX_RUNTIMES, capsOf, sandboxBinds, sandboxCreateBody } from "./sandbox-shape.mjs";

/** What a run's answer carries of each stream: the end of it, where an error is. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;
/** How long a killed container is given to report that it stopped before it is removed anyway. */
const KILL_GRACE_MS = 15_000;

const fail = (error) => ({ ok: false, error });

/**
 * @param {{
 *   workspace: ReturnType<typeof import("./workspace.mjs").createWorkspace>,
 *   docker: ReturnType<typeof import("./docker-api.mjs").dockerClient>,
 *   tenantId: string,
 *   image: string | null,
 *   hostRoot: string,
 *   jobs: { cpus: number, memoryMb: number, timeoutSeconds: number, outputMb: number, homeMb: number, concurrentPerPerson: number, totalMemoryMb: number },
 *   log?: (event: object) => void,
 * }} options `hostRoot` is the workspace directory as the daemon sees it on the host (the service's own `WORKSPACE_DIR` is where this container mounts it).
 */
export function createSandbox({ workspace, docker, tenantId, image, hostRoot, jobs, log = () => {} }) {
  const caps = capsOf(jobs);
  const prefix = SANDBOX_PREFIX(tenantId);
  /** Runs going now: by person (a count), by person and voice (one at a time: two would snapshot each other's changes) and the containers to remove on shutdown. */
  const perPerson = new Map();
  const voices = new Set();
  const live = new Set();
  let memoryInUse = 0;

  const release = (userId, key) => {
    perPerson.set(userId, (perPerson.get(userId) ?? 1) - 1);
    if (perPerson.get(userId) <= 0) perPerson.delete(userId);
    voices.delete(key);
    memoryInUse -= caps.memory;
  };

  /** Stops and removes one container, whatever state it is in; a failure is logged, never thrown over the answer. */
  async function discard(id) {
    try {
      await docker.remove(id);
    } catch (error) {
      log({ level: "warn", msg: "a sandbox container could not be removed", id, error: error.message });
    } finally {
      live.delete(id);
    }
  }

  function argsProblem({ runtime, code, timeoutSeconds }) {
    if (typeof runtime !== "string" || !Object.hasOwn(SANDBOX_RUNTIMES, runtime)) return `runtime is one of ${Object.keys(SANDBOX_RUNTIMES).join(", ")}`;
    if (typeof code !== "string" || code.trim() === "") return "code must be a non-empty string";
    if (code.includes("\0")) return "code must not contain a NUL byte";
    if (Buffer.byteLength(code) > SANDBOX_MAX_CODE_BYTES) return `code is at most ${SANDBOX_MAX_CODE_BYTES} bytes: put a longer script in a file of your folder and run that`;
    if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1)) return "timeoutSeconds must be a positive integer";
    if (timeoutSeconds > jobs.timeoutSeconds) return `timeoutSeconds is above this installation's limit of ${jobs.timeoutSeconds} seconds`;
    return null;
  }

  /** The container's life: created, started, waited on until it ends or the time is up (then killed), read, and removed whatever happened. Fills `outcome`. */
  async function execute({ runtime, code, voice, userId, seconds }, outcome) {
    let container = null;
    let timer = null;
    try {
      container = await docker.create(`${prefix}${randomBytes(6).toString("hex")}`, sandboxCreateBody({ image, runtime, code, binds: sandboxBinds(hostRoot, userId, voice), caps }));
      live.add(container);
      await docker.start(container);
      const stopped = docker.wait(container);
      const limit = new Promise((resolve) => {
        timer = setTimeout(() => {
          outcome.timedOut = true;
          docker.kill(container).catch(() => {});
          resolve(null);
        }, seconds * 1000);
      });
      outcome.exitCode = await Promise.race([stopped, limit]);
      // Out of time: the kill has gone out, and the container reports its exit or, failing that, is removed below without one.
      if (outcome.timedOut) {
        let grace;
        outcome.exitCode = await Promise.race([stopped, new Promise((resolve) => (grace = setTimeout(resolve, KILL_GRACE_MS, null)))]).catch(() => null);
        clearTimeout(grace);
      }
      Object.assign(outcome, await docker.logs(container, { tailBytes: OUTPUT_TAIL_BYTES }));
    } catch (error) {
      outcome.error = error.message;
      log({ level: "warn", msg: "a sandbox run failed", voice, error: error.message });
    } finally {
      clearTimeout(timer);
      if (container) await discard(container);
    }
  }

  return {
    /**
     * Runs `code` with `runtime` on the calling voice's folder and answers with what it printed, how it ended and what it did to the files.
     * @param {{ userId: string, voice?: string }} caller
     */
    async run(caller, { runtime, code, timeoutSeconds } = {}) {
      if (!caller?.voice) return fail("a run belongs to a voice: the Files page runs nothing");
      const problem = argsProblem({ runtime, code, timeoutSeconds });
      if (problem) return fail(problem);
      if (!image) return fail("this installation has no sandbox image: its release names none and the tenant file sets none");
      const { userId, voice } = caller;
      const key = `${userId}/${voice}`;
      if (voices.has(key)) return fail("a run of this voice is still going: wait for it to end");
      if ((perPerson.get(userId) ?? 0) >= jobs.concurrentPerPerson) return fail(`${jobs.concurrentPerPerson} runs of yours are going already: wait for one to end`);
      if (memoryInUse + caps.memory > jobs.totalMemoryMb * 1024 ** 2) return fail("every run the machine has memory for is going: try again in a moment");
      perPerson.set(userId, (perPerson.get(userId) ?? 0) + 1);
      voices.add(key);
      memoryInUse += caps.memory;
      try {
        const begun = await workspace.beginRun(caller, { homeBytes: jobs.homeMb * 1024 ** 2 });
        if (!begun.ok) return begun;
        const started = Date.now();
        const outcome = { exitCode: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, error: null };
        await execute({ runtime, code, voice, userId, seconds: timeoutSeconds ?? jobs.timeoutSeconds }, outcome);
        const settled = await workspace.endRun(begun.run);
        if (outcome.error && outcome.exitCode === null && !outcome.timedOut) return fail(`the sandbox could not run this: ${outcome.error}`);
        return {
          ok: true,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          durationMs: Date.now() - started,
          stdout: outcome.stdout.toString("utf8"),
          stderr: outcome.stderr.toString("utf8"),
          stdoutBytes: outcome.stdoutBytes,
          stderrBytes: outcome.stderrBytes,
          outputTruncated: outcome.stdoutBytes > outcome.stdout.length || outcome.stderrBytes > outcome.stderr.length,
          // Under the init process a daemon does not mark a process the memory limit killed as such: all there is of it is the exit code.
          ...(outcome.exitCode === 137 && !outcome.timedOut ? { hint: `exit 137: the process was killed, most likely for passing the memory limit of ${jobs.memoryMb} MiB` } : {}),
          ...(outcome.error ? { warning: `the run's output could not be read in full: ${outcome.error}` } : {}),
          files: settled.ok
            ? {
                created: settled.created,
                modified: settled.modified,
                deleted: settled.deleted,
                counts: settled.counts,
                trash: settled.trashed,
                ...(settled.unprotected.length ? { rewrittenInPlaceWithoutBackup: settled.unprotected } : {}),
                usedBytes: settled.usedBytes,
                quotaBytes: settled.quotaBytes,
              }
            : { error: settled.error },
        };
      } finally {
        release(userId, key);
      }
    },

    /** Removes every sandbox container the daemon holds: what a service that died mid-run left behind. */
    async sweep() {
      for (const id of await docker.labelled(`${SANDBOX_LABEL}=true`)) await discard(id);
    },

    /** Removes the containers of the runs going now (the service is stopping). */
    async stopAll() {
      await Promise.all([...live].map(discard));
    },
  };
}
