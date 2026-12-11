// LOR-785: the two small files of the connector wizards (the last check of each connector, and the connectors waiting for their tools to be classified).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SERVERS, checkProblem, checkSummary, openConnectorChecks, openConnectorPending } from "./connector-checks.mjs";

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "checks-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

test("a check is kept with the time it was made, and read back for the servers that exist; the others are dropped on read", (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const times = ["2026-11-01T10:00:00.000Z", "2026-11-01T10:30:00.000Z", "2026-11-01T11:00:00.000Z"];
  const checks = openConnectorChecks({ file: join(s.dir, "state", "connector-checks.json"), now: () => new Date(times.shift()) });
  assert.deepEqual(checks.read(["crm"]), {}, "no file yet");
  const first = checks.record("crm", { ok: true, tools: 4, asks: 2, call: { ok: true, count: 7 } });
  assert.deepEqual(first, { at: "2026-11-01T10:00:00.000Z", ok: true, tools: 4, asks: 2, call: { ok: true, count: 7 } });
  checks.record("gone", { ok: false, code: "unreachable", reason: "Nothing answered at that address" });
  assert.deepEqual(Object.keys(checks.read(["crm", "gone", "never"])).sort(), ["crm", "gone"]);
  assert.deepEqual(checks.read(["crm"]), { crm: first }, "only the servers asked about");
  assert.equal(statSync(join(s.dir, "state", "connector-checks.json")).mode & 0o777, 0o600);
  // A newer check replaces the older one.
  assert.equal(checks.record("crm", { ok: false, code: "auth" }).at, "2026-11-01T11:00:00.000Z");
  assert.deepEqual(checks.read(["crm"]).crm, { at: "2026-11-01T11:00:00.000Z", ok: false, code: "auth" });
});

test("what is kept is our own summary: unknown keys, wrong kinds and long text do not get in", () => {
  assert.equal(checkSummary(null), null);
  assert.equal(checkSummary({ tools: 3 }), null);
  assert.equal(checkSummary({ ok: "yes" }), null);
  const kept = checkSummary({ ok: true, tools: 2.5, asks: -1, code: "Bad Code", reason: `a\nb${"x".repeat(500)}`, call: { ok: "y" }, injected: "x", status: 200, header: "Authorization" });
  assert.deepEqual(Object.keys(kept).sort(), ["ok", "reason"]);
  assert.equal(kept.reason.length, 300);
  assert.ok(!kept.reason.includes("\n"));
  assert.deepEqual(checkSummary({ ok: false, tools: 0, asks: 0, code: "no_key", call: { ok: false } }), { ok: false, tools: 0, asks: 0, code: "no_key", call: { ok: false } });
});

test("the strict form names what is wrong and lets unknown keys through to be dropped", () => {
  assert.equal(checkProblem({ ok: true, tools: 3, anything: "else" }), null);
  assert.match(checkProblem(null), /object/);
  assert.match(checkProblem({}), /ok/);
  assert.match(checkProblem({ ok: true, tools: -1 }), /tools/);
  assert.match(checkProblem({ ok: true, asks: "2" }), /asks/);
  assert.match(checkProblem({ ok: true, code: "X" }), /code/);
  assert.match(checkProblem({ ok: true, reason: 3 }), /reason/);
  assert.match(checkProblem({ ok: true, call: { ok: 1 } }), /call/);
  assert.match(checkProblem({ ok: true, call: { ok: true, count: 1.2 } }), /count/);
});

test("at most 200 servers are kept, the newest first to stay; a damaged file reads as empty and is rewritten whole", (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const file = join(s.dir, "connector-checks.json");
  let tick = 0;
  const checks = openConnectorChecks({ file, now: () => new Date(Date.UTC(2026, 10, 1, 0, 0, tick++)) });
  for (let i = 0; i < MAX_SERVERS + 5; i++) checks.record(`server-${i}`, { ok: true });
  const all = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(Object.keys(all).length, MAX_SERVERS);
  assert.ok(!("server-0" in all) && "server-204" in all, "the oldest went");
  writeFileSync(file, "{ not json");
  assert.deepEqual(checks.read(["server-204"]), {});
  checks.record("server-1", { ok: true });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["server-1"]);
  writeFileSync(file, JSON.stringify({ a: { at: 5, ok: true }, b: "x", c: { at: "2026-01-01T00:00:00.000Z", ok: "yes" }, d: { at: "2026-01-01T00:00:00.000Z", ok: true } }));
  assert.deepEqual(Object.keys(checks.read(["a", "b", "c", "d"])), ["d"], "a record that is not a check is not read");
});

test("the connectors waiting for their tools to be classified: add, get, remove, and prune to the servers that exist", (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const pending = openConnectorPending({ file: join(s.dir, "connector-pending.json"), now: () => new Date("2026-11-01T10:00:00.000Z") });
  assert.equal(pending.get("tracker"), null);
  pending.add("tracker", "cy@example.com");
  pending.add("crm", "ann@example.com");
  assert.deepEqual(pending.get("tracker"), { by: "cy@example.com", at: "2026-11-01T10:00:00.000Z" });
  pending.prune(["tracker", "linear"]);
  assert.equal(pending.get("crm"), null);
  assert.notEqual(pending.get("tracker"), null);
  pending.remove("tracker");
  pending.remove("tracker");
  assert.equal(pending.get("tracker"), null);
  pending.add("x", `${"e".repeat(400)}\n`);
  assert.equal(pending.get("x").by.length, 320);
  assert.equal(pending.get("constructor"), null, "a name of Object's own is no record");
});
