// LOR-909, LOR-809: what `e2e-run.mjs` does to the processes of the mock e2e suite. Every case runs real processes: a stand-in for the suite that prints Playwright's summary, a
// stand-in for a fixture server that outlives it, and a stand-in for the leftover of a run whose wrapper was killed.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_ENV, createSummaryWatch, ownerAlive, ownerTag, parseArgs, reapStale, startTimeOf } from "./e2e-run.mjs";

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), "e2e-run.mjs");
const dir = mkdtempSync(join(tmpdir(), "e2e-run-"));
const spawned = [];
after(() => {
  for (const pid of spawned) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  rmSync(dir, { recursive: true, force: true });
});

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const until = async (check, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
};
/** A process that sleeps, with `env` added; it writes its pid to `file`. */
const sleeper = (env) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, ...env }, stdio: "ignore", detached: true });
  child.unref();
  spawned.push(child.pid);
  return child.pid;
};
const runWrapper = (args, { env = {} } = {}) => {
  const child = spawn(process.execPath, [WRAPPER, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const out = { stdout: "", stderr: "", child };
  child.stdout.on("data", (d) => (out.stdout += d));
  child.stderr.on("data", (d) => (out.stderr += d));
  out.done = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return out;
};

test("a tag names a process by pid and start time, so a reused pid is not the owner that held it", () => {
  const tag = ownerTag(process.pid);
  assert.equal(ownerAlive(tag), true);
  assert.equal(ownerAlive(`${process.pid}:1`), false, "the same pid with another start time is another process");
  assert.equal(ownerAlive("999999999:1"), false);
  assert.equal(ownerAlive("nonsense"), false);
  assert.match(startTimeOf(process.pid), /^\d+$/);
});

test("the leftover of a run whose wrapper is gone is stopped; the processes of a live run, and untagged ones, are left alone", async () => {
  const leftover = sleeper({ [OWNER_ENV]: "999999999:1" });
  const live = sleeper({ [OWNER_ENV]: ownerTag(process.pid) });
  const plain = sleeper({});
  assert.ok(await until(() => startTimeOf(leftover) && startTimeOf(live) && startTimeOf(plain)));
  const stopped = await reapStale({ graceMs: 3000 });
  assert.ok(stopped.includes(leftover), "the leftover was signalled");
  assert.ok(await until(() => !alive(leftover)), "and is gone");
  assert.ok(!stopped.includes(live) && !stopped.includes(plain));
  assert.equal(alive(live), true, "a live run's process is untouched");
  assert.equal(alive(plain), true, "a process nobody tagged is untouched");
});

test("a suite that printed its summary and does not exit is stopped within the grace, with the code its summary implies, and what it left is stopped too", async () => {
  const pidFile = join(dir, "fixture.pid");
  // The "suite": a fixture server in its own process group (as Playwright's web servers are) that outlives it, then the summary, then a process that never ends.
  const suite = `
    const { spawn } = require("node:child_process");
    const fixture = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(fixture.pid));
    console.log("  1 flaky");
    console.log("  3 passed (1.0m)");
    setInterval(() => {}, 1000);`;
  const started = Date.now();
  const run = runWrapper(["--summary-grace-ms", "1500", "--", process.execPath, "-e", suite]);
  const { code } = await run.done;
  assert.equal(code, 0, run.stderr);
  assert.ok(Date.now() - started < 15_000, "it did not wait for the job's timeout");
  assert.match(run.stdout, /3 passed/, "the suite's own output is passed through");
  assert.match(run.stderr, /printed its summary/);
  const fixturePid = Number(readFileSync(pidFile, "utf8"));
  spawned.push(fixturePid);
  assert.ok(await until(() => !alive(fixturePid)), "the fixture server the suite started is gone");
});

test("a summary that counts a failed test ends the hung suite with 1; a suite that ends by itself keeps its own code", async () => {
  const hung = runWrapper(["--summary-grace-ms", "500", "--", process.execPath, "-e", 'console.log("  2 failed"); console.log("  5 passed (2.0m)"); setInterval(() => {}, 1000);']);
  assert.equal((await hung.done).code, 1, hung.stderr);
  const own = runWrapper(["--", process.execPath, "-e", 'console.log("  5 passed (2.0m)"); process.exit(3)']);
  assert.equal((await own.done).code, 3);
});

test("cancelling the wrapper stops the suite and everything it started, in whatever process group", async () => {
  const pidFile = join(dir, "grandchild.pid");
  const suite = `
    const { spawn } = require("node:child_process");
    const fixture = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(fixture.pid));
    setInterval(() => {}, 1000);`;
  const run = runWrapper(["--", process.execPath, "-e", suite]);
  assert.ok(await until(() => { try { return alive(Number(readFileSync(pidFile, "utf8"))); } catch { return false; } }), "the fixture server started");
  const fixturePid = Number(readFileSync(pidFile, "utf8"));
  spawned.push(fixturePid);
  run.child.kill("SIGTERM");
  const { code } = await run.done;
  assert.equal(code, 143);
  assert.ok(await until(() => !alive(fixturePid)), "the detached fixture server went with it");
});

test("the next run stops what a killed wrapper left before it waits for the lock the leftover holds", async () => {
  const lock = join(dir, "e2e.lock");
  writeFileSync(lock, "");
  // The leftover: a process holding the lock, tagged with an owner that no longer exists (the wrapper was killed with SIGKILL).
  const holder = spawn("flock", [lock, process.execPath, "-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, [OWNER_ENV]: "999999999:1" }, stdio: "ignore", detached: true });
  holder.unref();
  spawned.push(holder.pid);
  await new Promise((r) => setTimeout(r, 300));
  const next = runWrapper(["--lock", lock, "--", process.execPath, "-e", 'console.log("  1 passed (1s)")']);
  const { code } = await next.done;
  assert.equal(code, 0, next.stderr);
  assert.match(next.stderr, /earlier run left behind/);
  assert.equal(alive(holder.pid), false);
});

test("the locks wrap the command in the order given, and the summary watch reads what Playwright prints", () => {
  assert.deepEqual(parseArgs(["--lock", "/a", "--lock", "/b", "--summary-grace-ms", "5", "--", "npx", "playwright", "test"]), { locks: ["/a", "/b"], graceMs: 5, reap: false, command: ["npx", "playwright", "test"] });
  assert.throws(() => parseArgs(["--lock", "/a"]), /usage/);
  const watch = createSummaryWatch();
  watch.feed("Running 365 tests using 1 worker\n  1 fai");
  watch.feed("led\n  [chromium] › a.spec.ts:3\n  364 pass");
  assert.equal(watch.summarized, false);
  watch.feed("ed (47.8m)\n");
  assert.deepEqual([watch.summarized, watch.exitCode], [true, 1], "a line split across chunks is still read");
  const green = createSummaryWatch();
  green.feed("\u001b[32m  365 passed (47.8m)\u001b[39m\n  1 flaky\n");
  assert.deepEqual([green.summarized, green.exitCode], [true, 0]);
});
