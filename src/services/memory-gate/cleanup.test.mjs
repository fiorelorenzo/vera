import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bankClient, CLEANUP_LIMITS, cleanBank, normalizeFact, planFacts, planModels, planOperations, readState } from "./cleanup.mjs";
import { cleanupSettings, isDue, lastSlot, nextRun } from "./cleanup-schedule.mjs";
import { createCleanupRunner } from "./cleanup-runner.mjs";
import { startGate } from "./gate.mjs";
import { confirmMemory, createConflictStore, listOpenConflicts } from "./conflicts.mjs";
import { personActor } from "../skills/store.mjs";
import { PERSON, POSTS_MEMORY, withWorld } from "./library-world.fixture.mjs";
import { refusingForcedTools } from "./forced-tool.fixture.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-17T12:00:00Z");
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const KEY = "real-hindsight-key";
const HEAD_KEY = "h".repeat(40);

test("two facts that differ only in case, accents and punctuation are the same fact; a sign or a sharp is not punctuation", () => {
  assert.equal(normalizeFact("Luca prefers   Italian!"), normalizeFact("luca prefers italian"));
  assert.equal(normalizeFact("Perché è così?"), "perche e cosi");
  assert.notEqual(normalizeFact("The temperature is -5"), normalizeFact("The temperature is 5"));
  assert.notEqual(normalizeFact("Luca writes C#"), normalizeFact("Luca writes C"));
});

test("the plan archives the older copies of a repeated fact, the too-short ones and the old experiences, in that order, and never an old world fact", () => {
  const facts = [
    { id: "w-new", fact_type: "world", text: "Seaview uses Jira project SEN.", mentioned_at: ago(1) },
    { id: "w-old", fact_type: "world", text: "seaview uses jira project SEN", mentioned_at: ago(30) },
    { id: "w-other-project", fact_type: "world", text: "Seaview uses Jira project SEN.", tags: ["project:other"], mentioned_at: ago(40) },
    { id: "x-same-text", fact_type: "experience", text: "Seaview uses Jira project SEN.", date: ago(2) },
    { id: "short", fact_type: "world", text: "ok yes", mentioned_at: ago(3) },
    { id: "short-but-whole", fact_type: "world", text: "Luca ha 5 anni", mentioned_at: ago(3) },
    { id: "old-exp", fact_type: "experience", text: "The assistant ran the release checklist for pitchbox.", date: ago(400) },
    { id: "old-event-mentioned-today", fact_type: "experience", text: "The assistant shipped the first release of sazio.", date: ago(400), mentioned_at: ago(1) },
    { id: "old-world", fact_type: "world", text: "Luca studied at the University of Milano-Bicocca.", date: ago(4000) },
    { id: "obs", fact_type: "observation", text: "ok", mentioned_at: ago(1) },
  ];
  const plan = planFacts(facts, { now: NOW, staleExperienceDays: 180 });
  assert.deepEqual(plan.map((p) => [p.id, p.kind]), [["w-old", "duplicates"], ["short", "incomplete"], ["old-exp", "stale"]]);
  assert.match(plan[0].reason, /w-new/, "the reason names the copy that stays");
  assert.deepEqual(planFacts(facts, { now: NOW, staleExperienceDays: 0 }).map((p) => p.id), ["w-old", "short"], "0 keeps every experience");
});

test("a fact listed twice (it straddled two pages) is one fact, never archived as a copy of itself", () => {
  const fact = { id: "only", fact_type: "world", text: "Luca works from Italy.", mentioned_at: ago(1) };
  assert.deepEqual(planFacts([fact, { ...fact }], { now: NOW, staleExperienceDays: 180 }), []);
});

test("operations: nothing is retried, a retain that did not complete keeps its record whatever its age, and other old records are dropped", () => {
  const ops = [
    { id: "batch", task_type: "batch_retain", status: "failed", created_at: ago(40), error_message: "Task exceeded the 3600s wall-clock limit" },
    { id: "child", task_type: "retain", status: "cancelled", created_at: ago(90), error_message: "APIConnectionError: Connection error." },
    { id: "bad-input", task_type: "retain", status: "failed", created_at: ago(90), error_message: "ValueError: the document is empty" },
    { id: "old-refresh", task_type: "refresh_mental_model", status: "failed", created_at: ago(40), error_message: "TimeoutError" },
    { id: "old-done", task_type: "retain", status: "completed", created_at: ago(31) },
    { id: "new-done", task_type: "consolidation", status: "completed", created_at: ago(1) },
    { id: "running", task_type: "consolidation", status: "processing", created_at: ago(60) },
  ];
  assert.deepEqual(planOperations(ops, { now: NOW }), ["old-refresh", "old-done"]);
});

test("a mental model whose content the listing left out is never judged", () => {
  assert.deepEqual(planModels([{ id: "m", tags: ["project:gone"], created_at: ago(90), last_refreshed_at: ago(90) }], new Set(), { now: NOW }), []);
});

test("a mental model stuck at the placeholder is refreshed after a day and removed after a week; one whose tags no memory carries is removed after a month without a refresh", () => {
  const models = [
    { id: "fresh-placeholder", content: "Generating content...", created_at: ago(0.5), last_refreshed_at: ago(0.5) },
    { id: "stuck", content: "Generating content...", created_at: ago(3), last_refreshed_at: ago(2) },
    { id: "dead", content: "", created_at: ago(20), last_refreshed_at: ago(20) },
    { id: "orphan", content: "Conventions of a probe.", tags: ["project:hookprobe"], created_at: ago(40), last_refreshed_at: ago(31) },
    { id: "starting-project", content: "Conventions.", tags: ["project:new"], created_at: ago(40), last_refreshed_at: ago(10) },
    { id: "alive", content: "Conventions of sazio.", tags: ["project:sazio"], created_at: ago(90), last_refreshed_at: ago(60) },
    { id: "pinned", content: "Luca's preferences.", tags: [], created_at: ago(70) },
  ];
  const plan = planModels(models, new Set(["project:sazio"]), { now: NOW });
  assert.deepEqual(plan.map((p) => [p.id, p.action]), [["stuck", "refresh"], ["dead", "remove"], ["orphan", "remove"]]);
});

/** A fake Hindsight bank: the rows below, every request recorded, `fail` naming paths that answer 500, and `flaky` paths that answer 500 that many times first. */
function fakeHindsight({ facts = [], models = [], operations = [], tags = [], failedConsolidation = 0, fail = [], flaky = {} } = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://h");
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
      const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const rest = url.pathname.replace(/^\/v1\/default\/banks\/sam/, "");
      if (fail.some((p) => rest.startsWith(p))) return json(500, { detail: "boom" });
      if (flaky[rest] > 0) {
        flaky[rest] -= 1;
        return json(500, { detail: "deadlock detected" });
      }
      const page = (rows) => rows.slice(Number(url.searchParams.get("offset") ?? 0), Number(url.searchParams.get("offset") ?? 0) + Number(url.searchParams.get("limit") ?? 100));
      if (url.pathname === "/v1/default/banks") return json(200, { banks: [{ bank_id: "sam" }, { bank_id: "team" }] });
      if (url.pathname.startsWith("/v1/default/banks/ghost/")) return json(404, { detail: "bank not found" });
      if (rest === "/stats") return json(200, { failed_consolidation: failedConsolidation });
      if (rest === "/memories/list") return json(200, { items: page(facts.filter((f) => f.fact_type === url.searchParams.get("type"))) });
      if (rest === "/operations" && req.method === "GET") return json(200, { operations: page(operations.filter((o) => o.status === url.searchParams.get("status"))) });
      if (rest === "/mental-models") return json(200, { items: models });
      if (rest === "/tags") return json(200, { items: page(tags.map((tag) => ({ tag, count: 1 }))) });
      return json(200, {});
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

test("a pass invalidates up to the cap with a reason, never retries a retain, drops old records, recovers consolidation and reports it", async () => {
  const facts = Array.from({ length: 5 }, (_, i) => ({ id: `dup-${i}`, fact_type: "world", text: "The same fact again.", mentioned_at: ago(i) }));
  const operations = [
    // A retain re-sends a whole document, so retrying this old one would put back an older copy of a session sent again since.
    { id: "op-transient", task_type: "retain", status: "failed", created_at: ago(2), error_message: "Fact extraction failed: APIConnectionError: Connection error." },
    { id: "op-old-failed", task_type: "batch_retain", status: "failed", created_at: ago(40), error_message: "Connection error." },
    { id: "op-old-done", task_type: "consolidation", status: "completed", created_at: ago(31) },
    { id: "op-recent-done", task_type: "consolidation", status: "completed", created_at: ago(1) },
  ];
  const fake = await fakeHindsight({ facts, operations, failedConsolidation: 3 });
  try {
    const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, now: () => NOW, limits: { ...CLEANUP_LIMITS, invalidationsPerRun: 3 } });
    assert.equal(report.outcome, "done");
    const { duplicates, merged, themes, conflictsFound, libraryProposals, operationsRemoved, consolidationRecovered } = report.counts;
    assert.deepEqual({ duplicates, merged, themes, conflictsFound, libraryProposals, operationsRemoved, consolidationRecovered }, { duplicates: 3, merged: 0, themes: 0, conflictsFound: 0, libraryProposals: 0, operationsRemoved: 1, consolidationRecovered: 3 });
    assert.equal(report.remaining, 1, "four copies to archive, three done, one left for the next run");
    const patches = fake.calls.filter((c) => c.method === "PATCH");
    assert.deepEqual(patches.map((c) => c.path), ["/v1/default/banks/sam/memories/dup-1", "/v1/default/banks/sam/memories/dup-2", "/v1/default/banks/sam/memories/dup-3"], "the newest copy stays");
    assert.ok(patches.every((c) => c.body.state === "invalidated" && /dup-0/.test(c.body.reason)), "invalidated, never deleted, with the reason");
    assert.ok(!fake.calls.some((c) => c.method === "DELETE" && c.path.includes("/memories")), "no fact is deleted");
    assert.ok(!fake.calls.some((c) => c.path.endsWith("/retry")), "no operation is retried");
    assert.ok(!fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/memories")), "nothing is retained again");
    assert.deepEqual(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path), ["/v1/default/banks/sam/operations/op-old-done/delete"], "a failed retain's record is kept");
    assert.ok(fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/consolidation/recover")));
    assert.ok(fake.calls.every((c) => c.auth === `Bearer ${KEY}`));
  } finally {
    await close(fake.server);
  }
});

test("an archive Hindsight does not have (a person who never retained anything) is a pass with nothing to do, not a failure", async () => {
  const fake = await fakeHindsight();
  try {
    const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "ghost", trigger: "manual", staleExperienceDays: 180, now: () => NOW });
    assert.equal(report.outcome, "done");
    assert.deepEqual(report.errors, []);
    assert.equal(fake.calls.length, 1, "one look, nothing written");
  } finally {
    await close(fake.server);
  }
});

test("a step that fails is named in the report and the others still run", async () => {
  const fake = await fakeHindsight({ models: [{ id: "dead", content: "", created_at: ago(20) }], fail: ["/operations"] });
  try {
    const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, now: () => NOW });
    assert.equal(report.outcome, "partial");
    assert.equal(report.errors.length, 1);
    assert.match(report.errors[0], /^operations: GET \/operations answered 500/);
    assert.equal(report.counts.modelsRemoved, 1);
  } finally {
    await close(fake.server);
  }
});

test("the schedule: defaults when the tenant names nothing, the first slot after the start, daily and weekly spacing, off", () => {
  assert.deepEqual(cleanupSettings({}), { schedule: "weekly", at: "04:30", staleExperienceDays: 180, timezone: "UTC" });
  const rome = { schedule: "daily", at: "04:30", staleExperienceDays: 180, timezone: "Europe/Rome" };
  const at = Date.parse("2026-11-17T10:00:00Z");
  assert.equal(new Date(lastSlot(at, "04:30", "Europe/Rome")).toISOString(), "2026-11-17T03:30:00.000Z", "04:30 in Rome is 03:30 UTC in November");
  assert.equal(isDue({ settings: rome, now: at, since: at - 3_600_000 }).due, false, "a fresh start waits for its first slot");
  assert.equal(isDue({ settings: rome, now: at, since: at - DAY }).due, true);
  const slot = lastSlot(at, "04:30", "Europe/Rome");
  assert.equal(isDue({ settings: rome, now: at, lastScheduled: slot }).due, false, "a slot runs once");
  assert.equal(isDue({ settings: rome, now: at + DAY, lastScheduled: slot }).due, true, "daily: the next day's slot");
  const weekly = { ...rome, schedule: "weekly" };
  assert.equal(isDue({ settings: weekly, now: at + DAY, lastScheduled: slot }).due, false, "weekly: not the next day");
  assert.equal(isDue({ settings: weekly, now: at + 7 * DAY, lastScheduled: slot }).due, true, "weekly: a week later");
  assert.equal(new Date(nextRun({ settings: weekly, now: at, lastScheduled: slot })).toISOString(), "2026-11-24T03:30:00.000Z");
  assert.equal(new Date(nextRun({ settings: rome, now: at, lastScheduled: slot })).toISOString(), "2026-11-18T03:30:00.000Z");
  assert.equal(isDue({ settings: { ...rome, schedule: "off" }, now: at + 30 * DAY, lastScheduled: slot }).due, false);
  assert.equal(nextRun({ settings: { ...rome, schedule: "off" }, now: at }), null);
});

function call(port, path, { method = "GET", token = HEAD_KEY } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the gate's /cleanup/<bank>: the head reads the status and starts one run at a time; a missing key is refused", async () => {
  const fake = await fakeHindsight({ facts: [{ id: "a", fact_type: "world", text: "tiny", mentioned_at: ago(1) }] });
  const dir = mkdtempSync(join(tmpdir(), "memory-cleanup-"));
  let clock = NOW;
  const runner = createCleanupRunner({ hindsightUrl: fake.url, hindsightKey: KEY, dir, loadTenant: () => ({ memory: { cleanup: { schedule: "daily" } }, locale: { timezone: "Europe/Rome" } }), now: () => clock });
  const gate = await startGate({ port: 0, hindsightUrl: fake.url, hindsightKey: KEY, headKey: HEAD_KEY, now: () => clock, cleanup: runner });
  try {
    const before = await call(gate.port, "/cleanup/sam");
    assert.equal(before.status, 200);
    assert.deepEqual(before.json, { bank: "sam", running: false, schedule: { every: "daily", at: "04:30", timezone: "Europe/Rome", next: "2026-11-18T03:30:00.000Z" }, last: null });

    const started = await call(gate.port, "/cleanup/sam", { method: "POST" });
    assert.equal(started.status, 202);
    assert.equal(started.json.running, true);
    const again = await call(gate.port, "/cleanup/sam", { method: "POST" });
    assert.equal(again.status, 409, "a second start while one runs is refused, never queued");
    await runner.close();

    const after = await call(gate.port, "/cleanup/sam");
    assert.equal(after.json.running, false);
    assert.equal(after.json.last.trigger, "manual");
    assert.equal(after.json.last.counts.incomplete, 1);
    assert.equal(readState(dir).banks.sam.last.outcome, "done", "the report is kept across restarts");
    const soon = await call(gate.port, "/cleanup/sam", { method: "POST" });
    assert.equal(soon.status, 409, "a run by hand right after the last one is refused: every run lists the whole archive");
    assert.match(soon.json.error, /a few minutes ago/);
    clock += 11 * 60_000;
    assert.equal((await call(gate.port, "/cleanup/sam", { method: "POST" })).status, 202, "ten minutes later it starts");
    await runner.close();

    assert.equal((await call(gate.port, "/cleanup/sam", { token: null })).status, 401);
  } finally {
    await gate.close();
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a due schedule cleans every bank Hindsight lists, once per slot", async () => {
  const fake = await fakeHindsight();
  const dir = mkdtempSync(join(tmpdir(), "memory-cleanup-"));
  let clock = Date.parse("2026-11-17T03:00:00Z");
  const runner = createCleanupRunner({ hindsightUrl: fake.url, hindsightKey: KEY, dir, loadTenant: () => ({ memory: { cleanup: { schedule: "daily", at: "04:30" } } }), now: () => clock });
  try {
    await runner.tick();
    assert.equal(fake.calls.length, 0, "before the slot nothing runs");
    clock = Date.parse("2026-11-17T04:31:00Z");
    await runner.tick();
    assert.deepEqual(Object.keys(readState(dir).banks).sort(), ["sam", "team"]);
    assert.equal(readState(dir).banks.team.last.trigger, "schedule");
    const calls = fake.calls.length;
    await runner.tick();
    assert.equal(fake.calls.length, calls, "the same slot does not run twice");
  } finally {
    await runner.close();
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a memory's state change that Hindsight answers with a 5xx (a database deadlock) is sent again, and the run finishes clean", async () => {
  const facts = [
    { id: "dup-0", fact_type: "world", text: "The same fact again.", mentioned_at: ago(0) },
    { id: "dup-1", fact_type: "world", text: "The same fact again.", mentioned_at: ago(1) },
  ];
  const fake = await fakeHindsight({ facts, flaky: { "/memories/dup-1": 1 } });
  try {
    const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, now: () => NOW });
    assert.equal(report.outcome, "done");
    assert.deepEqual(report.errors, []);
    assert.equal(report.counts.duplicates, 1);
    assert.equal(fake.calls.filter((c) => c.method === "PATCH" && c.path.endsWith("/memories/dup-1")).length, 2, "sent once more after the 500");
  } finally {
    await close(fake.server);
  }
});

test("a run over an archive with a confirmed memory leaves it valid (also as the older copy of a duplicate) and opens a conflict with the newer memory that contradicts it", async () => {
  const facts = [
    { id: "dup-new", fact_type: "world", text: "Quarterly planning notes are kept in the wiki.", mentioned_at: ago(1), entities: "planning notes" },
    { id: "dup-old", fact_type: "world", text: "Quarterly planning notes are kept in the wiki.", mentioned_at: ago(9), entities: "planning notes" },
    { id: "c-old", fact_type: "world", text: "The invoice reminder channel posts every week on Monday", mentioned_at: ago(8), tags: ["project:alpha"], entities: "invoice reminder" },
    { id: "c-new", fact_type: "world", text: "The invoice reminder channel posts every week on Friday now", mentioned_at: ago(2), tags: ["project:beta"], entities: "invoice reminder" },
  ];
  const fake = await fakeHindsight({ facts });
  const dir = mkdtempSync(join(tmpdir(), "memory-conflicts-"));
  const store = createConflictStore(dir);
  confirmMemory(store, "sam", "c-old", { now: () => NOW });
  confirmMemory(store, "sam", "dup-old", { now: () => NOW });
  const callModel = refusingForcedTools(async (request) => ({
    stopReason: "tool_use",
    content: [{ type: "tool_use", name: request.toolChoice, input: request.toolChoice === "record_conflict_verdicts" ? { verdicts: [{ pair: "P1", olderId: "c-old", newerId: "c-new", class: "superseded", sameSubject: true, bothCanHold: false, newerReplaces: true, clearFromText: true, reason: "a newer day" }] } : request.toolChoice === "confirm_contradiction" ? { attribute: "posting day", valueA: "Monday", valueB: "Friday", quoteA: "channel posts every week on Monday", quoteB: "channel posts every week on Friday now" } : request.toolChoice === "record_merges" ? { merges: [] } : { verdicts: [] } }],
  }));
  try {
    const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, callModel, conflicts: store, now: () => NOW });
    assert.equal(report.outcome, "done", report.errors.join("; "));
    assert.deepEqual(fake.calls.filter((c) => c.method === "PATCH" && /\/memories\//.test(c.path)), [], "no memory the person confirmed is invalidated, and the contradiction is not settled by recency");
    assert.equal(report.counts.conflictsFound, 1);
    assert.deepEqual(listOpenConflicts(store, "sam").map((r) => [r.a.id, r.b.id]), [["c-old", "c-new"]]);
  } finally {
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run with the skills service compares the memories with the person's rules and opens one proposal, and a second run opens no other", async () => {
  const facts = [{ ...POSTS_MEMORY }];
  const fake = await fakeHindsight({ facts });
  const asked = [];
  const callModel = refusingForcedTools(async (request) => {
    asked.push(request.toolChoice);
    const text = request.messages[0].content;
    const input = request.toolChoice === "record_library_verdicts"
      ? { verdicts: [{ candidate: "C1", contradicts: true, sameSubject: true, bothCanHold: false, reason: "Monday against Tuesday.", replacement: "- Publish the social posts of the harbour client on Tuesday and Thursday at 18:30." }] }
      : request.toolChoice === "confirm_contradiction" ? { attribute: "posting days", valueA: "Tuesday and Thursday", valueB: "Monday and Friday", quoteA: "to Tuesday and Thursday at 18:30", quoteB: "on Monday and Friday at 18:30" }
      : request.toolChoice === "record_merges" ? { merges: [] } : { verdicts: [] };
    return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }], text };
  });
  try {
    await withWorld({ bank: "sam", skill: null, team: null }, async (env) => {
      const run = () => cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, callModel, conflicts: env.conflicts, library: env.library, now: () => NOW });
      const report = await run();
      assert.equal(report.outcome, "done", report.errors.join("; "));
      assert.equal(report.counts.libraryProposals, 1);
      assert.equal(report.counts.libraryModelCalls, 1);
      assert.equal((await env.lib.proposals.list({ state: "open" })).length, 1);
      assert.deepEqual(fake.calls.filter((c) => c.method === "PATCH" && /\/memories\//.test(c.path)), [], "nothing is invalidated without an answer");
      const again = await run();
      assert.equal(again.counts.libraryModelCalls, 0);
      assert.equal((await env.lib.proposals.list()).length, 1);
      // The person refuses the proposal on the rules page: the next run invalidates the memory with its reason.
      const [proposal] = await env.lib.proposals.list({ state: "open" });
      await env.lib.proposals.decide(proposal.id, "refuse", personActor(PERSON));
      const last = await run();
      assert.equal(last.outcome, "done", last.errors.join("; "));
      const [patch] = fake.calls.filter((c) => c.method === "PATCH" && /\/memories\//.test(c.path));
      assert.match(patch.path, /\/memories\/m-posts$/);
      assert.equal(patch.body.state, "invalidated");
    });
  } finally {
    await close(fake.server);
  }
});

test("a run whose person's plan is above its window runs again after the reset, whatever the schedule, and once", async () => {
  const fake = await fakeHindsight();
  const dir = mkdtempSync(join(tmpdir(), "cleanup-owed-"));
  let clock = Date.parse("2026-12-01T10:00:00Z");
  let held = true;
  const asked = [];
  const runner = createCleanupRunner({
    hindsightUrl: fake.url,
    hindsightKey: KEY,
    dir,
    loadTenant: () => ({ memory: { cleanup: { schedule: "off" } } }),
    modelFor: async (tenant, bank) => {
      asked.push(bank);
      return held ? { reason: "the plan that would pay is above 80% of its window", resetsAt: "2026-12-01T12:00:00.000Z" } : { call: async () => ({ content: [] }) };
    },
    now: () => clock,
  });
  try {
    runner.start("vera", "manual");
    await runner.close();
    await runner.tick();
    assert.deepEqual(asked, ["vera"], "not before the reset");
    held = false;
    clock = Date.parse("2026-12-01T12:01:00Z");
    await runner.tick();
    assert.deepEqual(asked, ["vera", "vera"]);
    await runner.tick();
    assert.deepEqual(asked, ["vera", "vera"], "once: nothing is owed after it ran");
  } finally {
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write Hindsight refuses because the archive's work waits says why, for the voice's correction or answer to repeat", async () => {
  const server = createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: "ProviderRateLimitResetError: vera-memory-waits{no account or key is given to the person it is for}" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const call = bankClient({ hindsightUrl: `http://127.0.0.1:${server.address().port}`, hindsightKey: KEY, bank: "vera" });
    await assert.rejects(call("POST", "/memories", { body: { async: false, items: [] } }), { message: "Nothing was done, because no account or key is given to the person it is for. Ask again once that changes.", waiting: true });
  } finally {
    await close(server);
  }
});

test("what an app saved is compared with no rule and no skill, so it proposes no change to one", async () => {
  const fake = await fakeHindsight({ facts: [{ ...POSTS_MEMORY, tags: ["app:claude-code"] }] });
  const callModel = refusingForcedTools(async (request) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: request.toolChoice === "record_merges" ? { merges: [] } : { verdicts: [] } }] }));
  try {
    await withWorld({ bank: "sam", skill: null, team: null }, async (env) => {
      const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, callModel, conflicts: env.conflicts, library: env.library, now: () => NOW });
      assert.equal(report.outcome, "done", report.errors.join("; "));
      assert.deepEqual([report.counts.libraryModelCalls, report.counts.libraryProposals], [0, 0]);
    });
  } finally {
    await close(fake.server);
  }
});
