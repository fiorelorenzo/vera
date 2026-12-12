// LOR-585, LOR-673: which gates reach his phone (the routing rule) and what a delivery pushes: a path of the app, never a link.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGateRouting } from "./gate-routing.mjs";
import { createGateDelivery, HANDOFF_LINK_GRACE_MS, previewOf } from "./gate-delivery.mjs";

function routing({ runs = [], chat = {} } = {}) {
  return createGateRouting({ dispatchRuns: () => runs, chatTargetOf: (identifier) => chat[identifier] ?? null });
}
const gate = (id, over = {}) => ({ id: `gate_${id}`, runId: null, kind: "gate", question: "Q?", options: [], ...over });

test("a gate with no run (the service's own handoff or password request) is the service's and carries no conversation", async () => {
  const route = routing();
  assert.deepEqual(await route(gate("t1", { kind: "password" })), { kind: "service", run: null, conversationId: null });
});

test("a gate naming a dispatch run is delivered with that run's conversation", async () => {
  const route = routing({ runs: [{ identifier: "LOR-585" }], chat: { "LOR-585": "conv-9" } });
  assert.deepEqual(await route(gate("t2", { runId: "LOR-585" })), { kind: "dispatch", run: "LOR-585", conversationId: "conv-9", headAnswerable: false, held: false });
});

test("a dispatch run with no recorded conversation is delivered with none (wherever he is looking)", async () => {
  const route = routing({ runs: [{ identifier: "task-ab12" }] });
  assert.deepEqual(await route(gate("t2", { runId: "task-ab12" })), { kind: "dispatch", run: "task-ab12", conversationId: null, headAnswerable: false, held: false });
});

test("a gate naming a run this box no longer knows is still delivered, as the service's own: it is never left unpushed", async () => {
  const route = routing({ runs: [{ identifier: "LOR-1" }] });
  assert.deepEqual(await route(gate("t3", { runId: "task-gone" })), { kind: "service", run: null, conversationId: null });
});

function delivery({ push, route = async () => ({ kind: "service", run: null, conversationId: null }), recordGate, askOf, handoffPath, expire, browserPanel, now } = {}) {
  const sent = [];
  const recorded = [];
  const deliver = createGateDelivery({
    route,
    push: push ?? (async (p, opts) => { sent.push(opts ? { ...p, __to: opts.userId } : p); return { sent: 2, failed: [], dropped: 0 }; }),
    from: () => "Aria",
    recordGate: recordGate ?? ((run, g) => { recorded.push([run, g.id]); return { id: g.id }; }),
    ...(askOf ? { askOf } : {}),
    ...(expire ? { expire } : {}),
    ...(browserPanel ? { browserPanel } : {}),
    ...(handoffPath ? { handoffPath } : {}),
    ...(now ? { now } : {}),
  });
  return { deliver, sent, recorded };
}

test("a delivery pushes the plain question, a path of the app, the tag, and the run's conversation; no address anywhere", async () => {
  const d = delivery({ route: async () => ({ kind: "dispatch", run: "LOR-1", conversationId: "conv-3", headAnswerable: true }) });
  const out = await d.deliver({ id: "gate_1", runId: null, kind: "gate", question: "**Approve** the payout? -> http://100.64.0.5:6190/h/0123456789abcdef0123456789abcdef0123/SECRETSECRETSECRETSECRET1" });
  assert.equal(out.delivered, true);
  assert.equal(out.decisionId, "head");
  assert.equal(d.sent.length, 1);
  const p = d.sent[0];
  assert.deepEqual(p, { from: "Aria", text: "Approve the payout?", path: "/c/conv-3?task=LOR-1", tag: "run-LOR-1", conversationId: "conv-3" });
  assert.equal(out.tag, p.tag, "the caller gets the tag it must close later");
  assert.equal("url" in p, false);
  assert.ok(!JSON.stringify([p, out]).includes("SECRETSECRET"), "nothing of the question's address travels");
  assert.deepEqual(d.recorded, [["LOR-1", "gate_1"]], "the run keeps the gate");
});

test("a run with no conversation opens /c/new with the task, for what only its panel can show (a plan)", async () => {
  const d = delivery({ route: async () => ({ kind: "dispatch", run: "task-ab12", conversationId: null, headAnswerable: true }) });
  await d.deliver({ id: "gate_2", runId: null, kind: "plan", question: "A coding agent has a plan ready: split-the-parser." });
  assert.equal(d.sent[0].path, "/c/new?task=task-ab12");
  assert.equal(d.sent[0].tag, "run-task-ab12");
  assert.equal("conversationId" in d.sent[0], false);
});

test("a gate with no run, or one the run's panel cannot answer, opens the question card", async () => {
  for (const routed of [
    { kind: "service", run: null, conversationId: null },
    { kind: "dispatch", run: "LOR-9", conversationId: "conv-1", headAnswerable: false },
  ]) {
    const d = delivery({ route: async () => routed });
    const out = await d.deliver({ id: "gate_3", runId: null, kind: "gate", question: "Q?" });
    assert.equal(d.sent[0].path, "/c/new?ask=gate_3", JSON.stringify(routed));
    assert.equal(d.sent[0].tag, "gate-gate_3");
    assert.equal(out.tag, "gate-gate_3");
    if (routed.kind === "service") assert.deepEqual(d.recorded, [], "a gate outside a dispatch run is not recorded on one");
  }
});

test("the head path needs the run to hold THIS gate: a record that failed or holds another gate gets the question card", async () => {
  for (const recordGate of [() => null, () => ({ id: "another_gate" }), () => { throw new Error("no run record"); }]) {
    const d = delivery({ route: async () => ({ kind: "dispatch", run: "LOR-9", conversationId: "conv-1", headAnswerable: true }), recordGate });
    await d.deliver({ id: "gate_12", runId: null, kind: "gate", question: "Ship it?" });
    assert.equal(d.sent[0].path, "/c/new?ask=gate_12");
    assert.equal(d.sent[0].tag, "gate-gate_12");
    assert.equal("conversationId" in d.sent[0], false);
  }
});

test("a password request opens the browser panel on its profile and the request", async () => {
  const d = delivery({ askOf: (g) => (g.id === "gate_p" ? { profile: "outpost" } : null) });
  const out = await d.deliver({ id: "gate_p", runId: null, kind: "password", question: "A password for outpost" });
  assert.equal(d.sent[0].path, "/c/new?browser=outpost&ask=gate_p");
  assert.equal(d.sent[0].tag, "gate-gate_p");
  assert.equal(out.kind, "service");
});

test("a password request this service no longer remembers (a restart) is closed as expired, not retried for two days", async () => {
  const closed = [];
  const d = delivery({ askOf: () => null, expire: async (g, why) => closed.push([g.id, why]) });
  const out = await d.deliver({ id: "gate_q", runId: null, kind: "password", question: "A password" });
  assert.equal(d.sent.length, 0, "nothing is pushed for a request nobody can answer");
  assert.deepEqual(closed, [["gate_q", "the request is gone"]]);
  assert.equal(out.delivered, true);
  assert.equal(out.expired, true);
  assert.equal(out.decisionId, "head", "recorded as delivered, so the next poll leaves it alone");
});

test("with no browser panel a password request opens the question card (?ask= alone)", async () => {
  const d = delivery({ askOf: () => ({ profile: "outpost" }), browserPanel: () => false });
  await d.deliver({ id: "gate_r", runId: null, kind: "password", question: "A password" });
  assert.equal(d.sent[0].path, "/c/new?ask=gate_r");
});

test("a screen handoff opens what handoffPath says; with none it falls back to the run's panel", async () => {
  const handoffPath = (g) => (g.profile ? `/c/new?browser=${g.profile}&control=1` : null);
  const a = delivery({ handoffPath });
  await a.deliver({ id: "gate_h", runId: null, kind: "handoff", profile: "outpost", question: "log in" });
  assert.equal(a.sent[0].path, "/c/new?browser=outpost&control=1");
  assert.equal(a.sent[0].tag, "gate-gate_h");
  const b = delivery({ handoffPath, route: async () => ({ kind: "dispatch", run: "LOR-9", conversationId: "conv-1", headAnswerable: true }) });
  await b.deliver({ id: "gate_h2", runId: null, kind: "handoff", question: "log in" });
  assert.equal(b.sent[0].path, "/c/conv-1?task=LOR-9");
});

test("a handoff gate no open handoff names is retried while young, then closed as expired instead of failing every poll", async () => {
  const closed = [];
  let t = Date.parse("2026-10-21T10:00:00Z");
  const d = delivery({ handoffPath: () => null, expire: async (g, why) => closed.push([g.id, why]), now: () => t });
  const gate = { id: "gate_h3", runId: null, kind: "handoff", question: "log in", createdAt: "2026-10-21T10:00:00.000Z" };
  await assert.rejects(() => d.deliver(gate), /names no profile/, "its record may not name it yet");
  assert.deepEqual(closed, []);
  t += HANDOFF_LINK_GRACE_MS;
  const out = await d.deliver(gate);
  assert.deepEqual(closed, [["gate_h3", "the screen it hands over is not open"]]);
  assert.equal(d.sent.length, 0, "nothing is pushed for a screen nobody can take");
  assert.equal(out.expired, true);
  assert.equal(out.decisionId, "head", "recorded as delivered, so the next poll leaves it alone");
  const old = await d.deliver({ ...gate, id: "gate_h4", createdAt: undefined });
  assert.equal(old.expired, true, "a gate with no readable age is not retried forever either");
});

test("a push goes to the person the gate is for, and the result says who", async () => {
  const d = delivery({ route: async () => ({ kind: "service", run: null, conversationId: null, userId: "u-2" }) });
  const out = await d.deliver({ id: "gate_u", runId: null, kind: "gate", question: "Q?" });
  assert.equal(d.sent[0].__to, "u-2");
  assert.equal(out.userId, "u-2");
});

test("zero subscriptions, zero sent, or a throwing push is a failed delivery, and the message carries no address", async () => {
  for (const push of [
    async () => ({ sent: 0, failed: [], dropped: 0, reason: "no subscriptions recorded" }),
    async () => ({ sent: 0, failed: ["410 gone", "500 boom"], dropped: 1 }),
    async () => { throw new Error("network down"); },
  ]) {
    const d = delivery({ push });
    await assert.rejects(() => d.deliver({ id: "gate_4", runId: null, kind: "gate", question: "Q?" }), /no device took the push|push failed/);
  }
});

test("one device taking the push is a delivery even when another refused", async () => {
  const d = delivery({ push: async () => ({ sent: 1, failed: ["500 boom"], dropped: 0 }) });
  assert.equal((await d.deliver({ id: "gate_5", runId: null, kind: "gate", question: "Q?" })).delivered, true);
});

test("previewOf: markdown reduced, addresses and the arrow before them dropped, clipped for a notification", () => {
  assert.equal(previewOf("[handoff:outpost] log in to the portal -> http://100.64.0.5:6190/h/x/y"), "[handoff:outpost] log in to the portal");
  assert.ok(previewOf("x ".repeat(500)).length <= 220);
  assert.equal(previewOf(""), "");
  assert.equal(previewOf("May I click on stripe.com? It involves a refund.\n\nPage: https://dashboard.stripe.com\nCall: click {}"), "May I click on stripe.com? It involves a refund.", "the details below the lead stay on the page");
});

// --- LOR-598: which gates the head's own panel can answer ---------

const HANDOFF_Q = "I need you in the browser (x): log in\n\nhttp://100.64.0.5:6190/h/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10/AbCdEfGhIjKlMnOpQrStUv\n\nPress done.";

test("routing: a plain gate with options on a dispatch run is head-answerable; a handoff too; a password and an option-less gate are not", async () => {
  const route = routing({ runs: [{ identifier: "LOR-9", waitingOn: null }], chat: { "LOR-9": "conv-1" } });
  const row = (g) => route(gate("t7", { runId: "LOR-9", ...g }));
  assert.equal((await row({ question: "Ship?", options: ["ship", "hold"] })).headAnswerable, true);
  assert.equal((await row({ kind: "handoff", question: HANDOFF_Q, options: ["I'm done"] })).headAnswerable, true);
  assert.equal((await row({ kind: "password", question: "A password", options: ["x"] })).headAnswerable, false);
  assert.equal((await row({ question: "Free text?", options: [] })).headAnswerable, false, "nothing to tap and no question on the run to answer in words");
  // LOR-1117: a plan and an agent's own question have no options to tap: the panel draws what the gate carries.
  assert.equal((await row({ kind: "plan", question: "A coding agent has a plan ready: split-the-parser.", options: [] })).headAnswerable, true);
  assert.equal((await row({ kind: "ask", question: "A coding agent asks: which store?", options: [] })).headAnswerable, true);
});

test("routing: a choice or a question in words of a run with no conversation is the question card's, not the panel's (LOR-1196)", async () => {
  const runs = [{ identifier: "task-cli", waitingOn: { kind: "question" } }, { identifier: "LOR-9", waitingOn: { kind: "question" } }];
  const route = routing({ runs, chat: { "LOR-9": "conv-1" } });
  for (const g of [{ question: "Ship?", options: ["ship", "hold"] }, { question: "Which key?", options: [] }]) {
    assert.equal((await route(gate("t8", { runId: "task-cli", ...g }))).headAnswerable, false, JSON.stringify(g));
    assert.equal((await route(gate("t8", { runId: "LOR-9", ...g }))).headAnswerable, true, JSON.stringify(g));
  }
  // What only the panel can draw stays the panel's, wherever the run reports.
  assert.equal((await route(gate("t9", { runId: "task-cli", kind: "plan", options: [] }))).headAnswerable, true);
  assert.equal((await route(gate("t9", { runId: "task-cli", kind: "handoff", options: ["done"] }))).headAnswerable, true);
});

test("a gate of a run with no conversation is pushed to the question card, which is where the head lists it (LOR-1196)", async () => {
  const route = routing({ runs: [{ identifier: "task-cli", waitingOn: { kind: "question" } }] });
  const d = delivery({ route });
  const out = await d.deliver(gate("k1", { runId: "task-cli", question: "Which key should I use?", options: [] }));
  assert.equal(d.sent[0].path, "/c/new?ask=gate_k1");
  assert.equal(d.sent[0].tag, "gate-gate_k1");
  assert.equal(out.tag, "gate-gate_k1");
});

test("routing: an option-less gate is head-answerable when the run holds a question the head answers in words", async () => {
  const route = routing({ runs: [{ identifier: "LOR-9", waitingOn: { kind: "question" } }], chat: { "LOR-9": "conv-1" } });
  assert.equal((await route(gate("t7", { runId: "LOR-9", question: "Free text?" }))).headAnswerable, true);
});

test("routing: a gate the run recorded is that run's even when the gate itself names no run", async () => {
  const route = routing({ runs: [{ identifier: "LOR-9", waitingOn: { kind: "handoff", gate: { id: "gate_handoff" } } }], chat: { "LOR-9": "conv-1" } });
  const out = await route({ id: "gate_handoff", runId: null, kind: "handoff", question: HANDOFF_Q, options: ["done"] });
  assert.equal(out.kind, "dispatch");
  assert.equal(out.run, "LOR-9");
  assert.equal(out.conversationId, "conv-1");
  assert.equal(out.headAnswerable, true);
});

test("a silent gate (a screen the person took from the panel) is recorded as delivered and pushes nothing", async () => {
  const d = delivery({ route: async () => ({ kind: "service", run: null, conversationId: null }), handoffPath: () => "/c/new?browser=outpost&control=1" });
  const out = await d.deliver({ id: "gate_s", runId: null, kind: "handoff", silent: true, profile: "outpost", question: "log in" });
  assert.equal(d.sent.length, 0, "no push to any device");
  assert.equal(out.delivered, true);
  assert.equal(out.decisionId, "head");
  assert.equal(out.silent, true);
  assert.equal("tag" in out, false, "there is no notification to close later");
});
