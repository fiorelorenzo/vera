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
