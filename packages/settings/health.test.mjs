// LOR-783: the Settings service's read of the installation's own check: who may ask, what a person is told (broken parts first, in the check's own words), the check that is not
// running any more, and an installation that has it off.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHealth } from "./health.mjs";
import { ADMIN, NOBODY, READER, can } from "./test-support.mjs";

const AT = "2026-11-01T10:00:00.000Z";
const entry = (over) => ({ group: "containers", status: "ok", last: "pass", reason: null, fails: 0, passes: 3, since: "2026-11-01T09:00:00.000Z", told: false, owes: null, ...over });

function rig({ tenant = { id: "homebase", features: { selfMonitor: true } }, state, nowMs = Date.parse(AT) + 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "health-"));
  if (state) {
    mkdirSync(join(dir, "self-monitor"));
    writeFileSync(join(dir, "self-monitor", "state.json"), JSON.stringify(state));
  }
  const audited = [];
  const health = createHealth({ stateDir: dir, audit: { record: (e) => audited.push(e) }, can, tenantNow: async () => tenant, now: () => new Date(nowMs) });
  return { health, audited, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a broken part comes first with the check's own sentence and when it broke; a part that failed once is still working", async () => {
  const r = rig({ state: { version: 1, at: AT, checks: { "assistant-watch": entry({}), "assistant-pages": entry({ status: "broken", last: "fail", reason: "container is exited", since: "2026-11-01T09:58:00.000Z", told: true }), "assistant-skills": entry({ last: "fail", reason: "container health is unhealthy", fails: 1 }) } } });
  try {
    const answer = await r.health.read(READER);
    assert.equal(answer.enabled, true);
    assert.equal(answer.ok, false);
    assert.equal(answer.stale, false);
    assert.deepEqual(answer.checks.map((c) => [c.name, c.status, c.reason]), [
      ["assistant-pages", "broken", "container is exited"],
      ["assistant-skills", "ok", "container health is unhealthy"],
      ["assistant-watch", "ok", null],
    ]);
    assert.equal(answer.checks[0].since, "2026-11-01T09:58:00.000Z");
  } finally {
    r.done();
  }
});

test("everything working is ok; a result that is not from the last few minutes says the check is not running; no result yet is not ok", async () => {
  const state = { version: 1, at: AT, checks: { "assistant-watch": entry({}) } };
  const fine = rig({ state });
  const old = rig({ state, nowMs: Date.parse(AT) + 6 * 60_000 });
  const none = rig();
  try {
    assert.deepEqual([(await fine.health.read(ADMIN)).ok, (await fine.health.read(ADMIN)).stale], [true, false]);
    assert.deepEqual([(await old.health.read(ADMIN)).ok, (await old.health.read(ADMIN)).stale], [true, true]);
    assert.deepEqual(await none.health.read(ADMIN), { enabled: true, checkedAt: null, stale: true, ok: false, checks: [] });
  } finally {
    for (const r of [fine, old, none]) r.done();
  }
});

test("somebody without settings.read is refused and the refusal is audited; an installation with the check off says so", async () => {
  const r = rig();
  const off = rig({ tenant: { id: "homebase", features: { selfMonitor: false } } });
  try {
    await assert.rejects(() => r.health.read(NOBODY), { code: "forbidden", status: 403 });
    assert.deepEqual(r.audited.map((a) => [a.action, a.outcome]), [["read", "denied"]]);
    assert.deepEqual(await off.health.read(ADMIN), { enabled: false });
  } finally {
    r.done();
    off.done();
  }
});
