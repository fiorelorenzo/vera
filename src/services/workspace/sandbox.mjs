// The run tool of the workspace service: code in a container of its own, on the calling voice's folder (docs/develop/servers/workspace.md, "Running code").
//
// One runtime per call (`runner/runtime.mjs`; with Docker one container, started through the sandbox guard, `docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`, and never the daemon's own socket), from the sandbox image. The voice's folder is
// mounted read-write, the person's home for that voice beside it, and, where the installation runs the sandbox egress service, the directory of the person's own egress socket, read-only. No
// network interface, no capability, no privilege. What the run deletes or rewrites goes to the person's trash (`run-snapshot.mjs`). Whatever the call started is gone when it ends: the container
// is killed on a timeout and always removed, and a container left by a service that died is removed when the next one starts (`sweep`).
//
// A call may name keys (`secrets`). Each must be granted to the person's sandbox and not be one the egress proxy adds to requests (those are never given to a run): the broker then mints a token for
// this one run that names them, the run is given it in its environment, and `vera-lease` in the image leases each key through the lease socket of the person's directory, for as long as the run
// goes. The token and every lease under it end when the call does, whatever way it ends (`leaseKeys`).
//
// Who runs comes only from the signed identity (`caller`), as for the file tools; the caps are the tenant's `workspace.jobs`, which the guard enforces too.
//
// A project's check (`check`, asked by the code reader through `check.mjs`) is the same container with nothing of anybody's: a directory of its own that holds the archive of one commit
// and everything the run writes, no folder, home or key, and as its only way out the socket that reads the package registries. It is removed with the run.
import { randomBytes } from "node:crypto";
import { MAX_JOB_SECRETS, SECRET_NAME } from "../../secrets/secret-schema.mjs";
import { CHECK } from "../../shared/code-check.mjs";
import { sandboxRuntime } from "./docker-api.mjs";
import { SCRATCH } from "./workspace.mjs";
import { SANDBOX_CHECK_MARK, SANDBOX_LEASE_TOKEN_ENV, SANDBOX_MAX_CODE_BYTES, SANDBOX_RUNTIMES, SANDBOX_SCRATCH, SANDBOX_WORK, capsOf, sandboxEgressDirName, sandboxMounts } from "./sandbox-shape.mjs";

/** What a run's answer carries of each stream: the end of it, where an error is. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;
/** How long a killed container is given to report that it stopped before it is removed anyway. */
const KILL_GRACE_MS = 15_000;
/** How often a run's use of the disk is measured (and never more often than four times the last measurement took), and how many times a container's removal is tried before the call fails. */
const WATCH_MS = 5000;
const REMOVE_TRIES = 4;
/** A job's token outlives the run's time limit by this much, so it is the run's end that ends it and not the clock. */
const KEY_GRACE_SECONDS = 30;
/** How many times ending a run's keys is tried before the answer says the token will end by its own clock, and how long the service waits for them when it stops. */
const END_TRIES = 3;
const STOP_KEYS_MS = 8000;
/** The ids of the jobs this service mints (`ws-` and the 12 hex digits of its run): the broker lets its key end those and no others. */
const JOB_PREFIX = "ws-";
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fail = (error) => ({ ok: false, error });

/** The name of the archive in a check's directory. */
export const CHECK_ARCHIVE = "tree.tar";
const quoted = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * What the container of a check runs: unpack the copy in a place of its own, say on stderr that this is done with the run's own word (read
 * from a file that is gone before anything of the repository runs), then the command at the root of the linked folder with both its streams on
 * stdout. No word on stderr is a setup that failed, whatever the exit code says.
 */
export const checkScript = (command, folder) =>
  [
    `read -r mark < /work/${SANDBOX_CHECK_MARK} && rm -f /work/${SANDBOX_CHECK_MARK} || exit 125`,
    'mkdir -p "$HOME" /work/repo || exit 125',
    `tar -xf /work/${CHECK_ARCHIVE} -C /work/repo || { echo "the copy could not be unpacked" >&2; exit 125; }`,
    `rm -f /work/${CHECK_ARCHIVE}`,
    `cd ${quoted(`/work/repo/${folder}`)} || { echo "the linked folder is not in the copy" >&2; exit 125; }`,
    'export PATH="$HOME/.local/pypkgs/bin:$PATH"',
    'echo "$mark ready" >&2',
    `exec bash -o pipefail -c ${quoted(command)} 2>&1`,
  ].join("\n");

/**
 * @param {{
 *   workspace: ReturnType<typeof import("./workspace.mjs").createWorkspace>,
 *   docker?: ReturnType<typeof import("./docker-api.mjs").dockerClient>,
 *   runs?: ReturnType<typeof import("../../../runner/runtime.mjs").defineRuntime>,
 *   tenantId: string,
 *   image: string | null,
 *   hostRoot: string,
 *   egress?: { root: string, control: { ensure: (who: { userId: string, email: string }) => Promise<{ ok: boolean, error?: string }> } } | null,
 *   leases?: Pick<ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, "mintJob" | "revokeJob" | "revokeJobs"> | null,
 *   jobs: { cpus: number, memoryMb: number, timeoutSeconds: number, outputMb: number, homeMb: number, concurrentPerPerson: number, totalMemoryMb: number },
 *   checks?: { registries: string[], concurrentPerProject: number, diskMb: number },
 *   log?: (event: object) => void,
 *   watchMs?: number, removeRetryMs?: number, stuckRetryMs?: number, keysRetryMs?: number, stopKeysMs?: number,
 * }} options `hostRoot` is the workspace directory as the daemon sees it on the host (the service's own `WORKSPACE_DIR` is where this container mounts it). `egress.root` is the directory of the
 * egress sockets as the daemon sees it on the host, and `egress.control` is how the egress service is asked to have a person's socket ready; without `egress` a run has no way out at all. `leases` is how a
 * run's keys are asked of the secrets broker (the workspace service's own key, which mints and ends a job's token and nothing else); without it a call that names keys is refused.
 */
export function createSandbox({ workspace, docker, runs = sandboxRuntime(docker), tenantId, image, hostRoot, egress = null, leases = null, jobs, checks = null, log = () => {}, watchMs = WATCH_MS, removeRetryMs = 500, stuckRetryMs = 30_000, keysRetryMs = 200, stopKeysMs = STOP_KEYS_MS }) {
  const caps = capsOf(jobs);
  /** Runs going now: by person (a count), by person and voice (one at a time: two would snapshot each other's changes) and the containers to remove on shutdown. */
  const perPerson = new Map();
  /** Checks going now, by project. */
  const perProject = new Map();
  // The voices with a run going (or held): key to the promise that settles when it is released and when it must be over by.
  const voices = new Map();
  const live = new Set();
  /** Whose each live container is, so a person being erased has theirs stopped. */
  const ownerOf = new Map();
  let memoryInUse = 0;

  const counted = (map, key, by) => {
    const left = (map.get(key) ?? 0) + by;
    if (left > 0) map.set(key, left);
    else map.delete(key);
  };
  const release = (userId, key) => {
    counted(perPerson, userId, -1);
    voices.get(key)?.finish();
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
        await runs.destroy(id);
        live.delete(id);
        ownerOf.delete(id);
        return true;
      } catch (error) {
        log({ level: "warn", msg: "a sandbox container could not be removed", id, attempt, error: error.message });
        if (attempt < tries) await nap(removeRetryMs * attempt);
      }
    }
    return false;
  }

  /** A container that would not go keeps its person's slot, its voice's lock and its memory until a later try removes it: the voice's files stay closed to every tool and to the next run. */
  function hold(id, settle, free) {
    stuck.set(id, { settle, free });
    stuckTimer ??= setInterval(async () => {
      for (const [stuckId, entry] of [...stuck]) {
        if (!(await discard(stuckId, { tries: 1 }))) continue;
        stuck.delete(stuckId);
        const settled = await entry.settle();
        if (!settled.ok) log({ level: "error", msg: "a late run could not be settled: its snapshot is kept", snapshot: settled.snapshot, error: settled.error });
        entry.free();
      }
      if (stuck.size === 0) {
        clearInterval(stuckTimer);
        stuckTimer = null;
      }
    }, stuckRetryMs);
    stuckTimer.unref();
  }

  /** The keys of the runs going now: what the service ends when it stops, and the job ids a sweep must leave alone. */
  const liveKeys = new Set();

  /**
   * The keys of one call: a token minted for this run alone, with `end()` to give it all back. The broker's answer to the mint says which names the person's sandbox may lease (the token names those and no
   * other), which are keys the egress proxy adds to requests and which are refused, so nothing is redeemed here to find out: this service holds no credential that opens a lease. `{ error }` when any
   * name is not leasable, and then nothing is left minted. A key that is not granted, one that does not exist and one that is another person's are the same refusal; one the egress proxy adds to
   * requests is never given to a run, and the answer says where it goes instead.
   */
  async function leaseKeys({ names, email, seconds, job }) {
    if (!leases) return { error: "this installation's sandbox has no secrets broker to lease keys from" };
    let minted;
    try {
      minted = await leases.mintJob({ person: email, job, secrets: names, ttlSec: seconds + KEY_GRACE_SECONDS }, { label: "workspace run" });
    } catch (error) {
      return { error: `no key was leased for this run: ${error.message}` };
    }
    let done = false;
    let ending = null;
    /**
     * Ends the token and every lease under it, trying `END_TRIES` times a short while apart. Resolves to null once the broker has it, or to a sentence when it could not be told (the token then ends by its
     * own clock). A failure is not remembered: the next call asks again. Calls that overlap share one attempt.
     */
    const end = () => {
      if (done) return Promise.resolve(null);
      ending ??= (async () => {
        let last = null;
        for (let attempt = 1; attempt <= END_TRIES; attempt++) {
          try {
            await leases.revokeJob(job, { label: "workspace run ended" });
            done = true;
            liveKeys.delete(keys);
            return null;
          } catch (error) {
            // A job the broker does not know has no token to end.
            if (error.status === 404) {
              done = true;
              liveKeys.delete(keys);
              return null;
            }
            last = error;
            log({ level: "warn", msg: "a run's keys could not be revoked", job, attempt, error: error.message });
            if (attempt < END_TRIES) await nap(keysRetryMs * attempt);
          }
        }
        return `the run's keys could not be revoked now (${last.message}): they end by themselves at ${minted.expiresAt}`;
      })().finally(() => {
        ending = null;
      });
      return ending;
    };
    const keys = { job, token: minted.token, end };
    liveKeys.add(keys);
    for (const name of names) {
      const injected = minted.injected?.find((entry) => entry.name === name);
      if (injected) return await refuseKeys(keys, `"${name}" is added by the egress proxy to your requests to ${injected.hosts.join(", ")}: it is never given to the code, so call the API without a key`);
      if (!minted.granted?.includes(name)) return await refuseKeys(keys, `no key named "${name}" is granted to your sandbox`);
    }
    return { keys };
  }
  const refuseKeys = async (keys, error) => {
    await keys.end();
    return { error };
  };

  function argsProblem({ runtime, code, timeoutSeconds, secrets, offline, folder, inputs }) {
    if (offline !== undefined && typeof offline !== "boolean") return "offline is true or false";
    if (offline && secrets?.length) return "an offline run leases no key";
    if (!offline && (folder !== undefined || inputs !== undefined)) return "folder and inputs belong to an offline run";
    if (typeof runtime !== "string" || !Object.hasOwn(SANDBOX_RUNTIMES, runtime)) return `runtime is one of ${Object.keys(SANDBOX_RUNTIMES).join(", ")}`;
    if (typeof code !== "string" || code.trim() === "") return "code must be a non-empty string";
    if (code.includes("\0")) return "code must not contain a NUL byte";
    if (Buffer.byteLength(code) > SANDBOX_MAX_CODE_BYTES) return `code is at most ${SANDBOX_MAX_CODE_BYTES} bytes: put a longer script in a file of your folder and run that`;
    if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1)) return "timeoutSeconds must be a positive integer";
    if (timeoutSeconds > jobs.timeoutSeconds) return `timeoutSeconds is above this installation's limit of ${jobs.timeoutSeconds} seconds`;
    if (secrets !== undefined) {
      if (!Array.isArray(secrets) || secrets.length > MAX_JOB_SECRETS || secrets.some((name) => typeof name !== "string" || !SECRET_NAME.test(name))) return `secrets is a list of at most ${MAX_JOB_SECRETS} key names (lowercase letters, digits and hyphens)`;
    }
    return null;
  }

  /**
   * The container's life: created, started, waited on until it ends or the time is up (then killed), read, and removed whatever happened. While it goes the disk is measured, and the run is
   * killed when the person's files pass their quota or the home passes its limit. Fills `outcome` and sets `outcome.container` when the container could not be removed.
   */
  async function execute({ runtime, code, voice, userId, email, seconds, run, keys, scratch, check = false, signal }, outcome) {
    let container = null;
    let registries = null;
    let stop = null;
    let timer = null;
    const watch = { stopped: false, timer: null, wake: null };
    let watching = Promise.resolve();
    try {
      // The person's socket is made ready first: a service that does not answer, or that cannot make it, costs the run its network and nothing else, and the answer says so.
      let egressRoot = null;
      if (scratch && !check) outcome.noNetwork = "this run is offline";
      else if (egress) {
        const ready = await (check ? egress.control.openRegistries() : egress.control.ensure({ userId, email }));
        if (ready.ok) {
          egressRoot = egress.root;
          if (check) registries = ready.name;
        }
        else {
          outcome.noNetwork = ready.error;
          log({ level: "warn", msg: "a run goes without a network", voice, error: ready.error });
        }
      }
      // The lease socket is in the person's directory: a run that was given keys and not that directory could not use them, so it does not start.
      if (keys && egressRoot === null) throw new Error(`the keys of this run are leased through the egress service's socket, which is not available${outcome.noNetwork ? `: ${outcome.noNetwork}` : ""}`);
      const mounts = scratch ? [{ from: `${hostRoot}/${SANDBOX_SCRATCH}/${scratch.name}`, to: SANDBOX_WORK }] : sandboxMounts(hostRoot, userId, voice);
      // The one way out, when there is one: a check's socket to the registries, else the person's own.
      const proxy = egressRoot && `${egressRoot}/${registries ?? sandboxEgressDirName(userId)}`;
      // A check that was to have the registries and has no socket to them ran short of the network, whatever it then did.
      if (check && !registries && checks.registries.length) outcome.refused = ["the registries"];
      if (signal?.aborted) {
        outcome.stopped = true;
        return;
      }
      container = await runs.create({
        owner: { tenant: tenantId, person: userId, use: check ? "check" : "file-run" },
        image,
        command: [...SANDBOX_RUNTIMES[runtime], code],
        offline: Boolean(scratch) && !check,
        mounts,
        limits: { memory: caps.memory, cpus: jobs.cpus, pids: caps.pids, output: caps.logBytes },
        ...(proxy ? { outbound: { proxy } } : {}),
        ...(keys ? { secrets: { [SANDBOX_LEASE_TOKEN_ENV]: keys.token } } : {}),
      });
      live.add(container);
      ownerOf.set(container, userId);
      await runs.start(container);
      const stopped = runs.wait(container);
      const limit = new Promise((resolve) => {
        timer = setTimeout(() => {
          outcome.timedOut = true;
          runs.kill(container).catch(() => {});
          resolve(null);
        }, seconds * 1000);
        // Whoever asked went away: nothing waits for what the run would print.
        stop = () => {
          outcome.stopped = true;
          runs.kill(container).catch(() => {});
          resolve(null);
        };
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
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
          const used = await (scratch ? workspace[check ? "measureCheck" : "measureScratch"](scratch).then((bytes) => ({ scratchBytes: bytes })) : workspace.measureRun(run)).catch(() => null);
          if (!used) continue;
          const limit = check ? checks.diskMb * 1024 ** 2 : SCRATCH.runBytes;
          const reason = scratch ? (used.scratchBytes > limit ? `the run's directory passed ${limit} bytes` : null) : used.filesBytes > used.quotaBytes ? `the person's files passed their ${used.quotaBytes} byte quota (${used.filesBytes} bytes)` : used.homeBytes > jobs.homeMb * 1024 ** 2 ? `the voice's home passed its ${jobs.homeMb} MiB limit (${used.homeBytes} bytes)` : null;
          if (reason) {
            outcome.limit = reason;
            runs.kill(container).catch(() => {});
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
      Object.assign(outcome, await runs.output(container, { tailBytes: OUTPUT_TAIL_BYTES }));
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
      signal?.removeEventListener("abort", stop);
      if (registries) {
        const closed = await egress.control.closeRegistries(registries);
        // A service that cannot say what it refused leaves no ground to say the run was short of nothing.
        outcome.refused = closed.ok ? closed.refused : ["the registries"];
      }
    }
  }

  return {
    /**
     * Runs `code` with `runtime` on the calling voice's folder and answers with what it printed, how it ended and what it did to the files.
     * @param {{ userId: string, voice?: string }} caller
     */
    async run(caller, { runtime, code, timeoutSeconds, secrets, offline = false, folder, inputs } = {}) {
      if (!caller?.voice) return fail("a run belongs to a voice: the Files page runs nothing");
      const problem = argsProblem({ runtime, code, timeoutSeconds, secrets, offline, folder, inputs });
      if (problem) return fail(problem);
      if (!image) return fail("this installation has no sandbox image: its release names none and the tenant file sets none");
      const { userId, voice } = caller;
      const key = `${userId}/${voice}`;
      const seconds = timeoutSeconds ?? jobs.timeoutSeconds;
      // A run the voice starts while its own goes waits for it (the bound of a write); the check and the claim below have no await between them, so of several waiters one at a time starts.
      while (voices.has(key)) {
        const waited = await workspace.waitForEnd(voices.get(key));
        if (waited !== null) return fail(`this voice's own run was still going: waited about ${waited} s for it to end, run again when it has ended`);
      }
      if ((perPerson.get(userId) ?? 0) >= jobs.concurrentPerPerson) return fail(`${jobs.concurrentPerPerson} runs of yours are going already: wait for one to end`);
      if (memoryInUse + caps.memory > jobs.totalMemoryMb * 1024 ** 2) return fail("every run the machine has memory for is going: try again in a moment");
      counted(perPerson, userId, 1);
      let finish;
      voices.set(key, { ended: new Promise((done) => (finish = done)), finish, endsBy: Date.now() + seconds * 1000 });
      memoryInUse += caps.memory;
      let held = false;
      let keys = null;
      try {
        const names = [...new Set(secrets ?? [])];
        if (names.length > 0) {
          const leased = await leaseKeys({ names, email: caller.email, seconds, job: `${JOB_PREFIX}${randomBytes(6).toString("hex")}` });
          if (leased.error) return fail(leased.error);
          keys = leased.keys;
        }
        // An offline run is given a directory of its own and never the voice's folder, so there is nothing to snapshot.
        const begun = offline ? await workspace.beginScratch(caller, { folder, inputs }) : await workspace.beginRun(caller, { homeBytes: jobs.homeMb * 1024 ** 2, seconds });
        if (!begun.ok) return begun;
        const started = Date.now();
        const outcome = { exitCode: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, error: null };
        await execute({ runtime, code, voice, userId, email: caller.email, seconds, run: begun.run, keys, scratch: begun.scratch }, outcome);
        const settle = () => (begun.scratch ? workspace.endScratch(caller, begun.scratch) : workspace.endRun(begun.run));
        // The container is gone (or, below, will be kept and its voice locked): what it was given ends now, before anything else is settled.
        const keysWarning = await keys?.end();
        if (outcome.container) {
          // It may still be running and writing: the voice stays locked, nothing is snapshotted over it, and the call fails.
          held = true;
          hold(outcome.container, settle, () => release(userId, key));
          return fail("the run's container could not be removed: this voice's files and runs stay closed until it is (the service keeps trying)");
        }
        const settled = await settle();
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
          ...(keysWarning ? { keysWarning } : {}),
          files: settled.ok && begun.scratch
            ? { created: settled.created, modified: settled.modified, ...(settled.skipped.length ? { notCopied: settled.skipped } : {}), ...(begun.scratch.missing.length ? { inputsNotFound: begun.scratch.missing } : {}) }
            : settled.ok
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
        // Whatever way the call left (a refusal, a failure to begin, an error nobody foresaw), the run's keys end with it.
        await keys?.end();
        if (!held) release(userId, key);
      }
    },

    /**
     * A project's check: `fill(dir)` writes the archive of the commit into the run's own directory as `CHECK_ARCHIVE`, then the command runs on what it unpacks to. Answers what was
     * printed (the end of it) and how it ended; nothing of the run is kept.
     * @param {{ userId: string, email: string, project?: string }} caller from the signed identity
     * @param {{ command: string, folder: string, timeoutSeconds?: number }} params
     */
    async check(caller, { command, folder, timeoutSeconds }, fill, { signal } = {}) {
      if (!checks) return fail("this installation runs no checks");
      if (!image) return fail("this installation has no sandbox image: its release names none and the tenant file sets none");
      const { userId, email, project } = caller;
      if (!project) return fail("a check belongs to a project");
      if ((perProject.get(project) ?? 0) >= checks.concurrentPerProject) return fail(checks.concurrentPerProject === 1 ? "a check of this project is running already: run this one when it has ended" : `${checks.concurrentPerProject} checks of this project are running already: wait for one to end`);
      if ((perPerson.get(userId) ?? 0) >= jobs.concurrentPerPerson) return fail(`${jobs.concurrentPerPerson} runs of yours are going already: wait for one to end`);
      if (memoryInUse + caps.memory > jobs.totalMemoryMb * 1024 ** 2) return fail("every run the machine has memory for is going: try again in a moment");
      const seconds = Math.min(timeoutSeconds ?? jobs.timeoutSeconds, jobs.timeoutSeconds, CHECK.maxSeconds);
      counted(perProject, project, 1);
      counted(perPerson, userId, 1);
      memoryInUse += caps.memory;
      const free = () => {
        counted(perProject, project, -1);
        counted(perPerson, userId, -1);
        memoryInUse -= caps.memory;
      };
      let scratch = null;
      let held = false;
      try {
        const mark = randomBytes(16).toString("hex");
        scratch = await workspace.beginCheck(mark);
        await fill(scratch.dir);
        const started = Date.now();
        const outcome = { exitCode: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, error: null };
        await execute({ runtime: "shell", code: checkScript(command, folder), userId, email, seconds, scratch, check: true, signal }, outcome);
        if (outcome.container) {
          held = true;
          const left = scratch;
          hold(outcome.container, () => workspace.endCheck(left).then(() => ({ ok: true }), (error) => ({ ok: false, error: error.message })), free);
          return fail("the run's container could not be removed (the service keeps trying)");
        }
        if (outcome.stopped) return fail("the check was stopped");
        if (outcome.error && outcome.exitCode === null && !outcome.timedOut) return fail(`the sandbox could not run this: ${outcome.error}`);
        const said = outcome.stderr.toString("utf8").split("\n");
        const ready = said.indexOf(`${mark} ready`);
        return {
          ok: true,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          ...(outcome.limit ? { stoppedBecause: outcome.limit } : {}),
          ...(ready === -1 ? { setupFailed: true } : {}),
          ...(outcome.refused?.length ? { refused: outcome.refused } : {}),
          durationMs: Date.now() - started,
          output: outcome.stdout.toString("utf8"),
          stderr: said.filter((_, index) => index !== ready).join("\n"),
          outputTruncated: outcome.stdoutBytes > outcome.stdout.length,
          registries: outcome.noNetwork ? [] : egress ? checks.registries : [],
          ...(outcome.noNetwork ? { network: outcome.noNetwork } : {}),
        };
      } finally {
        if (!held) {
          if (scratch) await workspace.endCheck(scratch).catch((error) => log({ level: "error", msg: "a check's directory could not be removed: the next start removes it", error: error.message }));
          free();
        }
      }
    },

    /**
     * Removes the sandbox containers the daemon holds that no run of this service owns: what a service that died mid-run left behind. At start the guard's socket may not be there yet, so a
     * failure to connect is tried again a few times.
     */
    async sweep({ attempts = 5, delayMs = 2000 } = {}) {
      // The offline directories are noted first and removed only once their containers are gone: a run that starts meanwhile has its own.
      const said = (error) => log({ level: "warn", msg: "the leftover offline directories could not be removed", error: error.message });
      const scratch = await workspace.listScratch().catch((error) => (said(error), []));
      let ids;
      for (let attempt = 1; ; attempt++) {
        try {
          ids = await runs.list();
          break;
        } catch (error) {
          if (attempt >= attempts || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          await nap(delayMs);
        }
      }
      let gone = true;
      for (const id of ids) if (!live.has(id)) gone = (await discard(id)) && gone;
      // One that would not go may still be writing its directory: the next start sweeps again. A directory that will not go is said, and the keys below are still swept.
      if (gone) await workspace.sweepScratch(scratch).catch(said);
      // What a service that died left running had keys: the tokens of its runs are ended too, bar those of runs this service has started since.
      if (leases) {
        try {
          const ended = await leases.revokeJobs({ prefix: JOB_PREFIX, except: [...liveKeys].map((keys) => keys.job) }, { label: "workspace sweep" });
          if (ended.revoked > 0) log({ level: "warn", msg: "the keys of runs the last service did not end were revoked", revoked: ended.revoked });
        } catch (error) {
          log({ level: "warn", msg: "the keys of earlier runs could not be revoked: they end by their own clocks", error: error.message });
        }
      }
    },

    /**
     * Stops the runs of one person and waits until each has settled into their folders (so nothing writes there after), at most `waitMs`. Throws when
     * a run is still going: the caller then tries again.
     */
    async stopPerson(userId, { waitMs = 30_000 } = {}) {
      await Promise.all([...ownerOf].filter(([, owner]) => owner === userId).map(([id]) => discard(id)));
      const running = [...voices].filter(([key]) => key.startsWith(`${userId}/`)).map(([, run]) => run.ended);
      let timer;
      const ended = await Promise.race([Promise.all(running).then(() => true), new Promise((resolve) => (timer = setTimeout(() => resolve(false), waitMs)))]);
      clearTimeout(timer);
      if (!ended) throw new Error("a sandbox run of theirs is still going");
    },

    /** Removes the containers of the runs going now and ends their keys, waiting for the broker a few seconds at the most (the service is stopping, and a token a run left would live to its clock). */
    async stopAll() {
      await Promise.all([...live].map((id) => discard(id)));
      let timer;
      await Promise.race([Promise.allSettled([...liveKeys].map((keys) => keys.end())), new Promise((resolve) => (timer = setTimeout(resolve, stopKeysMs)))]);
      clearTimeout(timer);
    },
  };
}
