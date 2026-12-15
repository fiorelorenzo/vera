// The run tool of the workspace service: code in a container of its own, on the calling voice's folder (docs/servers/workspace.md, "Running code").
//
// One container per call, from the sandbox image, started through the sandbox guard (`docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) and never the daemon's own socket. The voice's folder is
// mounted read-write, the person's home for that voice beside it, and, where the installation runs the sandbox egress service, the directory of the person's own egress socket, read-only. No
// network interface, no capability, no privilege. What the run deletes or rewrites goes to the person's trash (`run-snapshot.mjs`). Whatever the call started is gone when it ends: the container
// is killed on a timeout and always removed, and a container left by a service that died is removed when the next one starts (`sweep`).
//
// Who runs comes only from the signed identity (`caller`), as for the file tools; the caps are the tenant's `workspace.jobs`, which the guard enforces too.
import { randomBytes } from "node:crypto";
import { SANDBOX_LABEL, SANDBOX_MAX_CODE_BYTES, SANDBOX_PREFIX, SANDBOX_RUNTIMES, capsOf, sandboxBinds, sandboxCreateBody } from "./sandbox-shape.mjs";

/** What a run's answer carries of each stream: the end of it, where an error is. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;
/** How long a killed container is given to report that it stopped before it is removed anyway. */
const KILL_GRACE_MS = 15_000;
/** How often a run's use of the disk is measured (and never more often than four times the last measurement took), and how many times a container's removal is tried before the call fails. */
const WATCH_MS = 5000;
const REMOVE_TRIES = 4;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fail = (error) => ({ ok: false, error });

/**
 * @param {{
 *   workspace: ReturnType<typeof import("./workspace.mjs").createWorkspace>,
 *   docker: ReturnType<typeof import("./docker-api.mjs").dockerClient>,
 *   tenantId: string,
 *   image: string | null,
 *   hostRoot: string,
 *   egress?: { root: string, control: { ensure: (who: { userId: string, email: string }) => Promise<{ ok: boolean, error?: string }> } } | null,
 *   jobs: { cpus: number, memoryMb: number, timeoutSeconds: number, outputMb: number, homeMb: number, concurrentPerPerson: number, totalMemoryMb: number },
 *   log?: (event: object) => void,
 *   watchMs?: number, removeRetryMs?: number, stuckRetryMs?: number,
 * }} options `hostRoot` is the workspace directory as the daemon sees it on the host (the service's own `WORKSPACE_DIR` is where this container mounts it). `egress.root` is the directory of the
 * egress sockets as the daemon sees it on the host, and `egress.control` is how the egress service is asked to have a person's socket ready; without `egress` a run has no way out at all.
 */
export function createSandbox({ workspace, docker, tenantId, image, hostRoot, egress = null, jobs, log = () => {}, watchMs = WATCH_MS, removeRetryMs = 500, stuckRetryMs = 30_000 }) {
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

  /** Containers that would not be removed: by id, with the run whose voice stays locked (and whose settling waits) until one goes. */
  const stuck = new Map();
  let stuckTimer = null;

  /** Removes one container, trying a few times; `true` when it is gone. A container that is not removed stays in `live`. */
  async function discard(id, { tries = REMOVE_TRIES } = {}) {
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        await docker.remove(id);
        live.delete(id);
        return true;
      } catch (error) {
        log({ level: "warn", msg: "a sandbox container could not be removed", id, attempt, error: error.message });
        if (attempt < tries) await nap(removeRetryMs * attempt);
      }
    }
    return false;
  }

  /** A container that would not go keeps its person's slot, its voice's lock and its memory until a later try removes it: the voice's files stay closed to every tool and to the next run. */
  function hold(id, run, userId, key) {
    stuck.set(id, { run, userId, key });
    stuckTimer ??= setInterval(async () => {
      for (const [stuckId, entry] of [...stuck]) {
        if (!(await discard(stuckId, { tries: 1 }))) continue;
        stuck.delete(stuckId);
        const settled = await workspace.endRun(entry.run);
        if (!settled.ok) log({ level: "error", msg: "a late run could not be settled: its snapshot is kept", snapshot: settled.snapshot, error: settled.error });
        release(entry.userId, entry.key);
      }
      if (stuck.size === 0) {
        clearInterval(stuckTimer);
        stuckTimer = null;
      }
    }, stuckRetryMs);
    stuckTimer.unref();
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

  /**
   * The container's life: created, started, waited on until it ends or the time is up (then killed), read, and removed whatever happened. While it goes the disk is measured, and the run is
   * killed when the person's files pass their quota or the home passes its limit. Fills `outcome` and sets `outcome.container` when the container could not be removed.
   */
  async function execute({ runtime, code, voice, userId, email, seconds, run }, outcome) {
    let container = null;
    let timer = null;
    const watch = { stopped: false, timer: null, wake: null };
    let watching = Promise.resolve();
    try {
      // The person's socket is made ready first: a service that does not answer, or that cannot make it, costs the run its network and nothing else, and the answer says so.
      let egressRoot = null;
      if (egress) {
        const ready = await egress.control.ensure({ userId, email });
        if (ready.ok) egressRoot = egress.root;
        else {
          outcome.noNetwork = ready.error;
          log({ level: "warn", msg: "a run goes without a network", voice, error: ready.error });
        }
      }
      container = await docker.create(`${prefix}${randomBytes(6).toString("hex")}`, sandboxCreateBody({ image, runtime, code, binds: sandboxBinds(hostRoot, userId, voice, egressRoot), caps }));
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
      watching = (async () => {
        let delay = watchMs;
        while (!watch.stopped) {
          await new Promise((resolve) => {
            watch.wake = resolve;
            watch.timer = setTimeout(resolve, delay);
          });
          if (watch.stopped) break;
          const began = Date.now();
          const used = await workspace.measureRun(run).catch(() => null);
          if (!used) continue;
          const reason = used.filesBytes > used.quotaBytes ? `the person's files passed their ${used.quotaBytes} byte quota (${used.filesBytes} bytes)` : used.homeBytes > jobs.homeMb * 1024 ** 2 ? `the voice's home passed its ${jobs.homeMb} MiB limit (${used.homeBytes} bytes)` : null;
          if (reason) {
            outcome.limit = reason;
            docker.kill(container).catch(() => {});
            break;
          }
          // The cost of measuring is bounded: a slow tree is measured less often.
          delay = Math.max(watchMs, (Date.now() - began) * 4);
        }
      })();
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
      watch.stopped = true;
      clearTimeout(watch.timer);
      watch.wake?.();
      await watching;
      // Whatever the daemon's last word was, the container must be gone before the folder is settled or another run starts on it.
      if (container && !(await discard(container))) outcome.container = container;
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
      let held = false;
      try {
        const begun = await workspace.beginRun(caller, { homeBytes: jobs.homeMb * 1024 ** 2 });
        if (!begun.ok) return begun;
        const started = Date.now();
        const outcome = { exitCode: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, error: null };
        await execute({ runtime, code, voice, userId, email: caller.email, seconds: timeoutSeconds ?? jobs.timeoutSeconds, run: begun.run }, outcome);
        if (outcome.container) {
          // It may still be running and writing: the voice stays locked, nothing is snapshotted over it, and the call fails.
          held = true;
          hold(outcome.container, begun.run, userId, key);
          return fail("the run's container could not be removed: this voice's files and runs stay closed until it is (the service keeps trying)");
        }
        const settled = await workspace.endRun(begun.run);
        if (!settled.ok) log({ level: "error", msg: "a run could not be settled: its snapshot is kept", snapshot: settled.snapshot, error: settled.error });
        if (outcome.error && outcome.exitCode === null && !outcome.timedOut) return fail(`the sandbox could not run this: ${outcome.error}`);
        return {
          ok: true,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          ...(outcome.limit ? { stoppedBecause: outcome.limit } : {}),
          durationMs: Date.now() - started,
          stdout: outcome.stdout.toString("utf8"),
          stderr: outcome.stderr.toString("utf8"),
          stdoutBytes: outcome.stdoutBytes,
          stderrBytes: outcome.stderrBytes,
          outputTruncated: outcome.stdoutBytes > outcome.stdout.length || outcome.stderrBytes > outcome.stderr.length,
          // Under the init process a daemon does not mark a process the memory limit killed as such: all there is of it is the exit code.
          ...(outcome.exitCode === 137 && !outcome.timedOut && !outcome.limit ? { hint: `exit 137: the process was killed, most likely for passing the memory limit of ${jobs.memoryMb} MiB` } : {}),
          ...(outcome.error ? { warning: `the run's output could not be read in full: ${outcome.error}` } : {}),
          ...(outcome.noNetwork ? { network: `none for this run: ${outcome.noNetwork}` } : {}),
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
            : { error: `${settled.error}: the earlier versions of what the run changed are kept aside, not in the trash yet` },
        };
      } finally {
        if (!held) release(userId, key);
      }
    },

    /**
     * Removes the sandbox containers the daemon holds that no run of this service owns: what a service that died mid-run left behind. At start the guard's socket may not be there yet, so a
     * failure to connect is tried again a few times.
     */
    async sweep({ attempts = 5, delayMs = 2000 } = {}) {
      let ids;
      for (let attempt = 1; ; attempt++) {
        try {
          ids = await docker.labelled(`${SANDBOX_LABEL}=true`);
          break;
        } catch (error) {
          if (attempt >= attempts || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          await nap(delayMs);
        }
      }
      for (const id of ids) if (!live.has(id)) await discard(id);
    },

    /** Removes the containers of the runs going now (the service is stopping). */
    async stopAll() {
      await Promise.all([...live].map((id) => discard(id)));
    },
  };
}
