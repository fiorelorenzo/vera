import assert from "node:assert/strict";
import { test } from "node:test";
import { createHeadAsks } from "./head-ask-route.mjs";

const tenant = { access: { owner: "ada@example.com", ownerUserId: "u-ada" } };
const member = { userId: "u-bo", email: "bo@example.com" };
const gate = (id, userId, form) => ({ id, kind: "gate", status: "pending", question: id, options: ["Yes", "No"], userId, createdAt: "2026-01-01T00:00:00Z", ...(form ? { form } : {}) });

test("a member without settings.write lists and answers their own Vera Code questions, and no other gate", async () => {
  const gates = [gate("code", "u-bo", { code: true }), gate("finding", "u-bo", { source: "finding", requestedSchema: { type: "object", properties: { answer: { type: "string", enum: ["Yes", "No"] } } } }), gate("plain", "u-bo"), gate("theirs", "u-cara", { code: true })];
  const resolved = [];
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, getGate: async (id) => gates.find((each) => each.id === id), resolveGate: async (id) => void resolved.push(id), state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const { body } = await asks.list(member, { password: false, gate: false });
  assert.deepEqual(body.asks.map((ask) => ask.id).sort(), ["code", "finding"]);
  const answer = (gateId) => asks.answerGate({ gateId, optionIndex: 0 }, member, { machineOnly: true });
  assert.equal((await answer("code")).status, 200);
  assert.equal((await answer("plain")).status, 404);
  assert.equal((await answer("theirs")).status, 404);
  assert.deepEqual(resolved, ["code"]);
});

test("the list says which questions are Vera Code's, also one from before they said what they are about", async () => {
  const gates = [gate("older", "u-bo", { code: true }), gate("finding", "u-bo", { source: "finding" }), gate("machine", "u-bo", { ask: { name: "laptop" } }), gate("plain", "u-bo")];
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const listed = Object.fromEntries((await asks.list(member)).body.asks.map((ask) => [ask.id, ask.code]));
  assert.deepEqual(listed, { older: true, finding: true, machine: undefined, plain: undefined });
});

test("a question of Vera Code carries what it is about, another asker's stays as it was, and a correction without words leaves it open", async () => {
  const answers = [{ value: "Merge", label: "Merge" }, { value: "Ask for a correction", label: "Ask for a correction", text: { name: "text", label: "What should change?", required: true, maxLength: 2000 } }];
  const about = { v: 1, kind: "merge", title: "Keep the chosen model", facts: [], links: [{ type: "change", url: "https://github.com/acme/app/pull/7" }], answers };
  const requestedSchema = { type: "object", properties: { answer: { type: "string", enum: ["Merge", "Ask for a correction"] }, text: { type: "string", maxLength: 2000, default: "" } }, required: ["answer"] };
  const gates = [
    { ...gate("code", "u-bo", { code: true, about, requestedSchema }), options: ["Merge", "Ask for a correction"] },
    gate("plain", "u-bo"),
    gate("future", "u-bo", { code: true, about: { ...about, v: 2 } }),
  ];
  const resolved = [];
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, getGate: async (id) => gates.find((each) => each.id === id), resolveGate: async (...args) => void resolved.push(args), state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const listed = Object.fromEntries((await asks.list(member)).body.asks.map((ask) => [ask.id, ask]));
  assert.deepEqual(listed.code.about, about);
  assert.deepEqual(Object.keys(listed.plain), ["id", "kind", "status", "question", "options", "profile", "requestedSchema", "createdAt"]);
  assert.equal(listed.future.about, undefined);
  const answer = (content) => asks.answerGate({ gateId: "code", action: "accept", content }, member);
  assert.equal((await asks.answerGate({ gateId: "code", optionIndex: 1 }, member)).status, 400);
  assert.equal((await answer({ answer: "Ask for a correction", text: "  " })).status, 400);
  // Words typed, then the yes tapped: they are not dropped with it.
  assert.equal((await answer({ answer: "Merge", text: "rename it first" })).status, 400);
  assert.deepEqual(resolved, []);
  assert.equal((await answer({ answer: "Ask for a correction", text: "Keep the old default" })).status, 200);
  assert.deepEqual(resolved[0][2].content, { answer: "Ask for a correction", text: "Keep the old default" });
});

test("an answer to a question of Vera Code says what was answered for the ledger, without typed words; another question's says nothing", async () => {
  const about = { v: 1, kind: "choice", title: "Keep the chosen model", summary: "Which name?", card: "DEMO-7", facts: [], links: [], answers: [] };
  const open = (id, form) => ({ ...gate(id, "u-bo", form), options: [] });
  const gates = [
    { ...gate("merge", "u-bo", { code: true, about: { ...about, kind: "merge", answers: [{ value: "Yes", label: "Merge it" }, { value: "No", label: "Not now" }] } }) },
    open("choice", { code: true, about }),
    gate("plain", "u-bo"),
  ];
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, getGate: async (id) => gates.find((each) => each.id === id), resolveGate: async () => {}, state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const answer = async (gateId, content) => (await asks.answerGate({ gateId, action: "accept", content }, member)).body.asked;
  assert.deepEqual(await answer("merge", { answer: "Yes" }), { title: "Keep the chosen model", card: "DEMO-7", answer: "Merge it" });
  assert.deepEqual(await answer("choice", { answer: "the second name" }), { title: "Keep the chosen model", card: "DEMO-7" });
  assert.equal(await answer("plain", { answer: "Yes" }), undefined);
});

test("a retry of an answer that landed says again what was answered, and one taken back by its asker reads as cancelled", async () => {
  const about = { v: 1, kind: "merge", title: "Keep the chosen model", card: "DEMO-7", facts: [], links: [], answers: [{ value: "Yes", label: "Merge it" }, { value: "No", label: "Not now" }] };
  const landed = gate("merge", "u-bo", { code: true, about });
  const taken = { ...gate("stopped", "u-bo", { code: true, about }), status: "resolved", resolution: "The run was stopped.", closed: "withdrawn", resolvedAt: new Date().toISOString() };
  const gates = [landed, taken];
  const resolveGate = async (_id, resolution, answer) => void Object.assign(landed, { status: "resolved", resolution, answer, resolvedAt: new Date().toISOString() });
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, getGate: async (id) => gates.find((each) => each.id === id), resolveGate, state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const send = () => asks.answerGate({ gateId: "merge", action: "accept", content: { answer: "Yes" }, idempotencyKey: "tap-1" }, member);
  const first = (await send()).body;
  const again = (await send()).body;
  assert.equal(again.replay, true);
  assert.deepEqual(again.asked, first.asked);
  assert.deepEqual(again.asked, { title: "Keep the chosen model", card: "DEMO-7", answer: "Merge it" });
  const listed = (await asks.list(member)).body.asks;
  assert.equal(listed.find((ask) => ask.id === "stopped").status, "cancelled");
});

test("a long question of a run is listed whole, its context included", async () => {
  const question = `APP-1: ${"q".repeat(8000)}\n\n${"c".repeat(8000)}`;
  const gates = [{ ...gate("long", "u-bo", { code: true }), question }];
  const asks = createHeadAsks({ tenant: () => tenant, secrets: { list: () => [] }, listGates: async () => gates, state: { postedGates: {} }, claims: new Set(), save: () => {} });
  const { body } = await asks.list(member, { password: false, gate: false });
  assert.equal(body.asks[0].question, question);
});
