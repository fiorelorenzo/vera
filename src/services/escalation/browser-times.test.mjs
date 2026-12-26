// What the service keeps of a call's time, and what the command says of it. The records arrive over the real route of a
// real server, and the command is run as a person runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTimesLog, formatSummary, readTimes, summarise } from "./browser-times.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "browser-times-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a posted time is kept without anything but the tool, the result and milliseconds, and the command names the longest phase", async (t) => {
  const home = scratch(t);
  const env = { ...process.env, HOME: home, VERA_TENANT_DIR: join(home, "no-tenant") };
  const { child, port } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env });
  t.after(() => child.kill("SIGTERM"));
  const post = async (body) => (await fetch(`http://127.0.0.1:${port}/browser-gate/times`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const click = { tool: "click", result: "ok", ms: 3200, phases: { wait: 100, gate: 200, browser: 2900 } };
  assert.equal((await post({ ...click, url: "https://example.test/account", uid: "1_2", person: "u1", conversation: "c1", args: { value: "typed words" }, phases: { ...click.phases, "https://example.test": 1 } })).ok, true);
  assert.equal((await post({ tool: "typed words here", result: "failed", ms: 10, phases: {} })).ok, true);
  assert.equal((await post({ tool: "click", result: "typed words", ms: 10, phases: {} })).ok, false, "a result that is not one of the three");

  const file = join(home, ".local/state/agent-escalation/browser-times.jsonl");
  const kept = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(kept.map(({ ts, ...record }) => record), [click, { tool: "other", result: "failed", ms: 10, phases: {} }]);
  assert.equal((statSync(file).mode & 0o777), 0o600);

  const printed = execFileSync(process.execPath, [join(HERE, "browser-times.mjs"), "--days", "1"], { env, encoding: "utf8" });
  assert.match(printed, /click: 1 calls \(0 failed, 0 refused and left out of the figures\), longest phase: browser/);
  assert.match(printed, /browser +2900 +2900/);
});

test("the figures are the middle case and the 90th percentile of the calls that ran, by tool, over the period", (t) => {
  const file = join(scratch(t), "times.jsonl");
  const at = { now: () => new Date("2027-01-20T12:00:00Z") };
  createTimesLog({ file, now: () => new Date("2026-12-01T12:00:00Z") }).record({ tool: "fill", result: "ok", ms: 99_999, phases: { browser: 99_999 } });
  const log = createTimesLog({ file, ...at });
  for (let n = 1; n <= 10; n++) log.record({ tool: "fill", result: n === 10 ? "failed" : "ok", ms: n * 100 + 50, phases: { wait: 50, gate: n * 100 } });
  log.record({ tool: "fill", result: "refused", ms: 1, phases: { wait: 1 } });
  const [fill] = summarise(readTimes(file, Date.parse("2027-01-01T00:00:00Z")));
  assert.deepEqual(fill, {
    tool: "fill",
    calls: 11,
    failed: 1,
    refused: 1,
    total: { middle: 550, slow: 950 },
    phases: [{ phase: "wait", middle: 50, slow: 50 }, { phase: "gate", middle: 500, slow: 900 }],
    longest: "gate",
  });
  assert.match(formatSummary(summarise([]), 30), /No browser calls recorded in the last 30 days/);
});

test("the file never holds more than two segments, and a full one does not lose what was just written", (t) => {
  const file = join(scratch(t), "times.jsonl");
  const log = createTimesLog({ file, maxBytes: 500 });
  for (let n = 0; n < 100; n++) log.record({ tool: "click", result: "ok", ms: n, phases: {} });
  assert.ok(statSync(file).size < 700 && statSync(`${file}.1`).size < 700);
  assert.equal(readTimes(file).at(-1).ms, 99);
});

test("a record is gone within two months of use, also across a restart of the service", (t) => {
  const file = join(scratch(t), "times.jsonl");
  const day = (n) => new Date(Date.parse("2026-12-01T00:00:00Z") + n * 24 * 60 * 60 * 1000);
  // A new log for each record: what it knows of the segment comes from the file.
  const recordOn = (n) => createTimesLog({ file, now: () => day(n) }).record({ tool: "click", result: "ok", ms: n, phases: {} });
  for (const n of [0, 29, 30, 59]) recordOn(n);
  assert.deepEqual(readTimes(file).map((r) => r.ms), [0, 29, 30, 59]);
  recordOn(60);
  assert.deepEqual(readTimes(file).map((r) => r.ms), [30, 59, 60]);
});
