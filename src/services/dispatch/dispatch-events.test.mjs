// LOR-607: what a run's typed event log gives dispatch, in place of the `EXIT=` / `=== REPORT ===`
// text it used to parse. Every path is a fresh $HOME (dispatch.mjs reads its state directory at
// import), so the live run records are never touched, and the chat is pointed at a closed port.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-events-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
process.env.HOME = home;
const tenantDir = join(home, "tenant");
mkdirSync(tenantDir, { recursive: true });
const fixture = readFileSync(join(HERE, "..", "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8");
writeFileSync(join(tenantDir, "tenant.yaml"), fixture);
process.env.ASSISTANT_TENANT_DIR = tenantDir;
process.env.LIBRECHAT_INBOX_URL = "http://127.0.0.1:9/api/tenant/inbox";
process.env.LIBRECHAT_PUSH_FILE = join(home, "push.json");
const dispatch = await import("./dispatch.mjs");

after(() => rmSync(home, { recursive: true, force: true }));

const eventsOf = (id) => join(RUNS, `${id.toLowerCase()}.events.jsonl`);
const recordOf = (id) => join(RUNS, `${id.toLowerCase()}.json`);
function writeRun(identifier, record = {}, events = null) {
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(recordOf(identifier), JSON.stringify({ identifier, kind: "task", state: "running", startedAt: "2026-10-19T10:00:00.000Z", ...record }));
  if (events) writeFileSync(eventsOf(identifier), `${events.map((e, i) => JSON.stringify({ seq: i + 1, at: `2026-10-19T10:00:${String(i).padStart(2, "0")}.000Z`, ...e })).join("\n")}\n`);
}
const readRun = (id) => JSON.parse(readFileSync(recordOf(id), "utf8"));

const ENDED = [
  { type: "run.started", sessionId: "s" },
  { type: "tool", id: "t1", title: "$ pnpm test", toolKind: "execute", status: "pending" },
  { type: "message", text: "Running the tests.", final: false },
  { type: "tool", id: "t1", status: "completed", output: "ok" },
  { type: "plan", entries: [{ content: "test", status: "completed", priority: "medium" }] },
  { type: "message", text: "Fixed it: the PR is up.", final: true },
  { type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "Fixed it: the PR is up.", usage: { totalTokens: 1234, costUsd: 0.5 } },
];

test("runOutput reads stop reason, report, usage and exit code from the events, not from text", () => {
  writeRun("task-out", {}, ENDED);
  const out = dispatch.runOutput("task-out");
  assert.equal(out.report, "Fixed it: the PR is up.");
  assert.equal(out.stopReason, "end_turn");
  assert.equal(out.exitCode, 0);
  assert.equal(out.usage.totalTokens, 1234);
  assert.equal(out.rows, undefined, "the model's run_output does not carry the rows");
  assert.match(out.output, /ok \$ pnpm test/);
  assert.ok(!out.output.includes("=== REPORT ==="));
  const forHead = dispatch.runOutput("task-out", { rows: true });
  assert.deepEqual(forHead.rows.map((r) => r.type), ["tool", "message", "message"]);
  assert.equal(forHead.rows[0].status, "completed");
  assert.equal(forHead.plan[0].content, "test");
});

test("runOutput honours tail, and says so for a run that has written nothing yet", () => {
  writeRun("task-tail", {}, ENDED);
  const out = dispatch.runOutput("task-tail", { tail: 1 });
  assert.equal(out.truncated, true);
  assert.equal(out.output.split("\n").length, 1);
  writeRun("task-quiet");
  assert.match(dispatch.runOutput("task-quiet").note, /has not written anything yet/);
  assert.throws(() => dispatch.runOutput("task-nobody"), /no assignment recorded/);
});

test("a live run has no report and no stop reason yet", () => {
  writeRun("task-live", {}, ENDED.slice(0, 3));
  const out = dispatch.runOutput("task-live");
  assert.equal(out.report, null);
  assert.equal(out.stopReason, null);
  assert.equal(out.exitCode, null);
});

test("a run whose agent was not signed in says so", () => {
  writeRun("task-login", { state: "failed" }, [{ type: "needs-login", message: "omp is not signed in on this machine." }, { type: "run.ended", ok: false, stopReason: "needs-login", exitCode: 3, report: null, error: "omp is not signed in on this machine." }]);
  const out = dispatch.runOutput("task-login");
  assert.equal(out.stopReason, "needs-login");
  assert.equal(out.error, "omp is not signed in on this machine.");
  assert.equal(out.needsLogin.message, "omp is not signed in on this machine.");
});

test("the head's list carries the report of a run that just ended", () => {
  writeRun("task-listed", { state: "finished", finishedAt: new Date().toISOString(), exitCode: 0 }, ENDED);
  const row = dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-listed");
  assert.equal(row.report, "Fixed it: the PR is up.");
  assert.equal(row.terminal, undefined, "no terminal handle any more");
  assert.equal(row.taskId, undefined);
  writeRun("task-old", {});
  assert.equal(dispatch.listRuns().find((r) => r.identifier === "task-old").report, undefined, "the model's list does not carry reports");
});

test("the head's list carries what a live run reported so far, and nothing once its usage is on the record", () => {
  const usage = (costUsd, used = 100) => ({ type: "usage", used, size: 1000, costUsd });
  writeRun("task-live-cost", {}, [{ type: "run.started" }, usage(0.1, 100), usage(0.25, 200), usage(null, 300)]);
  const live = () => dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-live-cost");
  assert.deepEqual(live().liveUsage, { costUsd: 0.25, used: 300, size: 1000 }, "the newest cost the agent ever said, with the newest context");
  assert.equal(live().usage, null);

  writeRun("task-live-none", {}, [{ type: "run.started" }, usage(null, 50)]);
  assert.equal(dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-live-none").liveUsage.costUsd, null, "an agent that reports no cost is null, never zero");
  writeRun("task-live-quiet", {}, [{ type: "run.started" }]);
  assert.equal(dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-live-quiet").liveUsage, null);

  writeRun("task-live-cost", { usage: { costUsd: 0.3 } }, [{ type: "run.started" }, usage(0.25), { type: "run.ended", ok: true, usage: { costUsd: 0.3 } }]);
  assert.equal(live().liveUsage, null, "an ended agent's cost is its usage, not progress");
  assert.equal(live().usage.costUsd, 0.3);
  writeRun("task-done", { state: "finished", finishedAt: "2026-10-19T10:05:00.000Z", exitCode: 0 }, [usage(0.2)]);
  assert.equal(dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-done").liveUsage, null);
  assert.equal(dispatch.listRuns().find((r) => r.identifier === "task-live-quiet").liveUsage, undefined, "the model's list does not carry it");
});

const finish = (id, code) => execFileSync(process.execPath, [join(HERE, "dispatch.mjs"), "--internal-finish", id, String(code)], { encoding: "utf8", timeout: 60_000 });

test("--internal-finish: an ad-hoc task is finished or failed by its exit code", () => {
  writeRun("task-fin-ok", {}, ENDED);
  finish("task-fin-ok", 0);
  assert.deepEqual([readRun("task-fin-ok").state, readRun("task-fin-ok").exitCode], ["finished", 0]);
  writeRun("task-fin-bad", {}, [{ type: "run.ended", ok: false, stopReason: "error", exitCode: 1, report: null, error: "boom" }]);
  finish("task-fin-bad", 1);
  assert.deepEqual([readRun("task-fin-bad").state, readRun("task-fin-bad").exitCode], ["failed", 1]);
});

test("--internal-finish: an issue run that ended on its own stays until its PR merges; one that did not stops holding its slot", () => {
  writeRun("LOR-9001", { kind: "issue", title: "t" }, ENDED);
  finish("LOR-9001", 0);
  assert.equal(readRun("LOR-9001").state, "running", "the reaper closes it after the merge");
  writeRun("LOR-9002", { kind: "issue", title: "t" }, [{ type: "run.ended", ok: false, stopReason: "needs-login", exitCode: 3, report: null, error: "not signed in" }]);
  finish("LOR-9002", 3);
  assert.deepEqual([readRun("LOR-9002").state, readRun("LOR-9002").exitCode], ["failed", 3]);
});

// LOR-710: the usage the agent reported goes on the run's record, for every run that reports one.
test("--internal-finish: the usage of run.ended goes on the record, also for an issue run that stays until its PR merges; a run that reported none gets none", () => {
  writeRun("task-use", {}, ENDED);
  finish("task-use", 0);
  assert.deepEqual([readRun("task-use").usage.costUsd, readRun("task-use").state], [0.5, "finished"]);
  writeRun("LOR-9003", { kind: "issue", title: "t" }, [{ type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "r", usage: { inputTokens: 100, outputTokens: 7, cachedTokens: 40, costUsd: null, model: "m1" } }]);
  finish("LOR-9003", 0);
  assert.equal(readRun("LOR-9003").state, "running", "the state is still the reaper's to move");
  assert.deepEqual(readRun("LOR-9003").usage, { inputTokens: 100, outputTokens: 7, cachedTokens: 40, costUsd: null, model: "m1" });
  assert.equal(dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "LOR-9003").usage.model, "m1", "the head's list carries it");
  writeRun("task-nouse", {}, [{ type: "run.ended", ok: false, stopReason: "error", exitCode: 1, report: null, usage: { inputTokens: null, outputTokens: null, costUsd: null, model: null } }]);
  finish("task-nouse", 1);
  assert.equal("usage" in readRun("task-nouse"), false);
  assert.equal(dispatch.listRuns({ forHead: true }).find((r) => r.identifier === "task-nouse").usage, null);
});

test("the head's rows keep the panel light (no raw input or content), and the transcript is read in pages", () => {
  const big = "z".repeat(20_000);
  writeRun("task-page", { state: "finished", finishedAt: new Date().toISOString() }, [
    { type: "run.started", sessionId: "s" },
    { type: "thought", text: "thinking", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:00:01.000Z" },
    { type: "tool", id: "t1", title: "$ big", toolKind: "execute", status: "pending", input: "big", rawInput: { command: big } },
    { type: "tool", id: "t1", status: "completed", content: [{ type: "text", text: big }] },
    { type: "message", text: "Done.", final: true },
    { type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "Done." },
  ]);
  const panel = dispatch.runOutput("task-page", { rows: true });
  assert.ok(JSON.stringify(panel.rows).length < 3000, "the SSE does not re-send the transcript every poll");
  assert.deepEqual(panel.rows.map((r) => r.type), ["tool", "message"]);

  const first = dispatch.runEvents("task-page", { limit: 2 });
  assert.deepEqual([first.ok, first.state, first.finished, first.events.map((e) => e.type), first.nextCursor, first.more], [true, "finished", true, ["run.started", "thought"], 2, true]);
  const rest = dispatch.runEvents("task-page", { cursor: first.nextCursor, limit: 50 });
  assert.deepEqual([rest.events.map((e) => e.type), rest.more], [["tool", "tool", "message", "run.ended"], false]);
  assert.equal(rest.events[0].rawInput.command.length, 20_000, "the page has the whole input");
  assert.equal(rest.events[1].content[0].text.length, 20_000);
  assert.deepEqual(dispatch.runEvents("task-nope", {}), { ok: false, code: "not-found", reason: "no assignment recorded for task-nope" });
});
