#!/usr/bin/env node
// Runs the fork's mock e2e suite for CI so that it never leaves a process behind, never overlaps another job that needs the box, and ends when its work is done
// (LOR-909, LOR-809). `ci.yml`'s `e2e` job is the one caller:
//
//   node deploy/fork/e2e-run.mjs --lock <file> [--lock <file>]... [--summary-grace-ms N] -- <command> [args...]
//   node deploy/fork/e2e-run.mjs --reap
//
// - Locks. The command runs under `flock <file>` for each `--lock`, in the order given: the Docker-in-Docker lock first, then the suite's own ports, so the suite and a
//   Docker-in-Docker proof never run at the same time and two suites never share the ports. A job that waits counts the wait against its own `timeout-minutes`.
// - Nothing left behind. Every process the command starts carries `E2E_RUN_OWNER=<pid>:<start time of this wrapper>` in its environment (a child inherits it, wherever its
//   process group or session is). When the wrapper is stopped (the runner cancels the job, the timeout comes) it takes down every process that carries its tag, and when the
//   command is over it does the same for what the command itself leaked (a fixture server, a browser). If the wrapper itself is killed without a chance to do either, the next
//   run (or `--reap`, a step that always runs) finds a tagged process whose owner no longer exists, which is a leftover of an earlier run and nobody else's, and stops it before
//   it takes the locks it would otherwise sit behind. A process whose owner is still there belongs to a live run and is never touched, whichever runner it is on.
// - Ends with its work. Playwright prints its summary (`365 passed (47.8m)`) when the last test is done; a suite whose process does not exit within the grace after it (a
//   fixture server holding the pipe open hung one for the job's whole timeout) is stopped, and the wrapper exits with the code the summary implies: 1 when it counts a failed,
//   interrupted or unrun test, else 0.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const OWNER_ENV = "E2E_RUN_OWNER";
const DEFAULT_SUMMARY_GRACE_MS = 20_000;
const STOP_GRACE_MS = 10_000;

/** The kernel's start time of a process, in clock ticks since boot (field 22 of `/proc/<pid>/stat`), or null when there is no such process. It tells a pid from the process that held it before. */
export function startTimeOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // `comm` (field 2) may hold spaces and parentheses; the fields that follow it start after the last ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** The tag a wrapper with this pid puts on everything it starts. */
export const ownerTag = (pid) => `${pid}:${startTimeOf(pid)}`;

/** Whether the run that holds `owner` is still there: its process exists and is the one that was started then. */
export function ownerAlive(owner) {
  const [pid, started] = String(owner).split(":");
  return Boolean(started) && startTimeOf(pid) === started;
}

/** Every process this user may read that carries the tag, as `{ pid, owner }`. */
export function taggedProcesses() {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let environ;
    try {
      environ = readFileSync(`/proc/${name}/environ`, "latin1");
    } catch {
      continue; // gone, or another user's
    }
    const entry = environ.split("\0").find((e) => e.startsWith(`${OWNER_ENV}=`));
    if (entry) found.push({ pid: Number(name), owner: entry.slice(OWNER_ENV.length + 1) });
  }
  return found;
}

const exists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** SIGTERM, a grace for them to go, then SIGKILL for what is left. Resolves the pids that were signalled. */
export async function stopProcesses(pids, graceMs = STOP_GRACE_MS) {
  const signalled = [];
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
      signalled.push(pid);
    } catch {
      // already gone
    }
  }
  for (const until = Date.now() + graceMs; signalled.some(exists) && Date.now() < until;) await sleep(100);
  for (const pid of signalled.filter(exists)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone between the check and the kill
    }
  }
  return signalled;
}

/** Stops every tagged process whose owner is gone: what an earlier run left. A live run's processes are not in the answer. */
export async function reapStale({ log = () => {}, graceMs } = {}) {
  const stale = taggedProcesses().filter((p) => p.pid !== process.pid && !ownerAlive(p.owner));
  if (stale.length === 0) return [];
  log(`e2e-run: stopping ${stale.length} process(es) an earlier run left behind (pids ${stale.map((p) => p.pid).join(", ")}; owners ${[...new Set(stale.map((p) => p.owner))].join(", ")})`);
  return stopProcesses(stale.map((p) => p.pid), graceMs);
}

/** Parses the arguments; `command` is what follows `--`. */
export function parseArgs(argv) {
  const out = { locks: [], graceMs: DEFAULT_SUMMARY_GRACE_MS, reap: false, command: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      out.command = argv.slice(i + 1);
      break;
    }
    if (arg === "--reap") out.reap = true;
    else if (arg === "--lock") out.locks.push(argv[++i]);
    else if (arg === "--summary-grace-ms") out.graceMs = Number(argv[++i]);
    else throw new Error(`e2e-run: unknown argument ${arg}`);
  }
  if (!out.reap && out.command.length === 0) throw new Error("usage: e2e-run.mjs [--lock <file>]... [--summary-grace-ms N] -- <command> [args...] | --reap");
  if (out.locks.some((l) => !l) || !Number.isFinite(out.graceMs)) throw new Error("e2e-run: --lock needs a file and --summary-grace-ms a number");
  return out;
}

// Playwright's closing lines: `  365 passed (47.8m)` is printed last, after `  1 failed` / `  1 flaky` / `  2 skipped` when there are any.
const ANSI = /\u001b\[[0-9;]*m/g;
const PASSED = /^\s*\d+ passed \(/m;
const NO_TESTS = /^\s*No tests found/m;
const NOT_GREEN = /^\s*\d+ (?:failed|interrupted|did not run)\s*$/m;

/** Reads the run's output as it streams and says when the summary has been printed and whether it counted a test that did not pass. */
export function createSummaryWatch() {
  let tail = "";
  let done = false;
  let notGreen = false;
  return {
    feed(chunk) {
      tail = (tail + String(chunk).replace(ANSI, "")).slice(-16_384);
      if (NOT_GREEN.test(tail)) notGreen = true;
      if (PASSED.test(tail) || NO_TESTS.test(tail)) done = true;
    },
    get summarized() { return done; },
    get exitCode() { return notGreen ? 1 : 0; },
  };
}

/** Runs the command under its locks. Resolves the exit code the wrapper should end with. */
export async function run({ locks, graceMs, command, log = (line) => process.stderr.write(`${line}\n`) }) {
  const owner = ownerTag(process.pid);
  await reapStale({ log });

  const parts = [];
  for (const lock of locks) parts.push("flock", lock);
  parts.push(...command);
  const child = spawn(parts[0], parts.slice(1), { env: { ...process.env, [OWNER_ENV]: owner }, stdio: ["ignore", "pipe", "pipe"] });
  const watch = createSummaryWatch();
  for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    stream.on("data", (chunk) => {
      sink.write(chunk);
      watch.feed(chunk);
    });
  }

  const mine = () => taggedProcesses().filter((p) => p.owner === owner && p.pid !== process.pid).map((p) => p.pid);
  const stopMine = (graceMs) => stopProcesses(mine(), graceMs);

  let signalled = null;
  const onSignal = (signal) => {
    signalled ??= signal;
    log(`e2e-run: ${signal}: stopping the suite and everything it started`);
    void stopMine().then(() => process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal] ?? 0)));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onSignal);

  let summaryTimer = null;
  let gaveUp = false; // the summary was printed and the suite did not follow it: its exit is ours, not a verdict
  const exited = new Promise((resolve) => {
    child.on("error", (e) => {
      log(`e2e-run: could not start ${parts[0]}: ${e.message}`);
      resolve(127);
    });
    child.on("exit", (code, signal) => resolve(gaveUp ? watch.exitCode : code ?? (signal ? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal] ?? 0) : 1)));
    // The summary is printed when the last test is done; the process should follow it at once.
    const watchSummary = setInterval(() => {
      if (!watch.summarized || summaryTimer) return;
      clearInterval(watchSummary);
      summaryTimer = setTimeout(async () => {
        log(`e2e-run: the suite printed its summary ${Math.round(graceMs / 1000)} s ago and has not ended: stopping it and what it left (exit ${watch.exitCode} from the summary)`);
        gaveUp = true;
        await stopMine();
        resolve(watch.exitCode);
      }, graceMs);
    }, 500);
    watchSummary.unref();
    child.on("exit", () => clearInterval(watchSummary));
  });
  const code = await exited;
  clearTimeout(summaryTimer);
  // The command is over: nothing it started stays (a fixture server, a browser).
  const leaked = await stopMine(3000);
  if (leaked.length > 0) log(`e2e-run: stopped ${leaked.length} process(es) the suite left running (pids ${leaked.join(", ")})`);
  return code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  if (args.reap) {
    await reapStale({ log: (line) => process.stderr.write(`${line}\n`) });
    process.exit(0);
  }
  process.exit(await run(args));
}
