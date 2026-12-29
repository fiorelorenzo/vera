import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_WAIT_MS, deliver, emptyState, planNotifications, SEEN_LIMIT } from "./notify.mjs";
import { tick } from "./tick.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";

const T = (min) => new Date(Date.UTC(2026, 9, 5, 9, min));
const run = (id, scheduleId, status, min, extra = {}) => ({ _id: id, scheduleId, status, updatedAt: T(min), conversationId: `c-${id}`, ...extra });
const names = { s1: "Morning brief", s2: "Inbox sweep" };

async function runPlan(args) {
  const plan = planNotifications({ names, disabled: [], runs: [], state: emptyState(), resultLines: null, ...args });
  const sent = [];
  const result = await deliver({ plan, state: args.state ?? emptyState(), send: async (m) => { sent.push(m); } });
  return { ...result, sent };
}

test("a success with an answer in its chat is pushed to that chat and writes nothing there", async () => {
  const { sent } = await runPlan({ runs: [run("r1", "s1", "success", 1)], resultLines: { "c-r1": "Three stories" } });
  assert.deepEqual(sent, [{ text: null, conversationId: "c-r1", notification: { from: "Morning brief", text: "Three stories" } }]);
});

test("a success says the first line of what came out when its chat has one, and only that run's", async () => {
  const { sent } = await runPlan({
    runs: [run("r1", "s1", "success", 1), run("r2", "s2", "success", 2)],
    resultLines: { "c-r1": "Three relevant stories on digital health", "c-r2": "" },
  });
  assert.deepEqual(sent.map((m) => [m.text, m.conversationId]), [[null, "c-r1"], [null, "c-r2"]]);
  assert.deepEqual(sent.map((m) => m.notification), [
    { from: "Morning brief", text: "Three relevant stories on digital health" },
    { from: "Inbox sweep", text: "The result is a card." },
  ]);
});

test("a success whose answer is not saved yet is read again on the next poll, and holds the cursor and its schedule's later runs", async () => {
  const runs = [run("r1", "s1", "success", 1), run("r2", "s2", "success", 2, { conversationId: "c-r2" }), run("r3", "s1", "error", 3, { error: "boom" })];
  const early = await runPlan({ runs, resultLines: { "c-r2": "Two replies waiting" }, now: T(4) });
  assert.deepEqual([early.sent.map((m) => m.conversationId), early.state.seen, early.state.cursor], [["c-r2"], ["r2:success"], null]);
  const later = await runPlan({ runs, state: early.state, resultLines: { "c-r1": "Three stories" }, now: T(5) });
  assert.deepEqual(later.sent.map((m) => m.conversationId), ["c-r1", "c-r3"]);
  assert.equal(later.state.cursor, T(3).toISOString());
  const gaveUp = await runPlan({ runs: [run("r4", "s1", "success", 6)], resultLines: {}, now: new Date(T(6).getTime() + ANSWER_WAIT_MS) });
  assert.deepEqual([gaveUp.sent, gaveUp.state.seen], [[], ["r4:success"]]);
});

test("a success with nothing to read and no card sends nothing and is not replayed", async () => {
  const { sent, state } = await runPlan({ runs: [run("r1", "s1", "success", 1)], resultLines: { "c-r1": null } });
  assert.deepEqual(sent, []);
  assert.deepEqual(state.seen, ["r1:success"]);
});

test("only the first failure after a success is announced", async () => {
  const state = emptyState();
  state.lastOutcome.s1 = "success";
  const { sent, state: after } = await runPlan({
    state,
    runs: [run("r1", "s1", "error", 1, { error: "boom" }), run("r2", "s1", "error", 2), run("r3", "s1", "error", 3)],
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /failed: boom/);
  assert.equal(after.lastOutcome.s1, "error");
  assert.equal(after.cursor, T(3).toISOString(), "silent failures still advance the cursor");
});

test("a failure on a later tick stays silent while the schedule keeps failing", async () => {
  const state = emptyState();
  state.lastOutcome.s1 = "error";
  const { sent } = await runPlan({ state, runs: [run("r9", "s1", "error", 9)] });
  assert.deepEqual(sent, []);
});

test("success between two failures re-arms the failure message", async () => {
  const state = emptyState();
  state.lastOutcome.s1 = "error";
  const { sent } = await runPlan({
    state,
    runs: [run("r1", "s1", "success", 1), run("r2", "s1", "error", 2)],
  });
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /failed/);
});

test("failures of different schedules do not silence each other", async () => {
  const { sent } = await runPlan({ runs: [run("r1", "s1", "error", 1), run("r2", "s2", "error", 1)] });
  assert.equal(sent.length, 2);
});

test("a run parked on an approval and an interrupted run are both announced", async () => {
  const { sent } = await runPlan({ runs: [run("r1", "s1", "requires_action", 1), run("r2", "s2", "interrupted", 2, { error: "Approval expired before a decision was made" })] });
  assert.match(sent[0].text, /waiting for your approval/);
  assert.match(sent[1].text, /Approval expired/);
});

test("a long error is clipped and flattened before it becomes a notification", async () => {
  const { sent } = await runPlan({ runs: [run("r1", "s1", "error", 1, { error: `line one\n${"x".repeat(2000)}` })] });
  assert.ok(sent[0].text.length < 400);
  assert.ok(!sent[0].text.includes("\n"));
});

test("a run already handled at the inclusive cursor is not announced twice", async () => {
  const state = emptyState();
  state.seen = ["r1:success"];
  const { sent } = await runPlan({ state, runs: [run("r1", "s1", "success", 1)] });
  assert.deepEqual(sent, []);
});

test("the same run reaching a new status is announced again", async () => {
  const state = emptyState();
  state.seen = ["r1:requires_action"];
  const { sent } = await runPlan({ state, runs: [run("r1", "s1", "success", 5)] });
  assert.equal(sent.length, 1);
});

test("started and skipped rows say nothing", async () => {
  const { sent, state } = await runPlan({ runs: [run("r1", "s1", "started", 1), run("r2", "s1", "skipped_overlap", 2), run("r3", "s1", "skipped_balance", 3)] });
  assert.deepEqual(sent, []);
  assert.equal(state.cursor, null);
});

test("a switch-off is said once, and said again after the schedule is back on and off again", async () => {
  const off = [{ id: "s1", name: "Morning brief", disabledReason: "too_many_failures" }];
  const first = await runPlan({ disabled: off });
  assert.equal(first.sent.length, 1);
  assert.match(first.sent[0].text, /switched off because it failed too many times/);
  assert.deepEqual(first.state.disabled, ["s1"]);

  const again = await runPlan({ disabled: off, state: first.state });
  assert.deepEqual(again.sent, [], "still off: nothing new to say");

  const on = await runPlan({ disabled: [], state: first.state });
  assert.deepEqual(on.state.disabled, []);

  const off2 = await runPlan({ disabled: off, state: on.state });
  assert.equal(off2.sent.length, 1);
});

test("switching a schedule back on forgets its failure streak, as OpenBot's rule does", async () => {
  const state = emptyState();
  state.lastOutcome.s1 = "error";
  state.disabled = ["s1"];
  const { sent } = await runPlan({ state, disabled: [], runs: [run("r1", "s1", "error", 1)] });
  assert.equal(sent.length, 1, "first failure after a re-enable is announced");
});

test("an unknown disabled reason still produces a usable message", async () => {
  const { sent } = await runPlan({ disabled: [{ id: "s9", name: "X", disabledReason: "something_new" }] });
  assert.match(sent[0].text, /"X" is switched off\./);
});

test("a failed send stops the pass; nothing after it is recorded and it is retried", async () => {
  const runs = [run("r1", "s1", "success", 1), run("r2", "s2", "success", 2), run("r3", "s1", "success", 3)];
  const plan = planNotifications({ names, disabled: [], runs, state: emptyState(), resultLines: null });
  let calls = 0;
  const result = await deliver({
    plan,
    state: emptyState(),
    send: async () => { if (++calls === 2) throw new Error("inbox refused (503)"); },
  });
  assert.equal(result.sent, 1);
  assert.match(result.failed, /503/);
  assert.equal(result.state.cursor, T(1).toISOString());
  assert.deepEqual(result.state.seen, ["r1:success"]);

  const retry = planNotifications({ names, disabled: [], runs, state: result.state, resultLines: null });
  assert.deepEqual(retry.messages.map((m) => m.key), ["r2:success", "r3:success"]);
});

test("the seen list is bounded", async () => {
  const runs = Array.from({ length: SEEN_LIMIT + 50 }, (_, i) => run(`r${i}`, "s1", "success", 1));
  const { state } = await runPlan({ runs });
  assert.equal(state.seen.length, SEEN_LIMIT);
});

function fakeStore({ runs = [], disabled = [] } = {}) {
  const calls = { since: [] };
  return {
    calls,
    async runsSince(cursor) { calls.since.push(cursor); return runs.filter((r) => r.updatedAt >= cursor); },
    async disabledSchedules() { return disabled; },
    async scheduleNames() { return names; },
  };
}

test("tick: first start replays nothing, then picks up what happens afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const sent = [];
  const send = async (m) => { sent.push(m); };
  const old = run("r0", "s1", "error", 0);
  const store = fakeStore({ runs: [old], disabled: [{ id: "s2", name: "Inbox sweep", disabledReason: "too_many_failures" }] });

  const first = await tick({ store, send, statePath, now: () => T(10) });
  assert.deepEqual(first, { sent: 0, failed: null });
  assert.equal(sent.length, 0, "old failure and already-off schedule are not news");
  assert.ok(existsSync(statePath));

  const later = run("r1", "s1", "success", 20);
  const second = await tick({ store: fakeStore({ runs: [old, later], disabled: [{ id: "s2", name: "Inbox sweep", disabledReason: "too_many_failures" }] }), send, statePath, now: () => T(30) });
  assert.equal(second.sent, 1);
  assert.equal(sent[0].conversationId, "c-r1");
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).cursor, T(20).toISOString());
});

test("tick: a refused send is retried on the next tick and then goes through", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const r = run("r1", "s1", "success", 20);
  const store = fakeStore({ runs: [r] });
  await tick({ store, send: async () => {}, statePath, now: () => T(10) });

  const down = await tick({ store, send: async () => { throw new Error("connect ECONNREFUSED"); }, statePath, now: () => T(30) });
  assert.match(down.failed, /ECONNREFUSED/);

  const sent = [];
  const up = await tick({ store, send: async (m) => { sent.push(m); }, statePath, now: () => T(31) });
  assert.equal(up.sent, 1);
  assert.equal(sent.length, 1);
});

import { mkdirSync, writeFileSync } from "node:fs";

test("tick: state is saved after each delivered message, so a failing save stops the batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  await tick({ store: fakeStore(), send: async () => {}, statePath, now: () => T(0) });
  const runs = [run("r1", "s1", "success", 1), run("r2", "s2", "success", 2), run("r3", "s1", "success", 3)];
  const sent = [];
  const plan = planNotifications({ names, disabled: [], runs, state: emptyState(), resultLines: null });
  let saves = 0;
  await assert.rejects(
    deliver({ plan, state: emptyState(), send: async (m) => { sent.push(m); }, persist: async () => { if (++saves === 2) throw new Error("ENOSPC"); } }),
    /ENOSPC/,
  );
  assert.equal(sent.length, 2, "nothing is sent after the save that failed");
});

test("tick: a corrupt state file fails loudly instead of resetting to a first start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(statePath, "{ not json");
  const sent = [];
  await assert.rejects(tick({ store: fakeStore({ runs: [run("r1", "s1", "error", 1)] }), send: async (m) => { sent.push(m); }, statePath, now: () => T(30) }), /not valid JSON/);
  assert.equal(readFileSync(statePath, "utf8"), "{ not json", "the file is left for a person to look at");
});

test("tick: a save that keeps failing does not re-send the delivered message every poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const r = run("r1", "s1", "success", 20);
  const store = fakeStore({ runs: [r] });
  const memory = {};
  await tick({ store, send: async () => {}, statePath, now: () => T(10), memory });
  // Writes start failing while reads still work: a directory sits where the temp file goes.
  const { mkdirSync: mk, rmSync } = await import("node:fs");
  const blocker = `${statePath}.${process.pid}.tmp`;
  mk(blocker);
  const sent = [];
  const send = async (m) => { sent.push(m); };
  await assert.rejects(tick({ store, send, statePath, now: () => T(30), memory }));
  assert.equal(sent.length, 1);
  assert.ok(memory.unsaved, "the delivered state is held in memory");
  await assert.rejects(tick({ store, send, statePath, now: () => T(31), memory }));
  await assert.rejects(tick({ store, send, statePath, now: () => T(32), memory }));
  assert.equal(sent.length, 1, "nothing is re-sent while the save is failing");
  rmSync(blocker, { recursive: true });
  const after = await tick({ store, send, statePath, now: () => T(33), memory });
  assert.equal(sent.length, 1, "once the disk works the held state is saved first, so the run is not announced again");
  assert.equal(after.sent, 0);
  assert.equal(memory.unsaved, null);
});

test("the tenant's phrasebook decides the language of every message, switch-off included", async () => {
  const args = {
    runs: [run("r1", "s1", "success", 1), run("r2", "s2", "requires_action", 2)],
    disabled: [{ id: "s2", name: "Inbox sweep", disabledReason: "mcp_reauth_required" }],
  };
  const written = async (strings) => (await runPlan({ ...args, strings })).sent.map((m) => m.text).filter(Boolean);
  const en = await written(chatStrings("en-US").routine);
  const it = await written(chatStrings("it-IT").routine);
  assert.deepEqual(en, [
    'Scheduled run "Inbox sweep" is waiting for your approval. It expires after 24 hours.',
    'Schedule "Inbox sweep" is switched off because a tool it uses needs you to sign in again. Switch it back on from the schedules page when it is fixed.',
  ]);
  assert.deepEqual(it, [
    'L\'esecuzione pianificata "Inbox sweep" aspetta la tua approvazione. Scade dopo 24 ore.',
    'La pianificazione "Inbox sweep" è disattivata perché uno strumento che usa richiede un nuovo accesso. Riattivala dalla pagina delle pianificazioni quando è risolto.',
  ]);
  const unnamed = await runPlan({ names: {}, runs: [run("r3", "zz", "requires_action", 3)], strings: chatStrings("it").routine });
  assert.match(unnamed.sent[0].text, /pianificazione senza nome/);
});

test("the head's own failure texts are worded by the phrasebook, a provider's error is shown as it came", async () => {
  const { chatStrings } = await import("../../render/chat-strings.mjs");
  const runs = [
    { ...run("r1", "s1", "error", 1), error: "MCP preflight unavailable" },
    { ...run("r2", "s2", "error", 2), error: "Overloaded, try later" },
  ];
  const it = (await runPlan({ runs, names: { s1: "A", s2: "B" }, strings: chatStrings("it").routine })).sent.map((m) => m.text);
  assert.match(it[0], /è fallita: uno strumento che usa non era raggiungibile\./);
  assert.doesNotMatch(it[0], /MCP preflight/);
  assert.match(it[1], /è fallita: Overloaded, try later\./);
});

test("tick passes the phrasebook it is given down to the plan", async () => {
  const { chatStrings } = await import("../../render/chat-strings.mjs");
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const sent = [];
  const send = async (m) => { sent.push(m); };
  await tick({ store: fakeStore(), send, statePath, now: () => T(10) });
  await tick({ store: fakeStore({ runs: [run("r1", "s1", "interrupted", 20)] }), send, statePath, now: () => T(30), strings: chatStrings("it").routine });
  assert.match(sent[0].text, /senza risultato/);
});

test("one finished run and one failed run each produce exactly one push that opens their own conversation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const posted = [];
  const send = async (m) => { posted.push(m); };
  // Rows as the head leaves them: `recordRunOutcome` flips the reserved `started` row, keeping the conversation id.
  const rows = [
    run("ok", "s1", "success", 20, { conversationId: "conv-ok" }),
    run("bad", "s2", "error", 21, { conversationId: "conv-bad", error: "Scheduled agent runs that can pause need a generation store every instance can see." }),
  ];
  const store = fakeStore({ runs: rows });
  await tick({ store, send, statePath, now: () => T(10) });
  assert.deepEqual(posted, [], "first start replays nothing");

  await tick({ store, send, statePath, now: () => T(30) });
  assert.deepEqual(posted.map((p) => p.conversationId), ["conv-ok", "conv-bad"]);
  assert.equal(posted[0].text, null);
  assert.match(posted[1].text, /Inbox sweep" failed: Scheduled agent runs/);

  // The cursor is inclusive and the head touches `updatedAt` again when the schedule-side bookkeeping lands:
  // the next polls read the same rows and must stay silent.
  for (const minute of [31, 32]) await tick({ store, send, statePath, now: () => T(minute) });
  assert.equal(posted.length, 2, "exactly one push per run");
});

test("a schedule that failed once and then ran fine says so again the next time it fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const posted = [];
  const send = async (m) => { posted.push(m); };
  await tick({ store: fakeStore(), send, statePath, now: () => T(0) });
  const rows = [run("r1", "s1", "error", 1, { error: "boom" })];
  await tick({ store: fakeStore({ runs: rows }), send, statePath, now: () => T(5) });
  rows.push(run("r2", "s1", "success", 6), run("r3", "s1", "error", 7, { error: "boom again" }));
  await tick({ store: fakeStore({ runs: rows }), send, statePath, now: () => T(10) });
  assert.deepEqual(posted.map((p) => p.conversationId), ["c-r1", "c-r2", "c-r3"]);
});

test("tick: the first line of each success to announce is read once, and a read that fails costs the line, not the notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "routine-notify-"));
  const statePath = join(dir, "state.json");
  const asked = [];
  const base = fakeStore();
  await tick({ store: base, send: async () => {}, statePath, now: () => T(10) });
  const runs = [run("r1", "s1", "success", 20), run("r2", "s1", "error", 21)];
  const sent = [];
  await tick({
    store: { ...fakeStore({ runs }), resultLines: async (ids) => { asked.push(ids); return { "c-r1": "Done: three items" }; } },
    send: async (m) => { sent.push(m); },
    statePath,
    now: () => T(30),
  });
  assert.deepEqual(asked, [["c-r1"]], "only a success is asked about");
  assert.deepEqual(sent[0].notification, { from: "Morning brief", text: "Done: three items" });

  const statePath2 = join(dir, "state2.json");
  await tick({ store: base, send: async () => {}, statePath: statePath2, now: () => T(10) });
  const warned = [];
  const sent2 = [];
  await tick({
    store: { ...fakeStore({ runs: [run("r3", "s1", "success", 20)] }), resultLines: async () => { throw new Error("mongo down"); } },
    send: async (m) => { sent2.push(m); },
    statePath: statePath2,
    now: () => T(30),
    log: (e) => warned.push(e),
  });
  assert.equal(sent2.length, 1);
  assert.deepEqual([sent2[0].text, sent2[0].conversationId], [null, "c-r3"]);
  assert.ok(warned.some((e) => e.level === "warn" && /first line/.test(e.msg)));
});

test("a success whose first line is the quiet marker sends nothing and is not replayed", async () => {
  for (const [locale, line] of [["en", "NOTHING to report."], ["it", " niente da segnalare. "], ["en", "Nothing to report"]]) {
    const strings = chatStrings(locale).routine;
    const first = await runPlan({ strings, runs: [run("r1", "s1", "success", 1)], resultLines: { "c-r1": line } });
    assert.deepEqual(first.sent, [], line);
    assert.deepEqual(first.state.seen, ["r1:success"]);
    assert.equal(first.state.cursor, T(1).toISOString());
    const again = await runPlan({ strings, state: first.state, runs: [run("r1", "s1", "success", 1)], resultLines: { "c-r1": line } });
    assert.deepEqual(again.sent, []);
    assert.deepEqual(planNotifications({ names, disabled: [], runs: [run("r1", "s1", "success", 1)], state: first.state, resultLines: { "c-r1": line }, strings }).messages, []);
  }
});

test("only the exact marker is quiet: another first line or an error still notifies", async () => {
  const other = await runPlan({ runs: [run("r1", "s1", "success", 1)], resultLines: { "c-r1": "Nothing to report, except one failed post" } });
  assert.equal(other.sent.length, 1);
  const wrongLocale = await runPlan({ runs: [run("r2", "s1", "success", 1)], resultLines: { "c-r2": "Niente da segnalare" } });
  assert.equal(wrongLocale.sent.length, 1);
  const state = emptyState();
  state.lastOutcome.s1 = "success";
  const failed = await runPlan({ state, runs: [run("r3", "s1", "error", 1, { error: "boom" })], resultLines: { "c-r3": "Nothing to report" } });
  assert.equal(failed.sent.length, 1);
});

test("a run that waited for a connector that never answered is said by the connector's name", async () => {
  const runs = [{ _id: "r9", scheduleId: "s1", status: "error", error: "mcp_unavailable: [{}]", mcp: [{ server: "mail", status: "mcp_unavailable", detail: "not_answering" }], updatedAt: T(1) }];
  const { messages } = planNotifications({ runs, disabled: [], names: { s1: "Morning brief" }, state: emptyState() });
  assert.match(messages[0].text, /mail did not answer/);
  assert.doesNotMatch(messages[0].text, /mcp_unavailable/);
});

test("a run that went without a connector writes a note only where its chat holds no answer", () => {
  const runs = [{ _id: "r11", scheduleId: "s1", status: "success", conversationId: "c1", unanswered: ["mail"], updatedAt: T(1) }];
  const noteWith = (line) => planNotifications({ runs, disabled: [], names: { s1: "Evening check" }, state: emptyState(), resultLines: { c1: line } }).messages[0];
  assert.deepEqual([noteWith("Two replies").text, noteWith("Two replies").pushOnly], [null, true]);
  assert.match(noteWith(null).text, /mail did not answer\./);
  assert.match(noteWith("Nothing to report").text, /mail did not answer\./);
});

test("a run that went without a connector says so, even where its answer says there is nothing to report", () => {
  const runs = [{ _id: "r10", scheduleId: "s1", status: "success", conversationId: "c1", unanswered: ["mail"], updatedAt: T(1) }];
  const { messages } = planNotifications({ runs, disabled: [], names: { s1: "Evening check" }, state: emptyState(), resultLines: { c1: "Nothing to report" } });
  assert.match(messages[0].text, /mail did not answer\./);
  assert.match(messages[0].notification.text, /^mail did not answer\./);
  assert.doesNotMatch(messages[0].notification.text, /Nothing to report/);
});
