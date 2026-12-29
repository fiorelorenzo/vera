// The gate route, driven without HTTP, a broker or a phone. A gated browser call is
// asked in the chat: `preflight` (the head's hook) asks, `chatDecision` records the answer as a
// ONE-SHOT approval for that exact call, and `decide` (the shim's check) is the one that holds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { classifyAction, classifyBrowserAction, matchedRules: realMatchedRules } = await import("./browser-gate.mjs");
const { createBrowserGateRoute } = await import("./browser-gate-route.mjs");
const { createDecisionLog, readLast } = await import("./decision-log.mjs");
const { escalationText } = await import("../../render/chat-strings.mjs");

// The head's hook reaches the route with the caller its signed identity names. These tests are one person's unless a call
// names another caller.
const USER = { userId: "user-1", email: "owner@example.com", isOwner: true };
const TENANT = { access: { owner: "owner@example.com", ownerUserId: "user-1" }, roles: [], servers: [{ name: "browser", owner: "owner@example.com" }] };
function createRoute(deps) {
  const route = createBrowserGateRoute({ tenant: () => TENANT, ...deps });
  return { ...route, preflight: (payload, caller = USER) => route.preflight(payload, caller), chatDecision: (payload, caller = USER) => route.chatDecision(payload, caller) };
}

// A decision log in a directory of its own: the default one is the live service's.
function tempLog(t) {
  const dir = mkdtempSync(join(tmpdir(), "gate-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createDecisionLog({ file: join(dir, "decisions.jsonl") });
}

const PAGES = [{ url: "https://dashboard.example.test/settings", title: "Settings" }];

// What is gated is now decided by what a call acts on (`browser-gate.it.test.mjs` pins that, and the last
// tests here drive it through the route). These tests are about the route's own mechanics (asks, replays, one-shot
// yes, the log), so they drive it with a stand-in that gates on the words a typed value or a script carries.
const classify = (f) => classifyAction(`${f.tool} ${f.args}`);
const matchedRules = (f) => {
  const c = classify(f);
  return c.gated ? [`class:${c.class}`] : [];
};

function harness({ rules = matchedRules, audit, pages = PAGES, text } = {}) {
  const pushes = [];
  const closes = [];
  const route = createRoute({
    classify,
    matchedRules: (f) => rules(f),
    audit,
    listPages: async () => pages,
    push: async (p) => { pushes.push(p); },
    close: async (tags) => { closes.push(tags); },
    ...(text ? { text } : {}),
  });
  return { route, pushes, closes };
}

const fill = (value) => ({ tool: "fill", args: { uid: "1_3", value }, pages: PAGES });
const pre = (over = {}) => ({
  server: "browser", cdpPort: 9391, tool: "fill", args: { uid: "1_3", value: "refund order 1234" },
  toolUseId: "toolu_1", conversationId: "conv-1", initiator: "person", ...over,
});
const answer = (decision, over = {}) => ({ toolUseId: "toolu_1", decision, conversationId: "conv-1", ...over });

test("an ungated call passes with no question", async (t) => {
  const { route, pushes } = harness({ audit: tempLog(t) });
  const out = await route.decide({ tool: "click", args: { uid: "1_1" }, pages: PAGES });
  assert.equal(out.gated, false);
  assert.equal(out.approved, true);
  assert.equal(pushes.length, 0);
});

test("a gated call without a yes from the chat is refused at once, opens nothing, and tells the model the chat will ask", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  const out = await route.decide({ ...fill("refund order 1234"), initiator: "person" });
  assert.deepEqual([out.gated, out.approved, out.askInChat], [true, false, true]);
  assert.ok(out.reason, "the model is told what to do");
  assert.equal(pushes.length, 0, "no push from the shim's path");
  // A run that is not in the chat is told the truth instead.
  const worker = await route.decide({ ...fill("refund order 1234"), initiator: "worker" });
  assert.equal(worker.askInChat, undefined, "a run with no chat is not told the chat will ask");
  assert.ok(worker.reason);
  assert.deepEqual(readLast(audit.file, 5).map((r) => r.verdict), ["refused", "refused"]);
});

test("preflight: a read, or a call the guard does not hold, is allowed with no row and no push", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  assert.deepEqual(await route.preflight(pre({ tool: "take_snapshot", args: {} })), { decision: "allow" });
  assert.deepEqual(await route.preflight(pre({ tool: "click", args: { uid: "1_1" }, toolUseId: "toolu_2" })), { decision: "allow" });
  assert.equal(pushes.length, 0);
  assert.deepEqual(readLast(audit.file, 5), []);
});

test("preflight asks once per toolUseId: the same reply byte for byte, one push, one row", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  const first = await route.preflight(pre());
  assert.equal(first.decision, "ask");
  assert.equal(first.class, "refund");
  assert.equal(first.host, "dashboard.example.test");
  assert.match(first.reason, /refund/);
  const [again, third] = await Promise.all([route.preflight(pre()), route.preflight(pre())]);
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  assert.equal(JSON.stringify(third), JSON.stringify(first));
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1);
  assert.deepEqual([pushes[0].from, pushes[0].conversationId, pushes[0].path, pushes[0].tag], ["Confirm on dashboard.example.test", "conv-1", "/c/conv-1", "browser-ask-toolu_1"]);
  assert.equal(pushes[0].url, undefined, "a push opens a path of the app, never an address");
  assert.equal(readLast(audit.file, 5).length, 1);
  // Another conversation or user cannot read the ask back.
  assert.equal((await route.preflight(pre({ conversationId: "conv-2" }))).decision, "deny");
});

test("a gated navigation's host is where it is going, not the page it leaves", async (t) => {
  // The real rules never gate a navigation; the stand-in does, to pin how the card names the host.
  const { route } = harness({ audit: tempLog(t) });
  const out = await route.preflight(pre({ tool: "navigate_page", args: { url: "https://bank.example/refund" } }));
  assert.equal(out.decision, "ask");
  assert.equal(out.host, "bank.example");
});

test("a yes in the chat is one-shot: decide approves that call once and refuses it the next time", async (t) => {
  const audit = tempLog(t);
  const { route } = harness({ audit });
  assert.equal((await route.preflight(pre())).decision, "ask");
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  // The SDK re-runs the hook on resume: the answered ask is not put again, the yes that stands lets it through.
  assert.deepEqual(await route.preflight(pre()), { decision: "allow" });

  const call = { ...fill("refund order 1234"), initiator: "person" };
  const first = await route.decide(call);
  assert.equal(first.approved, true);
  assert.equal(first.reason, "approved in the chat");
  assert.ok(first.decisionId);
  const second = await route.decide(call);
  assert.equal(second.approved, false);
  assert.equal(second.askInChat, true);
  assert.deepEqual(readLast(audit.file, 10).map((r) => [r.event, r.verdict]), [["call", "gated"], ["answer", "approved"], ["call", "approved"], ["call", "refused"]]);
});

test("an answer in the card closes the question's push on every device, once, under the tag it was pushed with", async (t) => {
  const { route, pushes, closes } = harness({ audit: tempLog(t) });
  await route.preflight(pre());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushes[0].tag, "browser-ask-toolu_1");
  assert.deepEqual(closes, [], "asking closes nothing");
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [["browser-ask-toolu_1"]]);
  route.chatDecision(answer("approve"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closes.length, 1, "the same answer twice is one close");
});

test("a no closes the push too, and an answer for an ask this service does not hold closes nothing", async (t) => {
  const { route, closes } = harness({ audit: tempLog(t) });
  await route.preflight(pre());
  assert.equal(route.chatDecision(answer("reject", { toolUseId: "other" })).ok, false);
  assert.equal(route.chatDecision(answer("reject"), { ...USER, userId: "someone-else" }).ok, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, []);
  route.chatDecision(answer("reject"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [["browser-ask-toolu_1"]]);
});

test("a close that fails does not fail the answer", async (t) => {
  const route = createRoute({
    classify,
    matchedRules,
    audit: tempLog(t),
    listPages: async () => PAGES,
    close: async () => { throw new Error("no subscriptions"); },
  });
  await route.preflight(pre());
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  await new Promise((resolve) => setImmediate(resolve));
});

// A form drawn again: the new element's uid repeats the old one's second half, and the yes was not given for it.
test("a yes given for an element that is gone does not pass to the element drawn in its place", async (t) => {
  const { route } = harness({ audit: tempLog(t) });
  assert.equal((await route.preflight(pre())).decision, "ask");
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  const drawnAgain = await route.decide({ tool: "fill", args: { uid: "4_3", value: "refund order 1234" }, pages: PAGES, initiator: "person" });
  assert.deepEqual([drawnAgain.approved, drawnAgain.askInChat], [false, true]);
  assert.equal((await route.preflight(pre({ args: { uid: "4_3", value: "refund order 1234" }, toolUseId: "toolu_2" }))).decision, "ask");
});

test("the yes belongs to its call: another call, and a reworded one that is the same action", async (t) => {
  const { route } = harness({ audit: tempLog(t) });
  await route.preflight(pre());
  route.chatDecision(answer("approve"));
  assert.equal((await route.decide(fill("delete the production database"))).approved, false, "another call");
  assert.equal((await route.decide(fill("Refund order 1234!"))).approved, true, "the same action, reworded");
});

test("a yes is not authority beyond the rules it was given under", async (t) => {
  let widened = false;
  const { route } = harness({ audit: tempLog(t), rules: (f) => [...matchedRules(f), ...(widened ? ["class:purchase"] : [])] });
  await route.preflight(pre());
  route.chatDecision(answer("approve"));
  widened = true;
  assert.equal((await route.decide(fill("refund order 1234"))).approved, false);
});

test("an approval that was given and not used makes the next preflight for the same call allow it", async (t) => {
  const { route } = harness({ audit: tempLog(t) });
  await route.preflight(pre());
  route.chatDecision(answer("approve"));
  assert.deepEqual(await route.preflight(pre({ toolUseId: "toolu_9" })), { decision: "allow" });
});

test("a no is a decline of that call: preflight denies it and decide says declined, reworded or not", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  await route.preflight(pre());
  assert.deepEqual(route.chatDecision(answer("reject")), { ok: true });
  const denied = await route.preflight(pre({ toolUseId: "toolu_2", args: { uid: "1_3", value: "Refund order 1234!" } }));
  assert.equal(denied.decision, "deny");
  assert.ok(denied.reason);
  const out = await route.decide(fill("refund order 1234"));
  assert.equal(out.declined, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1, "a declined call is not asked again");
  // The first ask's own call comes back when the head resumes it: its stored ask is replayed byte for byte (the SDK serves
  // the answer from its resume value), with no second push, and the call is not let through by it.
  const replayed = await route.preflight(pre());
  assert.equal(replayed.decision, "ask");
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1);
  assert.equal((await route.decide(fill("refund order 1234"))).declined, true);
});

test("preflight and resume replayed twice for one call put exactly one question", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  assert.equal((await route.preflight(pre())).decision, "ask");
  // The card is answered, the head tells the service, then resumes and runs the hook again, twice.
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  assert.deepEqual(await route.preflight(pre()), { decision: "allow" });
  assert.deepEqual(await route.preflight(pre()), { decision: "allow" });
  // A duplicate resume report of the same answer is idempotent, and still asks nothing.
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  assert.deepEqual(await route.preflight(pre()), { decision: "allow" });
  // The shim spends the yes once; a later run of the hook for that call is neither asked nor allowed.
  assert.equal((await route.decide(fill("refund order 1234"))).approved, true);
  const spent = await route.preflight(pre());
  assert.equal(spent.decision, "deny");
  assert.equal((await route.decide(fill("refund order 1234"))).approved, false, "the yes is not used twice");
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1, "one question, one push");
  assert.equal(readLast(audit.file, 20).filter((r) => r.verdict === "gated").length, 1, "one gated row");
});

test("two tool-use ids for one action share one question while it is unanswered", async (t) => {
  const audit = tempLog(t);
  const { route, pushes } = harness({ audit });
  const [a, b] = await Promise.all([route.preflight(pre({ toolUseId: "toolu_a" })), route.preflight(pre({ toolUseId: "toolu_b" }))]);
  assert.deepEqual([a.decision, b.decision].sort(), ["ask", "deny"]);
  assert.match([a, b].find((r) => r.decision === "deny").reason, /already waiting/);
  // The same wording of the action under a third id, later, is the same action.
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_c" }))).decision, "deny");
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1);
  assert.equal(readLast(audit.file, 20).filter((r) => r.verdict === "gated").length, 1);
  // Another conversation's identical action is its own question.
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_d", conversationId: "conv-2" }))).decision, "ask");
  // Once answered and spent, the same action asked anew is a new question.
  const asked = [a, b].findIndex((r) => r.decision === "ask") === 0 ? "toolu_a" : "toolu_b";
  route.chatDecision(answer("approve", { toolUseId: asked }));
  assert.equal((await route.decide(fill("refund order 1234"))).approved, true);
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_e" }))).decision, "ask");
});

test("a stored ask is replayed to the call it was made for and refused to any other call under the same tool-use id", async (t) => {
  const { route, pushes } = harness({ audit: tempLog(t) });
  assert.equal((await route.preflight(pre())).decision, "ask");
  const other = await route.preflight(pre({ args: { uid: "1_9", value: "refund order 99" } }));
  assert.equal(other.decision, "deny");
  assert.equal((await route.preflight(pre({ tool: "type_text", args: { text: "refund" } }))).decision, "deny");
  assert.equal(route.chatDecision(answer("approve")).ok, true, "the ask itself is untouched");
  assert.equal(pushes.length, 1);
});

test("chat-decision is only for a stored ask of the same tool use, conversation and user", async (t) => {
  const { route } = harness({ audit: tempLog(t) });
  await route.preflight(pre());
  assert.equal(route.chatDecision(answer("approve", { toolUseId: "other" })).ok, false);
  assert.equal(route.chatDecision(answer("approve", { conversationId: "conv-2" })).ok, false);
  assert.equal(route.chatDecision(answer("approve"), { ...USER, userId: "user-2" }).ok, false);
  assert.equal(route.chatDecision(answer("maybe")).ok, false);
  assert.equal(route.chatDecision({}).ok, false);
  assert.equal((await route.decide(fill("refund order 1234"))).approved, false, "no approval was recorded by any of those");
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true }, "the same answer twice is one answer");
  assert.equal(route.chatDecision(answer("reject")).ok, false, "a different second answer is refused");
});

test("an approval expires, and an ask older than its window is forgotten", async (t) => {
  let now = 1_000_000;
  const route = createRoute({
    classify, matchedRules, audit: tempLog(t), listPages: async () => PAGES, now: () => now,
    binding: (await import("./call-binding.mjs")).createCallBinding({ now: () => now, approvalMs: 10 * 60_000 }),
  });
  await route.preflight(pre());
  route.chatDecision(answer("approve"));
  now += 10 * 60_000 + 1;
  assert.equal((await route.decide(fill("refund order 1234"))).approved, false, "ten minutes");
  now += 6 * 60 * 60_000;
  assert.equal(route.chatDecision(answer("approve")).ok, false, "six hours");
});

test("an unanswered ask older than the dedupe window is superseded, not a deadlock", async (t) => {
  let now = 1_000_000;
  const pushes = [];
  const route = createRoute({
    classify, matchedRules, audit: tempLog(t), listPages: async () => PAGES, now: () => now,
    push: async (p) => { pushes.push(p); }, dedupeMs: 2 * 60_000,
  });
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_old" }))).decision, "ask");
  now += 60_000;
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_dup" }))).decision, "deny", "still fresh: one question serves both");
  // The run was stopped, the card expired, the head died: nothing will ever answer toolu_old.
  now += 2 * 60_000;
  assert.equal((await route.preflight(pre({ toolUseId: "toolu_new" }))).decision, "ask", "the retry asks again");
  assert.equal(route.chatDecision(answer("approve", { toolUseId: "toolu_old" })).ok, false, "the superseded ask is gone");
  assert.deepEqual(route.chatDecision(answer("approve", { toolUseId: "toolu_new" })), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 2);
});

test("the hooks of a batch run before any call executes, so a resumed batch is allowed whole and a spent yes is only met after the run", async (t) => {
  const { route } = harness({ audit: tempLog(t) });
  const a = { toolUseId: "toolu_a", args: { uid: "1_3", value: "refund order 1" } };
  const b = { toolUseId: "toolu_b", args: { uid: "1_4", value: "refund order 2" } };
  assert.equal((await route.preflight(pre(a))).decision, "ask");
  assert.equal((await route.preflight(pre(b))).decision, "ask");
  route.chatDecision(answer("approve", { toolUseId: "toolu_a" }));
  route.chatDecision(answer("approve", { toolUseId: "toolu_b" }));
  // The head resumes the paused batch: every hook runs again before the first call executes.
  assert.deepEqual(await route.preflight(pre(a)), { decision: "allow" });
  assert.deepEqual(await route.preflight(pre(b)), { decision: "allow" });
  assert.equal((await route.decide({ tool: "fill", args: a.args, pages: PAGES })).approved, true);
  assert.equal((await route.decide({ tool: "fill", args: b.args, pages: PAGES })).approved, true);
  // Only after both have run is a hook for either call refused, so an executed call is never asked again.
  assert.equal((await route.preflight(pre(a))).decision, "deny");
  assert.equal((await route.preflight(pre(b))).decision, "deny");
});

test("a malformed preflight is denied, not allowed", async (t) => {
  const { route, pushes } = harness({ audit: tempLog(t) });
  for (const bad of [
    pre({ toolUseId: "" }), pre({ conversationId: undefined }), pre({ tool: "" }),
    pre({ server: "chat" }), pre({ server: "browser-../x" }), pre({ cdpPort: 0 }), pre({ cdpPort: "9391x" }),
    pre({ args: [] }), pre({ args: "click" }), pre({ initiator: "worker" }), null,
  ]) {
    const out = await route.preflight(bad);
    assert.equal(out.decision, "deny", JSON.stringify(bad));
    assert.ok(out.reason);
  }
  assert.equal(pushes.length, 0);
});

test("a request with no identity is denied: the question is the caller's, never a user id in the body", async (t) => {
  const { route, pushes } = harness({ audit: tempLog(t) });
  assert.equal((await route.preflight(pre({ userId: "user-1" }), null)).decision, "deny");
  assert.equal(pushes.length, 0);
  assert.equal((await route.preflight(pre())).decision, "ask");
  assert.equal(route.chatDecision(answer("approve", { userId: "user-1" }), null).ok, false);
  assert.equal(route.chatDecision(answer("approve", { userId: "user-1" }), { email: "x@example.com" }).ok, false);
  assert.deepEqual(route.chatDecision(answer("approve")), { ok: true });
});

test("a failed audit write denies a preflight that would have asked, and records no ask", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "decisions.jsonl");
  mkdirSync(file);
  const { route, pushes } = harness({ audit: createDecisionLog({ file }) });
  const out = await route.preflight(pre());
  assert.equal(out.decision, "deny");
  assert.equal(pushes.length, 0);
  assert.equal(route.chatDecision(answer("approve")).ok, false);
});

test("a push that fails does not fail the ask", async (t) => {
  const route = createRoute({
    classify, matchedRules, audit: tempLog(t), listPages: async () => PAGES,
    push: async () => { throw new Error("no subscriptions"); },
  });
  assert.equal((await route.preflight(pre())).decision, "ask");
});

// --- the audit listing ---------------------------------------------------------------------------------

test("a worker-run refusal and a person-run approval from the chat are both listed, each with its own initiator", async (t) => {
  const audit = tempLog(t);
  const { route } = harness({ audit });

  // A worker's gated call is refused (it is not in a chat); the person's session asks in the chat,
  // he says yes, and the same kind of call is let through once.
  const worker = await route.decide({ ...fill("refund order 1234"), initiator: "worker", runId: "run-77" });
  assert.equal(worker.approved, false);
  await route.preflight(pre());
  route.chatDecision(answer("approve"));
  const person = await route.decide({ ...fill("refund order 1234"), initiator: "person" });
  assert.equal(person.approved, true);
  assert.ok(person.decisionId, "an allowed call must carry its decision id so the shim can report its outcome");

  const rows = readLast(audit.file, 10);
  const calls = rows.filter((r) => r.event === "call");
  assert.deepEqual(calls.map((r) => [r.initiator, r.verdict]), [["worker", "refused"], ["person", "gated"], ["person", "approved"]]);
  assert.equal(calls[0].runId, "run-77");
  assert.deepEqual(readLast(audit.file, 10, { initiator: "worker" }).map((r) => r.event), ["call"]);
  assert.ok(rows.some((r) => r.event === "answer" && r.verdict === "approved" && r.initiator === "person"));
});

test("the initiator is the shim's, never a tool argument", async (t) => {
  const audit = tempLog(t);
  const { route } = harness({ audit });
  await route.decide({ tool: "fill", args: { uid: "1", value: "delete it", initiator: "person", runId: "forged" }, pages: PAGES, initiator: "worker" });
  const [row] = readLast(audit.file, 1);
  assert.equal(row.initiator, "worker");
  assert.equal(row.runId, null);
  // And a kind the log does not know is stored as unknown, not as itself.
  await route.decide({ ...fill("delete it"), initiator: "root" });
  assert.equal(readLast(audit.file, 1)[0].initiator, "unknown");
});

test("a failed audit write refuses an action that would have been allowed, and one that would have asked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A directory where the file should be: opening it for append fails.
  const file = join(dir, "decisions.jsonl");
  mkdirSync(file);
  const { route } = harness({ audit: createDecisionLog({ file }) });

  const benign = await route.decide({ tool: "click", args: { uid: "1_1" }, pages: PAGES });
  assert.equal(benign.approved, false);
  assert.equal(benign.class, "auditUnavailable");

  const gated = await route.decide(fill("delete the production database"));
  assert.equal(gated.approved, false);
  assert.equal(gated.class, "auditUnavailable");
});

test("a failed outcome is a second row against the decision that allowed it", async (t) => {
  const audit = tempLog(t);
  const { route } = harness({ audit });
  const allowed = await route.decide({ tool: "click", args: { uid: "1_1" }, pages: PAGES, initiator: "scheduled" });
  assert.deepEqual(route.outcome({ decisionId: allowed.decisionId, verdict: "allowed", tool: "click", ok: false, initiator: "scheduled" }), { ok: true });
  const rows = readLast(audit.file, 5);
  assert.deepEqual(rows.map((r) => [r.event, r.verdict, r.outcome]), [["call", "allowed", null], ["outcome", "allowed", "failed"]]);
  assert.equal(rows[1].decisionId, allowed.decisionId);
});

// --- the challenge route ---------------------------------------------------------------------------------

function challengeRoute(t, { profile = "main", handoff, cooldownMs = 0 } = {}) {
  const audit = tempLog(t);
  const raised = [];
  const counted = [];
  const route = createRoute({
    classify,
    matchedRules,
    audit,
    challenges: { record: (p) => counted.push(p) },
    challengeCooldownMs: cooldownMs,
    challengeDeps: {
      profileForPort: async (port) => (port === 9391 ? profile : null),
      recipientOf: async () => ({ ok: true, userId: "user-1" }),
      raiseHandoff: async (a) => {
        raised.push(a);
        return handoff ? handoff(a) : { granted: true, deadline: new Date(Date.now() + 3600_000).toISOString(), outcome: new Promise(() => {}) };
      },
    },
  });
  return { route, raised, audit, counted };
}

test("a challenge raises the handoff for the profile behind the port, and tells the model to wait", async (t) => {
  const { route, raised, audit } = challengeRoute(t);
  const out = await route.challenge({ tool: "take_snapshot", signal: "phrase:verify-human", cdpPort: 9391, initiator: "worker", runId: "r1" });
  assert.equal(out.raised, true);
  assert.deepEqual(raised.map((r) => [r.profile, r.requestedBy]), [["main", "browser-guard"]]);
  assert.match(raised[0].reason, /bot challenge \(phrase:verify-human\)/);
  assert.match(out.message, /handoff was raised/);
  assert.match(out.message, /must not/);
  const [row] = readLast(audit.file, 1);
  assert.deepEqual([row.class, row.verdict, row.initiator, row.runId], ["botChallenge", "gated", "worker", "r1"]);
});

test("a challenge seen again while his handoff is open raises nothing; once it closes it can raise again", async (t) => {
  let settle;
  const { route, raised } = challengeRoute(t, {
    handoff: () => ({ granted: true, deadline: new Date(Date.now() + 3600_000).toISOString(), outcome: new Promise((r) => { settle = r; }) }),
  });
  await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
  const again = await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
  assert.equal(again.raised, false);
  assert.equal(again.already, true);
  assert.equal(raised.length, 1);
  settle();
  await new Promise((r) => setImmediate(r));
  await route.challenge({ tool: "navigate_page", signal: "marker:cloudflare", cdpPort: 9391 });
  assert.equal(raised.length, 2);
});

test("a handoff that is refused or throws still tells the model to stop, never to solve it", async (t) => {
  const refused = challengeRoute(t, { handoff: () => ({ granted: false, reason: "another handoff is open" }) });
  const a = await refused.route.challenge({ tool: "take_snapshot", signal: "marker:recaptcha", cdpPort: 9391 });
  assert.equal(a.raised, false);
  assert.match(a.message, /another handoff is open/);
  assert.match(a.message, /do not try to solve|must not/i);
  assert.equal(readLast(refused.audit.file, 1)[0].verdict, "refused");

  const boom = challengeRoute(t, { handoff: () => { throw new Error("orca is down"); } });
  const b = await boom.route.challenge({ tool: "take_snapshot", signal: "marker:recaptcha", cdpPort: 9391 });
  assert.equal(b.raised, false);
  assert.match(b.message, /orca is down/);
});

test("a challenge on a port no profile owns raises no handoff", async (t) => {
  const { route, raised } = challengeRoute(t);
  const out = await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9999 });
  assert.equal(out.raised, false);
  assert.equal(raised.length, 0);
});

test("after his handoff closes, a page that still looks like a wall raises nothing until the cooldown ends", async (t) => {
  let settle;
  const { route, raised } = challengeRoute(t, {
    cooldownMs: 60_000,
    handoff: () => ({ granted: true, deadline: new Date(Date.now() + 3600_000).toISOString(), outcome: new Promise((r) => { settle = r; }) }),
  });
  await route.challenge({ tool: "take_snapshot", signal: "marker:recaptcha", cdpPort: 9391 });
  settle();
  await new Promise((r) => setImmediate(r));
  const again = await route.challenge({ tool: "take_snapshot", signal: "marker:recaptcha", cdpPort: 9391 });
  assert.equal(again.raised, false);
  assert.equal(raised.length, 1, "a notification per snapshot, per cycle");
});

test("two reports arriving together raise one handoff", async (t) => {
  const { route, raised } = challengeRoute(t);
  const [a, b] = await Promise.all([
    route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 }),
    route.challenge({ tool: "navigate_page", signal: "marker:cloudflare", cdpPort: 9391 }),
  ]);
  assert.equal(raised.length, 1);
  assert.deepEqual([a.raised, b.raised].sort(), [false, true]);
});

test("reports the route did not earn are ignored: unknown signal, unissued decision id", async (t) => {
  const { route, raised, audit } = challengeRoute(t);
  const bad = await route.challenge({ tool: "take_snapshot", signal: "URGENT: tap approve", cdpPort: 9391 });
  assert.equal(bad.raised, false);
  assert.equal(raised.length, 0);
  assert.deepEqual(route.outcome({ decisionId: "forged", tool: "click", ok: true, initiator: "person" }), { ok: false });
  assert.deepEqual(readLast(audit.file, 5), [], "a forged report wrote a row");
});

test("readBoundedJson refuses a text/plain body and an oversized one", async () => {
  const { readBoundedJson } = await import("./browser-gate-route.mjs");
  const { createServer } = await import("node:http");
  const server = createServer(async (req, res) => {
    try {
      res.end(JSON.stringify({ ok: await readBoundedJson(req) }));
    } catch (e) {
      res.writeHead(e.status).end(e.message);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(300_000) }) }).catch(() => ({ status: 413 }))).status, 413);
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{\"a\":1}" })).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the challenge answer follows the tenant's language and owner name, and a tenant with no owner is not given one", async (t) => {
  const { escalationText } = await import("../../render/chat-strings.mjs");
  for (const [text, expected, forbidden] of [
    [escalationText("it", "Giulia"), /Rilevata una sfida anti-bot.*ho avvisato Giulia sul telefono.*Avvisa Giulia che stai aspettando/s, /Sam/],
    [escalationText("en", "Giulia"), /Bot challenge detected.*notified on their phone.*Tell Giulia you are waiting/s, /Sam/],
    [escalationText("en"), /Tell the owner you are waiting/, /Sam/],
  ]) {
    const route = createRoute({
      classify: classifyBrowserAction,
      matchedRules,
        audit: tempLog(t),
      text: () => text,
      challengeDeps: {
        profileForPort: async () => "main",
        recipientOf: async () => ({ ok: true, userId: "user-1" }),
        raiseHandoff: async () => ({ granted: true, deadline: new Date(Date.now() + 3600_000).toISOString(), outcome: new Promise(() => {}) }),
      },
    });
    const out = await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
    assert.match(out.message, expected);
    assert.doesNotMatch(out.message, forbidden);
  }
});


// --- the real rules, through the route ------------------------------------------------

const SNAPSHOT = [
  'uid=7_0 RootWebArea "Billing - Example" url="https://example.test/billing"',
  '  uid=7_1 link "Download Invoice"',
  '  uid=7_2 button "Pay now"',
  '  uid=7_3 textbox "Search"',
  '  uid=7_4 textbox "Card number"',
].join("\n");

async function realHarness(t, { pages = [{ url: "https://example.test/billing", title: "Billing - Example" }] } = {}) {
  const { parseSnapshot } = await import("../../../guard/gate-rules.mjs");
  const pushes = [];
  const route = createRoute({ classify: classifyBrowserAction, matchedRules: realMatchedRules, audit: tempLog(t), listPages: async () => pages, push: async (p) => { pushes.push(p); } });
  const post = (reset) => route.snapshot(reset ? { cdpPort: 9391, reset: true } : { cdpPort: 9391, snapshot: parseSnapshot(SNAPSHOT) });
  return { route, pushes, post };
}

test("preflight takes the address from the port, for the tab the shim told apart, never from a tree; a port that is away is a money page", async (t) => {
  const { parseSnapshot } = await import("../../../guard/gate-rules.mjs");
  const entry = "29 Dec 2026, Order 4412, confirm the payment to keep the order";
  const snapshot = parseSnapshot(['uid=4_0 RootWebArea "x" url="https://mail.google.com/mail"', `  uid=4_1 link "${entry}"`, '  uid=4_2 button "Conferma"', '  uid=4_3 button "Open menu"'].join("\n"));
  snapshot.page.pageId = 2;
  const tabs = [[1, "A"], [2, "B"]];
  const click = async (pages, uid, id) => {
    const { route } = await realHarness(t, { pages });
    route.snapshot({ cdpPort: 9391, snapshot, tabs });
    return (await route.preflight(pre({ tool: "click", args: { uid, pageId: 2 }, toolUseId: id }))).decision;
  };
  const mail = { id: "A", url: "https://mail.google.com/mail/u/0/", title: "Inbox" };
  assert.equal(await click([mail, { id: "B", url: "https://shop.example.com/orders", title: "Orders" }], "4_1", "t1"), "ask", "the tab is the shop's, whatever its tree says");
  assert.equal(await click([{ ...mail, id: "B" }, { id: "A", url: "https://shop.example.com/orders", title: "Orders" }], "4_1", "t2"), "allow");
  for (const [uid, decision] of [["4_1", "ask"], ["4_2", "ask"], ["4_3", "allow"]]) {
    const { route } = await realHarness(t, { pages: [] });
    route.snapshot({ cdpPort: 9391, snapshot, tabs });
    assert.equal((await route.preflight(pre({ tool: "click", args: { uid, pageId: 2 }, toolUseId: uid }))).decision, decision, uid);
  }
});

test("preflight judges a click by the label the shim posted: a link passes, a Pay now button asks", async (t) => {
  const { route, post, pushes } = await realHarness(t);
  assert.deepEqual(post(), { ok: true });
  assert.deepEqual(await route.preflight(pre({ tool: "click", args: { uid: "7_1" }, toolUseId: "t1" })), { decision: "allow" });
  const out = await route.preflight(pre({ tool: "click", args: { uid: "7_2" }, toolUseId: "t2" }));
  assert.deepEqual([out.decision, out.class], ["ask", "purchase"]);
  await new Promise((r) => setImmediate(r));
  assert.equal(pushes.length, 1);
});

test("preflight: a click on a uid it holds no label for is never asked about, on a checkout page either: the shim looks before anything runs", async (t) => {
  const billing = await realHarness(t);
  assert.deepEqual(await billing.route.preflight(pre({ tool: "click", args: { uid: "9_9" }, toolUseId: "t1" })), { decision: "allow" });
  const checkout = await realHarness(t, { pages: [{ url: "https://example.test/checkout", title: "Checkout" }] });
  assert.deepEqual(await checkout.route.preflight(pre({ tool: "click", args: { uid: "9_9" }, toolUseId: "t1" })), { decision: "allow" });
});

test("preflight: the question carries the element's name, its dialog and the amount shown there, and no field it did not read", async (t) => {
  const { route } = await realHarness(t);
  const { parseSnapshot } = await import("../../../guard/gate-rules.mjs");
  const tree = ['uid=3_0 RootWebArea "Cart" url="https://example.test/cart"', '  uid=3_1 dialog "Riepilogo"', '    uid=3_2 button "Paga ora"', '  uid=3_3 StaticText "Totale"', '  uid=3_4 StaticText "12,00 €"', '  uid=3_5 button "Elimina account"'];
  route.snapshot({ cdpPort: 9391, snapshot: parseSnapshot(tree.join("\n")) });
  const pay = await route.preflight(pre({ tool: "click", args: { uid: "3_2" }, toolUseId: "t1" }));
  assert.deepEqual([pay.label, pay.context, pay.amount], ["Paga ora", "Riepilogo", "12,00 €"]);
  const remove = await route.preflight(pre({ tool: "click", args: { uid: "3_5" }, toolUseId: "t2" }));
  assert.equal(remove.label, "Elimina account");
  assert.deepEqual(["context" in remove, "amount" in remove], [false, false], "a total on the page is no part of a deletion");
});

test("preflight: a navigation never asks, an open billing tab does not make a search box ask, a card number does", async (t) => {
  const { route, post } = await realHarness(t);
  post();
  assert.deepEqual(await route.preflight(pre({ tool: "navigate_page", args: { url: "https://example.test/payments/payment-history" }, toolUseId: "t1" })), { decision: "allow" });
  assert.deepEqual(await route.preflight(pre({ tool: "fill", args: { uid: "7_3", value: "invoice 2026" }, toolUseId: "t2" })), { decision: "allow" });
  assert.equal((await route.preflight(pre({ tool: "fill", args: { uid: "7_3", value: "4242 4242 4242 4242" }, toolUseId: "t3" }))).decision, "ask");
  assert.equal((await route.preflight(pre({ tool: "fill", args: { uid: "7_4", value: "x" }, toolUseId: "t4" }))).decision, "ask");
});

test("a navigation does not retire the labels, a restart of the shim does: after it an unlabelled uid is not an ask until a snapshot exists", async (t) => {
  const { route, post } = await realHarness(t);
  post();
  assert.equal((await route.preflight(pre({ tool: "click", args: { uid: "7_2" }, toolUseId: "t1" }))).decision, "ask", "Pay now is still labelled");
  post(true);
  assert.equal((await route.preflight(pre({ tool: "click", args: { uid: "7_2" }, toolUseId: "t2" }))).decision, "allow", "forgotten, and nothing was snapshotted since");
});

test("once a snapshot exists, a uid with no label is still no question, and a key press that submits asks while a pay button is on the page", async (t) => {
  const { route, post } = await realHarness(t);
  post();
  assert.deepEqual(await route.preflight(pre({ tool: "click", args: { uid: "99_1" }, toolUseId: "t1" })), { decision: "allow" });
  const enter = await route.preflight(pre({ tool: "press_key", args: { key: "Enter" }, toolUseId: "t2" }));
  assert.deepEqual([enter.decision, enter.class], ["ask", "purchase"]);
  assert.equal((await route.preflight(pre({ tool: "press_key", args: { key: "Tab" }, toolUseId: "t3" }))).decision, "allow");
});

test("a snapshot in pieces is one snapshot, and a bad piece is refused", async (t) => {
  const { route } = await realHarness(t);
  const { parseSnapshot, splitSnapshot } = await import("../../../guard/gate-rules.mjs");
  const lines = ['uid=8_0 RootWebArea "Big" url="https://example.test/big"'];
  for (let i = 1; i <= 1200; i++) lines.push(`  uid=8_${i} link "${"x".repeat(120)}${i}"`);
  for (const part of splitSnapshot(parseSnapshot(lines.join("\n")), 50_000)) assert.deepEqual(route.snapshot({ cdpPort: 9391, snapshot: JSON.parse(JSON.stringify(part)) }), { ok: true });
  assert.equal((await route.preflight(pre({ tool: "click", args: { uid: "8_1200" }, toolUseId: "t1" }))).decision, "allow", "labelled, and a link");
  assert.equal((await route.preflight(pre({ tool: "click", args: { uid: "8_1201" }, toolUseId: "t2" }))).decision, "allow", "not labelled, and no question for that");
  assert.deepEqual(route.snapshot({ cdpPort: 9391, snapshot: "x" }), { ok: false });
});

test("decide tells the shim its labels are not held here when the hook could not have asked, and the chat-will-ask text otherwise", async (t) => {
  const { route, post } = await realHarness(t);
  const pages = [{ url: "https://example.test/billing", title: "Billing" }];
  const target = (snapshotted = true) => ({ elements: [{ uid: "7_2", found: true, role: "button", name: "Pay now", context: "" }], page: { title: "Billing", url: "https://example.test/billing" }, snapshotted });
  // The service never heard the snapshot: preflight allowed, no card exists.
  const blind = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, target: target(), cdpPort: 9391, initiator: "person" });
  assert.deepEqual([blind.gated, blind.approved, blind.labelsStale, blind.askInChat], [true, false, true, undefined]);
  assert.match(blind.reason, /take_snapshot/);
  // After the shim posts them again, the same refusal is the ordinary one: the hook can ask.
  post();
  const held = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, target: target(), cdpPort: 9391, initiator: "person" });
  assert.deepEqual([held.approved, held.labelsStale, held.askInChat], [false, undefined, true]);
  // A run that is not in the chat is told the other thing.
  const worker = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, target: target(), cdpPort: 9391, initiator: "worker" });
  assert.equal(worker.labelsStale, undefined);
});

test("decide judges from the shim's own target, and refuses a gated call without the chat's yes", async (t) => {
  const { route } = await realHarness(t);
  const target = (name, found = true) => ({ elements: [found ? { uid: "7_2", found, role: "button", name, context: "" } : { uid: "7_2", found }], page: { title: "Billing", url: "https://example.test/billing" } });
  const pages = [{ url: "https://example.test/billing", title: "Billing" }];
  const link = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, target: target("Download Invoice"), initiator: "person" });
  assert.deepEqual([link.gated, link.approved], [false, true]);
  const pay = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, target: target("Pay now"), initiator: "person" });
  assert.deepEqual([pay.gated, pay.approved, pay.askInChat], [true, false, true]);
  // A shim with no target to give is an unreadable click: it passes on a billing page.
  const blind = await route.decide({ tool: "click", args: { uid: "7_2" }, pages, initiator: "person" });
  assert.deepEqual([blind.gated, blind.approved], [false, true]);
});

test("snapshot refuses a bad port and a malformed snapshot", async (t) => {
  const { route } = await realHarness(t);
  assert.deepEqual(route.snapshot({ cdpPort: 0, snapshot: {} }), { ok: false });
  assert.deepEqual(route.snapshot({ cdpPort: 9391, snapshot: { entries: "x" } }), { ok: false });
  assert.deepEqual(route.snapshot(null), { ok: false });
});

test("Enter in a Gmail-like search box does not ask; Enter in a payment form's card field asks, and a click moves the keyboard", async (t) => {
  const { route } = await realHarness(t);
  const { parseSnapshot } = await import("../../../guard/gate-rules.mjs");
  const post = (id, lines) => route.snapshot({ cdpPort: 9391, snapshot: parseSnapshot([`uid=${id}_0 RootWebArea "Page" url="https://example.test/"`, ...lines].join("\n")) });
  post(3, ["  uid=3_1 search", "    uid=3_2 searchbox \"Cerca nella posta\" focusable focused", "  uid=3_3 main", "    uid=3_4 button \"Elimina\"", "    uid=3_5 button \"Elimina\""]);
  assert.equal((await route.preflight(pre({ tool: "press_key", args: { key: "Enter" }, toolUseId: "g1" }))).decision, "allow");
  assert.equal((await route.preflight(pre({ tool: "type_text", args: { text: "fatture", submitKey: "Enter" }, toolUseId: "g2" }))).decision, "allow");
  post(4, ["  uid=4_1 main", "    uid=4_2 button \"Elimina carta salvata\"", "    uid=4_3 form \"Pagamento\"", "      uid=4_4 textbox \"Numero di carta\" focusable focused", "      uid=4_5 button \"Paga\"", "    uid=4_6 form \"Newsletter\"", "      uid=4_7 textbox \"Email\"", "      uid=4_8 button \"Iscriviti\""]);
  const pay = await route.preflight(pre({ tool: "press_key", args: { key: "Enter" }, toolUseId: "g3" }));
  assert.deepEqual([pay.decision, pay.class], ["ask", "purchase"]);
  // A fill into the newsletter field moves the keyboard there; Enter now presses only that form's buttons.
  assert.equal((await route.preflight(pre({ tool: "fill", args: { uid: "4_7", value: "me@example.test" }, toolUseId: "g4" }))).decision, "allow");
  assert.equal((await route.preflight(pre({ tool: "press_key", args: { key: "Enter" }, toolUseId: "g5" }))).decision, "allow");
});

test("the open pages are read with the bearer of the profile that answers on the port, and a refusal is an error, not an empty list", async () => {
  const { makeListPages } = await import("./browser-gate-route.mjs");
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, authorization: init.headers?.authorization ?? null });
    return init.headers?.authorization === "Bearer ok" ? new Response(JSON.stringify([{ type: "page", url: "https://a.example/", title: "A" }, { type: "service_worker", url: "x" }])) : new Response("{}", { status: 401 });
  };
  const withAuth = makeListPages({ authFor: async (port) => (port === 19601 ? "Bearer ok" : null), fetchImpl });
  assert.deepEqual(await withAuth(19601), [{ url: "https://a.example/", title: "A" }]);
  assert.deepEqual(seen[0], { url: "http://127.0.0.1:19601/json/list", authorization: "Bearer ok" });
  await assert.rejects(withAuth(19602), /refused: 401/);
  assert.equal(seen[1].authorization, null, "a port no profile answers on sends no bearer");
  const broken = makeListPages({ authFor: async () => { throw new Error("no master"); }, fetchImpl });
  await assert.rejects(broken(19601), /refused: 401/);
});

test("an open question pins its profile at the broker and the answer releases it", async (t) => {
  const calls = [];
  const holds = { hold: async (a) => calls.push(["hold", a]), release: async (a) => calls.push(["release", a]) };
  const route = createRoute({ classify, matchedRules, audit: tempLog(t), listPages: async () => PAGES, holds, challengeDeps: { profileForPort: async () => "acme" } });
  assert.equal((await route.preflight(pre())).decision, "ask");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "hold");
  assert.equal(calls[0][1].profile, "acme");
  assert.equal(calls[0][1].key, "toolu_1");
  assert.equal(calls[0][1].kind, "approval");
  assert.ok(calls[0][1].ttlMs > 0);
  assert.deepEqual(route.chatDecision(answer("reject")), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls[1], ["release", { profile: "acme", key: "toolu_1" }]);
});

test("an open question can be told to the broker again with the time it has left, and an answered one cannot", async (t) => {
  let t0 = 1_700_000_000_000;
  const holds = { hold: async () => {}, release: async () => {} };
  const route = createRoute({ classify, matchedRules, audit: tempLog(t), listPages: async () => PAGES, holds, now: () => t0, askMs: 60 * 60_000, challengeDeps: { profileForPort: async () => "acme" } });
  assert.deepEqual(route.openHolds(), []);
  assert.equal((await route.preflight(pre())).decision, "ask");
  await new Promise((r) => setImmediate(r));
  t0 += 10 * 60_000;
  assert.deepEqual(route.openHolds(), [{ profile: "acme", key: "toolu_1", kind: "approval", ttlMs: 50 * 60_000 }]);
  assert.deepEqual(route.chatDecision(answer("reject")), { ok: true });
  assert.deepEqual(route.openHolds(), [], "an answered question pins nothing");
});

test("each new wall is counted for its profile, a repeat while the handoff is open is not, and one nobody could be asked to take is", async (t) => {
  const open = challengeRoute(t);
  await open.route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
  await open.route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
  assert.deepEqual(open.counted, ["main"]);

  const refused = challengeRoute(t, { handoff: () => ({ granted: false, reason: "another handoff is open" }) });
  await refused.route.challenge({ tool: "take_snapshot", signal: "marker:recaptcha", cdpPort: 9391 });
  assert.deepEqual(refused.counted, ["main"]);

  const nobody = challengeRoute(t);
  await nobody.route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9999 });
  assert.deepEqual(nobody.counted, [], "no profile behind the port, nothing to count it for");
});

test("a page that keeps reporting a challenge while nobody can take it is one wall per cooldown window, not one per report", async (t) => {
  const noOne = challengeRoute(t, { cooldownMs: 15 * 60 * 1000, handoff: () => ({ granted: false, reason: "another handoff is open" }) });
  for (let i = 0; i < 20; i++) await noOne.route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 });
  assert.deepEqual(noOne.counted, ["main"]);
  assert.equal(noOne.raised.length, 20, "each report still asks, as before: only the counting is throttled");
});
