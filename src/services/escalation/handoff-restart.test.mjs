// A restart during a handoff must leave no reachable screen link and must free the
// slot. The screen exposure is a fake (a set of exposed profiles); the restart is a record whose
// owner process has exited, planted in a fresh $HOME exactly as a real request writes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { canTransition, ownerIdentity, HANDOFF_STATUS } from "./handoff-state.mjs";

const home = mkdtempSync(join(tmpdir(), "handoff-restart-"));
process.env.HOME = home;
const stateDir = join(home, ".local/state/agent-handoff");
const recordFile = join(stateDir, "by-profile/outpost.json");
const legacyFile = join(stateDir, "current.json");
const LOCK_CHILD = join(dirname(fileURLToPath(import.meta.url)), "handoff-lock.mjs");
const { reapHandoffs, listOpenHandoffs, handoffRecordFor, updateRecord } = await import("./handoff.mjs");
const reap = async (deps) => (await reapHandoffs(deps))[0] ?? null;
const record = () => handoffRecordFor("outpost");

// A PID that belonged to a process that has exited: what a restarted service leaves behind.
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

function plant(overrides = {}) {
  mkdirSync(join(stateDir, "by-profile"), { recursive: true });
  writeFileSync(
    recordFile,
    JSON.stringify({
      id: "22222222-2222-2222-2222-222222222222",
      profile: "outpost",
      reason: "Login",
      requestedBy: "vera",
      pid: deadPid(),
      status: "open",
      screen: { port: 6091 },
      gateId: "gate_x",
      runId: "run_x",
      requestedAt: new Date().toISOString(),
      deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      ...overrides,
    }),
  );
}

function fakeScreen(failTeardown = false) {
  const exposed = new Set(["outpost"]);
  return {
    exposed,
    handoffEnd: async ({ profile }) => {
      if (failTeardown) throw new Error("chrome-profiles unreachable");
      exposed.delete(profile);
    },
  };
}

function acquire(profile) {
  const r = spawnSync(
    process.execPath,
    [LOCK_CHILD, JSON.stringify({ profile, reason: "again", requestedBy: "vera", timeoutMs: 60_000, pid: process.pid, userId: "u-owner" })],
    { encoding: "utf8", env: { ...process.env, HOME: home } },
  );
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

test.after(() => rmSync(home, { recursive: true, force: true }));

test("a restart mid-handoff: screen closed, record interrupted, slot free for the same profile", async () => {
  plant();
  const screen = fakeScreen();
  assert.equal(listOpenHandoffs().length, 1);

  const reaped = await reap({ profiles: screen });

  assert.equal(reaped.revoked, true);
  assert.equal(screen.exposed.has("outpost"), false, "the screen link must be gone");
  assert.equal(record().status, "interrupted");
  assert.deepEqual(listOpenHandoffs(), []);
  const next = acquire("outpost");
  assert.equal(next.ok, true, "the profile is free for a new handoff");
  assert.equal(record().status, "open");
});

test("a live owner keeps its handoff: the boot pass does not steal a worker's open link", async () => {
  plant({ pid: process.pid, owner: ownerIdentity(process.pid) });
  const screen = fakeScreen();
  assert.equal(await reap({ profiles: screen }), null);
  assert.equal(screen.exposed.has("outpost"), true);
  assert.equal(record().status, "open");
});

test("a recycled PID is not the owner: same number, different process start", async () => {
  const mine = ownerIdentity(process.pid);
  plant({ pid: process.pid, owner: { ...mine, start: String(Number(mine.start) + 1) } });
  const screen = fakeScreen();
  const reaped = await reap({ profiles: screen });
  assert.equal(reaped.revoked, true);
  assert.equal(record().status, "interrupted");
});

test("a handoff written in another PID namespace is not judged by a PID this process cannot see: it stays until its deadline", async () => {
  // dispatch asks and escalation reaps, in containers of their own (a compose install): the asker's PID is nothing to the reaper.
  const mine = ownerIdentity(process.pid);
  plant({ owner: { ...mine, pidNs: "pid:[1]" } });
  const screen = fakeScreen();
  assert.equal(await reap({ profiles: screen }), null, "an owner that cannot be seen is not an owner that is gone");
  assert.equal(record().status, "open");
  assert.equal(acquire("outpost").ok, false, "and the profile is still held");
  plant({ owner: { ...mine, pidNs: "pid:[1]" }, deadline: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await reap({ profiles: screen })).why.startsWith("its deadline"), true, "the deadline still closes it");
});

test("a teardown that fails leaves the record open to retry: the link is never reported revoked while up", async () => {
  plant();
  const screen = fakeScreen(true);
  const reaped = await reap({ profiles: screen });
  assert.equal(reaped.revoked, false);
  assert.equal(screen.exposed.has("outpost"), true);
  assert.equal(record().status, "open");
  // The next tick, with the browser tooling back, finishes the job.
  const retry = await reap({ profiles: fakeScreen() });
  assert.equal(retry.revoked, true);
  assert.equal(record().status, "interrupted");
});

test("an expired handoff is marked expired, not interrupted, even with its owner alive", async () => {
  plant({ pid: process.pid, deadline: new Date(Date.now() - 1000).toISOString() });
  const reaped = await reap({ profiles: fakeScreen() });
  assert.equal(reaped.revoked, true);
  assert.equal(record().status, "expired");
});

test("a terminal record is not overwritten by a late writer (a slow poller finishing after the reaper)", async () => {
  plant({ pid: process.pid, deadline: new Date(Date.now() - 1000).toISOString() });
  await reap({ profiles: fakeScreen() });
  assert.equal(record().status, "expired");
  // pollAndClose wakes up late and tries to record that he answered.
  updateRecord("outpost", "22222222-2222-2222-2222-222222222222", { status: "resumed", note: "late" });
  assert.equal(record().status, "expired");
  assert.notEqual(record().note, "late");
  // Non-status patches on a live record still apply.
  plant({ pid: process.pid });
  updateRecord("outpost", "22222222-2222-2222-2222-222222222222", { gateId: "g2" });
  assert.equal(record().gateId, "g2");
});

test("reaching a terminal state clears the kept screen port, so a closed handoff leaves no screen behind on disk", async () => {
  plant();
  assert.equal(record().screen.port, 6091);
  await reap({ profiles: fakeScreen() });
  assert.equal(record().screen, null);
  assert.ok(!readFileSync(recordFile, "utf8").includes("6091"));
});

test("only an open record transitions; a terminal one never moves", () => {
  assert.equal(canTransition(HANDOFF_STATUS.OPEN, HANDOFF_STATUS.INTERRUPTED), true);
  assert.equal(canTransition(HANDOFF_STATUS.OPEN, HANDOFF_STATUS.OPEN), false);
  assert.equal(canTransition(HANDOFF_STATUS.EXPIRED, HANDOFF_STATUS.RESUMED), false);
});

test("an open handoff is told to the broker as a pin on its profile that lapses by itself, and a closed one is not told", async () => {
  const { openHandoffHolds } = await import("./handoff.mjs");
  plant({ status: "open", pid: process.pid });
  const [h] = openHandoffHolds(60_000);
  assert.equal(h.profile, "outpost");
  assert.equal(h.kind, "approval");
  assert.equal(h.ttlMs, 120_000, "two repeat periods, so a closed handoff lets go without a release");
  plant({ status: "open", pid: process.pid, deadline: new Date(Date.now() + 30_000).toISOString() });
  assert.ok(openHandoffHolds(60_000)[0].ttlMs <= 30_000, "never past the deadline");
  plant({ status: "expired", pid: process.pid });
  assert.deepEqual(openHandoffHolds(60_000), []);
});

test("a leftover single record of an earlier release is never read, and goes once its deadline passes", async () => {
  rmSync(join(stateDir, "by-profile"), { recursive: true, force: true });
  const old = (deadline) => writeFileSync(legacyFile, JSON.stringify({ id: "old", profile: "outpost", status: "open", deadline: new Date(deadline).toISOString() }));
  old(Date.now() + 60_000);
  assert.deepEqual(listOpenHandoffs(), []);
  assert.equal(acquire("outpost").ok, true, "it holds nothing");
  await reapHandoffs({ profiles: fakeScreen() });
  assert.equal(existsSync(legacyFile), true, "an older release could still be finishing it");
  old(Date.now() - 1000);
  await reapHandoffs({ profiles: fakeScreen() });
  assert.equal(existsSync(legacyFile), false);
});
