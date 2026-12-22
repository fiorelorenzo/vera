// What a delivery pushes for a pending gate: a path of the app, never a link.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGateDelivery, HANDOFF_LINK_GRACE_MS, previewOf } from "./gate-delivery.mjs";

const gate = (id, over = {}) => ({ id: `gate_${id}`, runId: null, kind: "gate", question: "Q?", options: [], ...over });

function delivery({ push, askOf, handoffPath, expire, browserPanel, now } = {}) {
  const sent = [];
  const deliver = createGateDelivery({
    push: push ?? (async (p, opts) => { sent.push(opts ? { ...p, __to: opts.userId } : p); return { sent: 2, failed: [], dropped: 0 }; }),
    from: () => "Aria",
    ...(askOf ? { askOf } : {}),
    ...(expire ? { expire } : {}),
    ...(browserPanel ? { browserPanel } : {}),
    ...(handoffPath ? { handoffPath } : {}),
    ...(now ? { now } : {}),
  });
  return { deliver, sent };
}

test("a delivery pushes the plain question and a path of the app (the question card), the tag; no address anywhere", async () => {
  const d = delivery();
  const out = await d.deliver({ id: "gate_1", runId: null, kind: "gate", question: "**Approve** the payout? -> http://100.64.0.5:6190/h/0123456789abcdef0123456789abcdef0123/SECRETSECRETSECRETSECRET1" });
  assert.equal(out.delivered, true);
  assert.equal(out.decisionId, "head");
  assert.equal(d.sent.length, 1);
  const p = d.sent[0];
  assert.deepEqual(p, { from: "Aria", text: "Approve the payout?", path: "/c/new?ask=gate_1", tag: "gate-gate_1" });
  assert.equal(out.tag, p.tag, "the caller gets the tag it must close later");
  assert.equal("url" in p, false);
  assert.ok(!JSON.stringify([p, out]).includes("SECRETSECRET"), "nothing of the question's address travels");
});

test("a password request opens the browser panel on its profile and the request", async () => {
  const d = delivery({ askOf: (g) => (g.id === "gate_p" ? { profile: "outpost" } : null) });
  const out = await d.deliver({ id: "gate_p", runId: null, kind: "password", question: "A password for outpost" });
  assert.equal(d.sent[0].path, "/c/new?browser=outpost&ask=gate_p");
  assert.equal(d.sent[0].tag, "gate-gate_p");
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

test("a screen handoff opens what handoffPath says", async () => {
  const handoffPath = (g) => (g.profile ? `/c/new?browser=${g.profile}&control=1` : null);
  const a = delivery({ handoffPath });
  await a.deliver({ id: "gate_h", runId: null, kind: "handoff", profile: "outpost", question: "log in" });
  assert.equal(a.sent[0].path, "/c/new?browser=outpost&control=1");
  assert.equal(a.sent[0].tag, "gate-gate_h");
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
  const d = delivery();
  const out = await d.deliver({ id: "gate_u", runId: null, userId: "u-2", kind: "gate", question: "Q?" });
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

test("a silent gate (a screen the person took from the panel) is recorded as delivered and pushes nothing", async () => {
  const d = delivery({ handoffPath: () => "/c/new?browser=outpost&control=1" });
  const out = await d.deliver({ id: "gate_s", runId: null, kind: "handoff", silent: true, profile: "outpost", question: "log in" });
  assert.equal(d.sent.length, 0, "no push to any device");
  assert.equal(out.delivered, true);
  assert.equal(out.decisionId, "head");
  assert.equal(out.silent, true);
  assert.equal("tag" in out, false, "there is no notification to close later");
});

test("a connected machine's question opens with the machine's name in the push", async () => {
  const sent = [];
  const deliver = createGateDelivery({ push: async (payload) => (sent.push(payload), { sent: 1 }), from: () => "Vera" });
  await deliver({ id: "gate-1", kind: "gate", question: "Ship it?", form: { ask: { machine: "laptop", name: "Work laptop" } } });
  assert.equal(sent[0].text, "From Work laptop: Ship it?");
});
