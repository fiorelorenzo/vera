// LOR-598: the head resolves a worker's gate. What the route must refuse, and that an answer lands once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHeadGateRoute, createHeadGateLink, createHeadGateForm, createHeadGateAnswer } from "./head-gate-route.mjs";
import { askResolution, parseAskResolution, parsePlanResolution, planResolution } from "@assistant/core/gate-form.mjs";
import { IDENTITY_HEADER, signIdentity } from "@assistant/core/identity.mjs";
import { writeTenant } from "../dispatch-mcp/multi-user.fixture.mjs";
import { startListeningServer } from "../core/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function setup({ handoff = { id: "h1", profile: "outpost" }, gate = { id: "gate_1", kind: "gate", options: ["ship", "hold"], resolvedAt: null }, live = { status: "pending", question: "Ship?", options: ["ship", "hold"] } } = {}) {
  const calls = { resolved: [], settled: [], saved: 0, lookups: 0, handoffLookups: [] };
  const state = { postedGates: {} };
  const deps = {
    runGate: (identifier) => (identifier === "LOR-9" ? gate : null),
    lookupGate: async () => { calls.lookups += 1; return live; },
    handoffOfGate: (gateId) => { calls.handoffLookups.push(gateId); return handoff; },
    resolveGate: async (gateId, resolution) => { calls.resolved.push({ gateId, resolution }); },
    settle: (identifier, gateId, opts) => { calls.settled.push({ identifier, gateId, ...opts }); return true; },
    state,
    claims: new Set(),
    save: () => { calls.saved += 1; },
  };
  return { route: createHeadGateRoute(deps), link: createHeadGateLink(deps), calls, state, deps };
}
const ask = (over = {}) => ({ identifier: "LOR-9", gateId: "gate_1", optionIndex: 0, idempotencyKey: "tap-0001-aaaa", ...over });

test("resolves with the option the live gate offers at that position, then settles the run's record", async () => {
  const { route, calls, state } = setup();
  const out = await route(ask({ optionIndex: 1 }));

  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.deepEqual(calls.resolved, [{ gateId: "gate_1", resolution: "hold" }]);
  assert.deepEqual(calls.settled, [{ identifier: "LOR-9", gateId: "gate_1", by: "user" }]);
  assert.equal(state.postedGates.gate_1.resolvedBy, "head");
  assert.ok(state.postedGates.gate_1.resolvedAt);
  assert.ok(calls.saved >= 1);
});

test("a retry with the same key is the same answer; another key is refused as answered; nothing resolves twice", async () => {
  const { route, calls } = setup();
  await route(ask());
  const retry = await route(ask());
  const other = await route(ask({ idempotencyKey: "tap-0002-bbbb", optionIndex: 1 }));

  assert.deepEqual([retry.status, retry.body.replay], [200, true]);
  assert.deepEqual([other.status, other.body.code], [409, "answered"]);
  assert.equal(calls.resolved.length, 1);
});

test("two taps at once resolve once (the decision page's claim set)", async () => {
  const { route, calls } = setup();
  const [a, b] = await Promise.all([route(ask({ idempotencyKey: "tap-0003-aaaa" })), route(ask({ idempotencyKey: "tap-0003-bbbb" }))]);
  assert.equal(calls.resolved.length, 1);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
});

test("a gate already answered where else (the decision page) is refused and settled on the run", async () => {
  const { route, calls } = setup({ live: { status: "resolved", question: "Ship?", options: ["ship", "hold"] } });
  const out = await route(ask());
  assert.deepEqual([out.status, out.body.code], [409, "answered"]);
  assert.equal(calls.resolved.length, 0);
  assert.deepEqual(calls.settled, [{ identifier: "LOR-9", gateId: "gate_1", by: "gone" }]);
});

test("another answer won the race: the tap is told answered, no receipt is kept, and a retry with its key is not a replay", async () => {
  const { route, calls, state, deps } = setup();
  deps.resolveGate = async () => { throw Object.assign(new Error("gate gate_1 is already resolved"), { code: "ALREADY_RESOLVED" }); };
  const rt = createHeadGateRoute(deps);
  const first = await rt(ask());
  assert.deepEqual([first.status, first.body.code], [409, "answered"]);
  assert.equal(state.postedGates.gate_1.resolvedKey, undefined, "no receipt for an answer that did not land");
  assert.equal(state.postedGates.gate_1.resolvedBy, undefined);
  assert.deepEqual(calls.settled, [{ identifier: "LOR-9", gateId: "gate_1", by: "gone" }], "settled as answered elsewhere, never 'by user'");
  const retry = await rt(ask());
  assert.deepEqual([retry.status, retry.body.code], [409, "answered"]);
  assert.equal(retry.body.replay, undefined);
  assert.ok(!calls.settled.some((s) => s.by === "user"));
  void route;
});

test("the run and the gate must be each other's", async () => {
  const { route, calls } = setup();
  assert.equal((await route(ask({ gateId: "gate_other" }))).status, 404);
  assert.equal((await route(ask({ identifier: "LOR-1" }))).status, 404);
  assert.equal(calls.resolved.length, 0);
});

test("only a choice or a handoff is resolvable; a password is not", async () => {
  const pw = setup({ gate: { id: "gate_1", kind: "password", options: null } });
  assert.deepEqual([(await pw.route(ask())).status, (await pw.route(ask())).body.code], [409, "not-resolvable"]);
  const hand = setup({ gate: { id: "gate_1", kind: "handoff", options: ["I'm done"] }, live: { status: "pending", question: "x", options: ["I'm done"] } });
  assert.equal((await hand.route(ask())).status, 200);
  assert.equal(hand.calls.resolved[0].resolution, "I'm done");
});

test("free text and out-of-range positions are refused", async () => {
  const { route, calls } = setup();
  for (const bad of [{ optionIndex: undefined, answer: "yes" }, { optionIndex: 2 }, { optionIndex: -1 }, { optionIndex: 0.5 }, { optionIndex: "0" }, { idempotencyKey: "a b" }, { identifier: "../x" }, { gateId: "g/../h" }]) {
    const out = await route(ask(bad));
    assert.equal(out.status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.resolved.length, 0);
});

test("a gate that left the store is gone, not answered", async () => {
  const { route } = setup({ live: null });
  assert.deepEqual([(await route(ask())).status, (await route(ask())).body.code], [404, "gone"]);
});

test("the link route names the profile of the open handoff the gate belongs to (no address), and refuses a plain gate", async () => {
  const hand = setup({ gate: { id: "gate_1", kind: "handoff" }, live: { status: "pending", question: "Come help", options: ["done"] } });
  const out = await hand.link({ identifier: "LOR-9", gateId: "gate_1" });
  assert.deepEqual([out.status, out.body], [200, { ok: true, profile: "outpost" }]);
  assert.deepEqual(hand.calls.handoffLookups, ["gate_1"]);

  const plain = setup();
  assert.equal((await plain.link({ identifier: "LOR-9", gateId: "gate_1" })).body.code, "not-resolvable");
  const settled = setup({ gate: { id: "gate_1", kind: "handoff", resolvedAt: "x" } });
  assert.equal((await settled.link({ identifier: "LOR-9", gateId: "gate_1" })).status, 404);
  const answered = setup({ gate: { id: "gate_1", kind: "handoff" }, live: { status: "resolved", question: "x", options: [] } });
  assert.deepEqual([(await answered.link({ identifier: "LOR-9", gateId: "gate_1" })).status, (await answered.link({ identifier: "LOR-9", gateId: "gate_1" })).body.code], [409, "answered"]);
  const none = setup({ gate: { id: "gate_1", kind: "handoff" }, live: { status: "pending", question: "x", options: [] }, handoff: null });
  assert.deepEqual([(await none.link({ identifier: "LOR-9", gateId: "gate_1" })).status, (await none.link({ identifier: "LOR-9", gateId: "gate_1" })).body.code], [404, "no-screen"]);
});

// --- LOR-1117: the agent's plan and its own question ---

const FORM_HTML = '<form><fieldset><legend>Store</legend><label><input type="radio" name="store" value="sqlite"> SQLite</label><label><input type="radio" name="store" value="redis"> Redis</label></fieldset></form>';
function planSetup({ kind = "plan", form = kind === "plan" ? { title: "split-the-parser", plan: "# Plan\n\n1. tokenizer" } : { html: FORM_HTML }, held = { id: "gate_1", kind, options: [], resolvedAt: null }, status = "pending" } = {}) {
  const calls = { resolved: [], settled: [], saved: 0 };
  const state = { postedGates: {} };
  const deps = {
    runGate: (identifier) => (identifier === "LOR-9" ? held : null),
    lookupGate: async () => ({ status, kind, question: "A coding agent has something for you.", options: [], form }),
    resolveGate: async (gateId, resolution) => { calls.resolved.push({ gateId, resolution }); },
    settle: (identifier, gateId, opts) => { calls.settled.push({ identifier, gateId, ...opts }); return true; },
    state,
    claims: new Set(),
    save: () => { calls.saved += 1; },
  };
  return { form: createHeadGateForm(deps), answer: createHeadGateAnswer(deps), calls, state, deps };
}
const give = (answer, over = {}) => ({ identifier: "LOR-9", gateId: "gate_1", answer, idempotencyKey: "tap-0101-aaaa", ...over });

test("the panel reads a plan or a form from the gate itself, only while it is pending and only for the run that holds it", async () => {
  const plan = planSetup();
  const shown = await plan.form({ identifier: "LOR-9", gateId: "gate_1" });
  assert.deepEqual([shown.status, shown.body.kind, shown.body.form.title], [200, "plan", "split-the-parser"]);
  assert.equal((await planSetup({ kind: "ask" }).form({ identifier: "LOR-9", gateId: "gate_1" })).body.form.html, FORM_HTML);
  assert.equal((await plan.form({ identifier: "LOR-1", gateId: "gate_1" })).status, 404, "the run and the gate are each other's");
  assert.equal((await plan.form({ identifier: "LOR-9", gateId: "gate_other" })).status, 404);
  assert.equal((await planSetup({ status: "resolved" }).form({ identifier: "LOR-9", gateId: "gate_1" })).body.code, "answered");
  assert.equal((await planSetup({ held: { id: "gate_1", kind: "gate", options: ["a"] } }).form({ identifier: "LOR-9", gateId: "gate_1" })).body.code, "not-resolvable");
  assert.equal((await planSetup({ form: null }).form({ identifier: "LOR-9", gateId: "gate_1" })).body.code, "no-form");
  assert.equal((await plan.form({ identifier: "../x", gateId: "gate_1" })).status, 400);
});

test("a plan is approved or refined from the panel: the gate is resolved with the shape the supervisor reads, the run's record is settled, once", async () => {
  const approve = planSetup();
  const out = await approve.answer(give({ action: "approve" }));
  assert.deepEqual([out.status, out.body.ok], [200, true]);
  assert.deepEqual(parsePlanResolution(approve.calls.resolved[0].resolution), { action: "approve" });
  assert.deepEqual(approve.calls.settled, [{ identifier: "LOR-9", gateId: "gate_1", by: "user" }]);
  assert.equal(approve.state.postedGates.gate_1.resolvedBy, "head");
  const retry = await approve.answer(give({ action: "approve" }));
  assert.deepEqual([retry.status, retry.body.replay], [200, true]);
  const other = await approve.answer(give({ action: "refine", feedback: "tests first" }, { idempotencyKey: "tap-0102-bbbb" }));
  assert.deepEqual([other.status, other.body.code], [409, "answered"]);
  assert.equal(approve.calls.resolved.length, 1);

  const refine = planSetup();
  await refine.answer(give({ action: "refine", feedback: "  tests first  " }));
  assert.deepEqual(parsePlanResolution(refine.calls.resolved[0].resolution), { action: "refine", feedback: "tests first" });
});

test("a form is answered with its values or dismissed, and nothing else is taken as an answer", async () => {
  const form = planSetup({ kind: "ask" });
  const out = await form.answer(give({ data: { store: "redis", n: 3, many: ["a", "b"] } }));
  assert.equal(out.status, 200);
  assert.deepEqual(parseAskResolution(form.calls.resolved[0].resolution), { data: { store: "redis", n: 3, many: ["a", "b"] } });
  const dismiss = planSetup({ kind: "ask" });
  await dismiss.answer(give({ cancel: true }));
  assert.equal(parseAskResolution(dismiss.calls.resolved[0].resolution).cancelled, true);

  for (const [setup, bad] of [[planSetup(), { action: "yes" }], [planSetup(), { action: "refine", feedback: "  " }], [planSetup(), { data: { store: "x" } }], [planSetup({ kind: "ask" }), { action: "approve" }], [planSetup({ kind: "ask" }), { data: { a: { b: 1 } } }], [planSetup({ kind: "ask" }), { data: [] }]]) {
    const refused = await setup.answer(give(bad));
    assert.equal(refused.status, 400, JSON.stringify(bad));
    assert.equal(setup.calls.resolved.length, 0);
  }
  assert.equal((await planSetup().answer({ identifier: "LOR-9", gateId: "gate_1", answer: "approve" })).status, 400, "an answer is an object");
  assert.equal((await planSetup().answer(give({ action: "approve" }, { idempotencyKey: "a b" }))).status, 400);
});

test("a plan or a form is answered for the run that holds it and only while it is pending; a choice gate is not answered this way", async () => {
  assert.equal((await planSetup().answer(give({ action: "approve" }, { identifier: "LOR-1" }))).status, 404);
  assert.equal((await planSetup().answer(give({ action: "approve" }, { gateId: "gate_other" }))).status, 404);
  const answered = planSetup({ status: "resolved" });
  assert.deepEqual([(await answered.answer(give({ action: "approve" }))).body.code, answered.calls.settled[0].by], ["answered", "gone"]);
  const choice = planSetup({ held: { id: "gate_1", kind: "gate", options: ["a"] } });
  assert.equal((await choice.answer(give({ action: "approve" }))).body.code, "not-resolvable");
  assert.equal(choice.calls.resolved.length, 0);
  // the store's gate must be the same kind as the record's
  const mismatch = planSetup();
  mismatch.deps.lookupGate = async () => ({ status: "pending", kind: "ask", form: { html: FORM_HTML } });
  assert.equal((await createHeadGateAnswer(mismatch.deps)(give({ action: "approve" }))).body.code, "not-resolvable");
});

test("two taps at once on a plan resolve it once, and another process's answer winning the race is told answered, never approved", async () => {
  const both = planSetup();
  const [a, b] = await Promise.all([both.answer(give({ action: "approve" }, { idempotencyKey: "tap-0103-aaaa" })), both.answer(give({ action: "refine", feedback: "no" }, { idempotencyKey: "tap-0103-bbbb" }))]);
  assert.equal(both.calls.resolved.length, 1);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const raced = planSetup();
  raced.deps.resolveGate = async () => { throw Object.assign(new Error("already"), { code: "ALREADY_RESOLVED" }); };
  const lost = await createHeadGateAnswer(raced.deps)(give({ action: "approve" }));
  assert.deepEqual([lost.status, lost.body.code], [409, "answered"]);
  assert.equal(raced.state.postedGates.gate_1.resolvedKey, undefined);
  assert.ok(!raced.calls.settled.some((s) => s.by === "user"));
  void askResolution; void planResolution;
});

// --- over HTTP: the key and the switch ----------------------------------------------------------


test("/head/gate answers nobody without the key, and a keyed request is answered by the route itself (no switch)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "head-gate-srv-"));
  const keyFile = join(home, "browser-gate.key");
  const idKeyFile = join(home, "identity.key");
  const ID_KEY = "i".repeat(64);
  writeFileSync(idKeyFile, `${ID_KEY}\n`, { mode: 0o600 });
  writeTenant(join(home, "tenant"));
  const { child, base } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { HOME: home, BROWSER_GATE_KEY_FILE: keyFile, BROWSER_DECISION_LOG: join(home, "d.jsonl"), ASSISTANT_TENANT_DIR: join(home, "tenant"), ASSISTANT_IDENTITY_KEY_FILE: idKeyFile } });
  t.after(() => { child.kill("SIGTERM"); rmSync(home, { recursive: true, force: true }); });
  const KEY = "e".repeat(64);
  const post = async (path, { key, headers } = {}) => {
    const identity = signIdentity({ uid: "u-owner", email: "owner@example.com", aud: "escalation" }, ID_KEY);
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", [IDENTITY_HEADER]: identity, ...(key ? { "x-browser-gate-key": key } : {}), ...headers }, body: JSON.stringify(ask()) });
    return { status: res.status, body: await res.json() };
  };

  for (const path of ["/head/gate", "/head/gate/link"]) {
    assert.equal((await post(path, { key: KEY })).status, 503, `${path} with no key file`);
  }
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  for (const path of ["/head/gate", "/head/gate/link"]) {
    assert.equal((await post(path)).status, 403, `${path} without the key`);
    assert.equal((await post(path, { key: "f".repeat(64) })).status, 403, `${path} with another key`);
    assert.equal((await post(path, { key: KEY, headers: { origin: "http://evil.example" } })).status, 403, `${path} from a page`);
    const keyed = await post(path, { key: KEY });
    assert.deepEqual([keyed.status, keyed.body.code], [404, "no-gate"], `${path} with the key reaches the route itself: this run holds no such gate`);
  }
});

// --- review round: the screen is never an address, and a lost answer -------------------------

test("the answer never carries an address: the profile comes from the service's own handoff record, never from the gate's question", async () => {
  const evil = "https://evil.example/h/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10/AbCdEfGhIjKlMnOpQrStUv";
  const hand = setup({ gate: { id: "gate_1", kind: "handoff" }, live: { status: "pending", question: `I need you (x): ${evil}`, options: ["done"] }, handoff: { id: "h1", profile: "outpost" } });
  const out = await hand.link({ identifier: "LOR-9", gateId: "gate_1" });
  assert.deepEqual(out.body, { ok: true, profile: "outpost" });
  assert.doesNotMatch(JSON.stringify(out.body), /evil|https?:/);
});

test("a password gate and a plain gate open no screen", async () => {
  const pw = setup({ gate: { id: "gate_1", kind: "password" }, live: { status: "pending", question: "x", options: [] } });
  assert.equal((await pw.link({ identifier: "LOR-9", gateId: "gate_1" })).body.code, "not-resolvable");
  assert.deepEqual(pw.calls.handoffLookups, []);
});

test("a resolve that throws leaves no receipt: the retry judges the live gate, and a taken one is 'answered', never a replay", async () => {
  const live = { status: "pending", question: "Ship?", options: ["ship", "hold"] };
  const ctx = setup({ live });
  let first = true;
  ctx.deps.resolveGate = async () => {
    if (first) { first = false; live.status = "resolved"; throw new Error("store unreachable"); }
  };
  const route = createHeadGateRoute(ctx.deps);
  await assert.rejects(() => route(ask()), /store unreachable/);
  assert.equal(ctx.state.postedGates.gate_1.resolvedKey, undefined);
  const retry = await route(ask());
  assert.deepEqual([retry.status, retry.body.code], [409, "answered"]);
});
