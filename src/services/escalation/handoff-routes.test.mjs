// LOR-519/520/521 at the server boundary. These boot the real escalation server (no stubs for
// the route or the harness) in a fresh $HOME with a tenant on the container harness (the profile of a debugging port is found in its `containerBrowser` block; the daemon is a stand-in
// `docker` that has nothing to report) and planted handoff records, because the previous version of this route threw a ReferenceError that its tests,
// which served the pure verdict function from a fake, never saw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readLast } from "./decision-log.mjs";
import { writeBrowserSecret, writeTenant } from "../dispatch/multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = "SECRETTOKEN0123456789abcdef";
// The two browser voices of the fixture tenant, on ports nothing serves: the profile `personal` is the one a handoff holds, `studio` the free one.
const PERSONAL = 59395;
const STUDIO = 59391;

// The Docker the service asks about the profiles made from Settings has none to report.
async function boot(t) {
  const home = mkdtempSync(join(tmpdir(), "escalation-routes-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  writeTenant(join(home, "tenant"), { browserPorts: { personal: PERSONAL, studio: STUDIO } });
  writeBrowserSecret(join(home, "clients"));
  const { child, base, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, ASSISTANT_TENANT_DIR: join(home, "tenant"), ASSISTANT_CLIENTS_DIR: join(home, "clients"), BROWSER_DECISION_LOG: join(home, "decisions.jsonl") } });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  const plant = (profile, record) => {
    const dir = join(home, ".local/state/agent-handoff/by-profile");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${profile}.json`), JSON.stringify(record));
  };
  const control = async (body) =>
    (await fetch(`${base}/browser-gate/control`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const health = async () => (await fetch(`${base}/health`)).json();
  const rows = () => readLast(join(home, "decisions.jsonl"), 50);
  return { home, rows, base, plant, control, health, stderr: output };
}

test("/browser-gate/control refuses while a handoff is open, then until a fresh snapshot, through the real server", async (t) => {
  const s = await boot(t);
  const T0 = Date.now() - 60_000;
  s.plant("personal", { id: "11111111-1111-1111-1111-111111111111", profile: "personal", status: "open", exposed: true, reason: "Login su Buffer", resolvedAt: null });

  const held = await s.control({ tool: "click", cdpPort: PERSONAL, lastSnapshotAt: Date.now(), initiator: "worker", runId: "LOR-77" });
  assert.equal(held.allowed, false);
  assert.equal(held.code, "HUMAN_HAS_CONTROL");
  // LOR-514: the refusal has its decision-log row, with the shim's initiator, and the answer names it.
  const [heldRow] = s.rows();
  assert.equal(heldRow.id, held.decisionId);
  assert.deepEqual([heldRow.tool, heldRow.verdict, heldRow.note, heldRow.initiator, heldRow.runId], ["click", "refused", "held", "worker", "LOR-77"]);
  assert.equal((await s.control({ cdpPort: STUDIO, lastSnapshotAt: null })).allowed, true, "another profile is free");

  s.plant("personal", { id: "11111111-1111-1111-1111-111111111111", profile: "personal", status: "closed", exposed: true, reason: "Login su Buffer", resolvedAt: new Date(T0).toISOString() });
  const stale = await s.control({ tool: "fill", cdpPort: PERSONAL, lastSnapshotAt: T0 - 1000, initiator: "person" });
  assert.equal(stale.code, "SNAPSHOT_REQUIRED");
  const rows = s.rows();
  assert.deepEqual([rows.length, rows[1].tool, rows[1].verdict, rows[1].note, rows[1].initiator], [2, "fill", "refused", "snapshot-required", "person"]);
  assert.equal((await s.control({ cdpPort: PERSONAL, lastSnapshotAt: T0 + 1000 })).allowed, true);
  assert.equal(s.rows().length, 2, "an allowed call writes no row here: the gate's own route records those");
  assert.equal((await s.control({ cdpPort: PERSONAL, lastSnapshotAt: null, mutating: false })).allowed, true, "a non-page-changing tool needs no re-read");

  const ok = (await s.health()).browserControlFailures;
  assert.equal(ok.count, 0, "none of that was a swallowed failure");
  assert.ok(ok.lastOkAt, "successful checks are recorded, which is what clears doctor");
  assert.doesNotMatch(s.stderr(), /browser control check failed/);
});

test("/health lists open handoffs without any url or token", async (t) => {
  const s = await boot(t);
  const dir = join(s.home, ".local/state/agent-handoff");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "current.json"),
    JSON.stringify({
      id: "22222222-2222-2222-2222-222222222222", profile: "personal", reason: "Login", requestedBy: "assistant", status: "open",
      pid: process.pid, requestedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
      url: `http://box:6190/h/22222222-2222-2222-2222-222222222222/${TOKEN}`, owner: { bootId: "b", start: "1" },
    }),
  );
  const h = await s.health();
  assert.equal(h.openHandoffs.length, 1);
  assert.equal(h.openHandoffs[0].profile, "personal");
  assert.doesNotMatch(JSON.stringify(h), new RegExp(TOKEN));
});
