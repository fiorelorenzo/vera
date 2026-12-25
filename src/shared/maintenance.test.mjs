// The marker the installation's check reads to know that something is changing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdMaintenance, maintenanceDir, quietUntil } from "./maintenance.mjs";

test("a change keeps the check quiet while it works and counts from its end; one that died or hangs does not keep it quiet for ever", (t) => {
  const state = mkdtempSync(join(tmpdir(), "maintenance-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dir = maintenanceDir(state);
  let clock = Date.parse("2026-12-25T03:00:00Z");
  const now = () => clock;
  assert.equal(quietUntil(dir, clock), 0);

  const done = holdMaintenance(state, "update", { now });
  clock += 60_000;
  assert.equal(quietUntil(dir, clock), clock, "working");
  done();
  const ended = clock;
  clock += 600_000;
  assert.equal(quietUntil(dir, clock), ended, "over: failures count from its end");

  holdMaintenance(state, "up", { now });
  const beat = clock;
  clock += 3 * 60_000;
  assert.equal(quietUntil(dir, clock), beat, "three minutes without a heartbeat: its holder is gone");

  const hung = clock + 60_000;
  holdMaintenance(state, "settings", { now });
  const limit = clock + 3 * 3600_000;
  clock = hung;
  assert.equal(quietUntil(dir, clock), clock);
  assert.equal(quietUntil(dir, limit + 3600_000) <= limit, true, "a holder that has been at it for hours counts as stuck");
});

test("the heartbeat goes on while the holder waits for a command without letting its own timers run", (t) => {
  const state = mkdtempSync(join(tmpdir(), "maintenance-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const done = holdMaintenance(state, "up", { every: 20 });
  t.after(done);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  const beat = readdirSync(maintenanceDir(state)).find((name) => name.endsWith(".beat"));
  assert.ok(Date.now() - Date.parse(readFileSync(join(maintenanceDir(state), beat), "utf8")) < 1000);
});
