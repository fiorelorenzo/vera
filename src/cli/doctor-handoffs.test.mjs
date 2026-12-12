import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOpenHandoffs } from "./lib/doctor-handoffs.mjs";

const tenant = { features: { escalation: true } };
const health = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 503, json: async () => body });
const NOW = Date.parse("2026-10-05T12:00:00Z");

test("no open handoff passes", async () => {
  assert.equal((await checkOpenHandoffs(tenant, health({ openHandoffs: [] }), 1, NOW)).status, "pass");
});

test("an open handoff inside its window is listed, not failed", async () => {
  const open = [{ profile: "outpost", requestedBy: "assistant", requestedAt: "2026-10-05T11:50:00Z", deadline: "2026-10-05T12:10:00Z" }];
  const r = await checkOpenHandoffs(tenant, health({ openHandoffs: open }), 1, NOW);
  assert.equal(r.status, "pass");
  assert.match(r.reason, /outpost/);
});

test("a handoff still open past its deadline fails", async () => {
  const open = [{ profile: "outpost", requestedBy: "assistant", requestedAt: "2026-10-05T11:00:00Z", deadline: "2026-10-05T11:20:00Z" }];
  const r = await checkOpenHandoffs(tenant, health({ openHandoffs: open }), 1, NOW);
  assert.equal(r.status, "fail");
  assert.match(r.reason, /past their deadline/);
});

test("an unreachable escalation service is a failure, a disabled feature is skipped", async () => {
  const down = async () => { throw new Error("ECONNREFUSED"); };
  assert.equal((await checkOpenHandoffs(tenant, down, 1, NOW)).status, "fail");
  assert.equal((await checkOpenHandoffs({ features: { escalation: false } }, down, 1, NOW)).status, "skipped");
});

test("a control check that failed and has not succeeded since is a failure, even with nothing open", async () => {
  const body = { openHandoffs: [], browserControlFailures: { count: 3, recent: 3, last: { at: "2026-10-05T11:00:00.000Z", error: "browserProfiles is not defined" }, lastOkAt: null } };
  const r = await checkOpenHandoffs(tenant, health(body), 1, NOW);
  assert.equal(r.status, "fail");
  assert.match(r.reason, /3 time\(s\).*not succeeded since.*browserProfiles is not defined/);
});

test("it stays red past the hour window, because no traffic is not proof the fault is gone", async () => {
  const body = { openHandoffs: [], browserControlFailures: { count: 1, recent: 0, last: { at: "2026-10-04T01:00:00.000Z", error: "profiles.json unreadable" }, lastOkAt: null } };
  assert.equal((await checkOpenHandoffs(tenant, health(body), 1, NOW)).status, "fail");
});

test("it clears once a check has succeeded after the last failure", async () => {
  const last = { at: "2026-10-05T11:00:00.000Z", error: "blip" };
  const cleared = { openHandoffs: [], browserControlFailures: { count: 1, recent: 1, last, lastOkAt: "2026-10-05T11:00:05.000Z" } };
  assert.equal((await checkOpenHandoffs(tenant, health(cleared), 1, NOW)).status, "pass");
  const stillBroken = { openHandoffs: [], browserControlFailures: { count: 2, recent: 2, last: { at: "2026-10-05T11:00:09.000Z", error: "blip" }, lastOkAt: "2026-10-05T11:00:05.000Z" } };
  assert.equal((await checkOpenHandoffs(tenant, health(stillBroken), 1, NOW)).status, "fail", "a later failure re-opens it");
});

test("a container harness is checked like a local one: its browsers have a screen since LOR-764, so a handoff past its deadline is a finding", async () => {
  const open = [{ profile: "chat", requestedBy: "person", requestedAt: "2026-01-01T00:00:00Z", deadline: new Date(NOW - 1000).toISOString() }];
  for (const harness of ["local", "container"]) {
    const r = await checkOpenHandoffs({ harness, features: { escalation: true } }, health({ openHandoffs: open }), 1, NOW);
    assert.equal(r.status, "fail", harness);
  }
});
