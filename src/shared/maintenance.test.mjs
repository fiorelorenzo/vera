// The marker the installation's check reads to know that something is changing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdMaintenance, maintenanceDir, quietUntil } from "./maintenance.mjs";

test("a change keeps the check quiet while it works and counts from its end; one that died or hangs does not keep it quiet for ever", (t) => {
  const state = mkdtempSync(join(tmpdir(), "maintenance-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval"] });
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

  const stuck = holdMaintenance(state, "settings", { now });
  clock += 4 * 3600_000;
  t.mock.timers.tick(20_000);
  assert.ok(quietUntil(dir, clock + 60_000) < clock + 60_000, "it beat a minute ago, but has been at it for four hours");
  stuck();
});
