import { test } from "node:test";
import assert from "node:assert/strict";
import { voiceSharing } from "./voice-sharing.mjs";

const tenant = () => ({
  access: { owner: "owner@example.com", member: { grants: [], voices: ["chat"], connectors: ["*"] } },
  roles: [
    { name: "root", admin: true, members: ["boss@example.com"], grants: [], voices: ["*"], connectors: ["*"] },
    { name: "sales", admin: false, members: ["sam@example.com"], grants: [], voices: ["support"], connectors: ["*"] },
    { name: "ops", admin: false, members: ["olga@example.com"], grants: [], voices: [], connectors: ["*"] },
  ],
});
const shared = (body) => body.updated.map((p) => p.id).sort();
const takenBack = (body) => body.removed.map((p) => p.id).sort();

// A viewer reads the whole agent, prompt and tools: a role that does not hold a voice must not see it (2026-10-20, a
// share for every role let a member read the client voices' prompts).
test("on a multi-user installation a voice is shared with exactly the roles that hold it, and taken back from the rest", () => {
  const chat = voiceSharing(tenant(), "chat");
  assert.deepEqual(shared(chat), ["ADMIN", "USER", "ops"], "the member role holds chat, ops holds every voice (an empty list)");
  assert.deepEqual(takenBack(chat), ["sales"]);
  const support = voiceSharing(tenant(), "support");
  assert.deepEqual(shared(support), ["ADMIN", "ops", "sales"]);
  assert.deepEqual(takenBack(support), ["USER"]);
  const client = voiceSharing(tenant(), "client-x");
  assert.deepEqual(shared(client), ["ADMIN", "ops"]);
  assert.deepEqual(takenBack(client), ["USER", "sales"]);
  assert.ok([chat, support, client].every((b) => b.public === false && b.updated.every((p) => p.type === "role" && p.accessRoleId === "agent_viewer")));
  assert.ok(!JSON.stringify(chat).includes("root"), "the admin role is the head's ADMIN, never its own name");
});

// LOR-1122: a voice of one person is shared with that person's head user and with no role, ADMIN included.
test("a voice with an owner is shared with its owner's user alone and taken back from every role and from any other user", () => {
  const owned = { ...tenant(), voices: [{ id: "mine", owner: "boss@example.com" }] };
  const body = voiceSharing(owned, "mine", { ownerUserId: "u1", staleUsers: ["u1", "u2"] });
  assert.deepEqual(body.updated, [{ type: "user", id: "u1", accessRoleId: "agent_viewer" }]);
  assert.deepEqual(takenBack({ removed: body.removed.filter((p) => p.type === "role") }), ["ADMIN", "USER", "ops", "sales"].sort());
  assert.deepEqual(body.removed.filter((p) => p.type === "user"), [{ type: "user", id: "u2" }]);
  assert.deepEqual(voiceSharing(owned, "mine").updated, [], "with no user to name it is shared with nobody");
  assert.ok(shared(voiceSharing(owned, "other")).includes("ADMIN"), "a shared voice is as before");
});

// The head lets a voice spawn a subagent only for a user with VIEW on the subagent's agent (`hasSubagentViewAccess`), so what is shared is the gate: with two
// administrators, the agent of the first one's voice is shared with that one's user and with no role the second administrator holds.
test("another administrator has no way to the agent of an owned voice, so cannot spawn it as a subagent either (LOR-1122)", () => {
  const two = { ...tenant(), roles: [{ name: "root", admin: true, members: ["alpha@example.com", "beta@example.com"], grants: [], voices: ["*"], connectors: ["*"] }], voices: [{ id: "mine", owner: "alpha@example.com" }] };
  const body = voiceSharing(two, "mine", { ownerUserId: "u-alpha" });
  assert.deepEqual(body.updated, [{ type: "user", id: "u-alpha", accessRoleId: "agent_viewer" }]);
  assert.ok(body.removed.some((p) => p.type === "role" && p.id === "ADMIN"));
  assert.ok(!body.updated.some((p) => p.id === "u-beta"));
});
