// LOR-637: a browser question belongs to the user it was asked of. Two users, one installation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { classifyAction } = await import("./browser-gate.mjs");
const { createBrowserGateRoute } = await import("./browser-gate-route.mjs");
const { createDecisionLog } = await import("./decision-log.mjs");

const A = { userId: "uA", email: "a@example.com", isOwner: true, via: "identity" };
const B = { userId: "uB", email: "b@example.com", isOwner: false, via: "identity" };
const PAGES = [{ url: "https://dashboard.example.test/settings", title: "Settings" }];
const classify = (f) => classifyAction(`${f.tool} ${f.args}`);
const matchedRules = (f) => (classify(f).gated ? [`class:${classify(f).class}`] : []);

const team = () => ({
  access: { owner: "a@example.com", ownerUserId: "uA" },
  roles: [],
  servers: [
    { name: "browser", type: "streamable-http", owner: "a@example.com" },
    { name: "browser-bee", type: "streamable-http", owner: "b@example.com" },
  ],
});

function harness(t, tenant) {
  const dir = mkdtempSync(join(tmpdir(), "gate-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pushes = [];
  const closes = [];
  const route = createBrowserGateRoute({
    classify,
    matchedRules,
    audit: createDecisionLog({ file: join(dir, "decisions.jsonl") }),
    listPages: async () => PAGES,
    push: async (p, opts) => { pushes.push({ p, opts }); },
    close: async (tags, opts) => { closes.push({ tags, opts }); },
    from: () => "Aria",
    tenant: () => tenant,
  });
  return { route, pushes, closes };
}
const pre = (over = {}) => ({
  server: "browser", cdpPort: 9391, tool: "fill", args: { uid: "1_3", value: "refund order 1234" },
  toolUseId: "toolu_1", conversationId: "conv-1", initiator: "person", ...over,
});
const answer = (decision, over = {}) => ({ toolUseId: "toolu_1", decision, conversationId: "conv-1", ...over });
const settle = () => new Promise((r) => setTimeout(r, 5));

test("a question asked of A is pushed to A only and cannot be answered by B", async (t) => {
  const { route, pushes, closes } = harness(t, team());
  const asked = await route.preflight(pre(), A);
  assert.equal(asked.decision, "ask");
  await settle();
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0].opts, { userId: "uA" });
  assert.equal(pushes[0].p.tag, "browser-ask-toolu_1");

  assert.deepEqual(route.chatDecision(answer("approve"), B), { ok: false, reason: "no such question" }, "B gets the answer an unknown question gets");
  assert.deepEqual(route.chatDecision(answer("approve", { userId: "uA" }), B), { ok: false, reason: "no such question" }, "a user id in the body is not read");
  await settle();
  assert.equal(closes.length, 0);
  const wrong = await route.decide({ tool: "fill", args: { uid: "1_3", value: "refund order 1234" }, pages: PAGES, initiator: "person" });
  assert.equal(wrong.approved, false, "B's attempt recorded no approval");

  assert.deepEqual(route.chatDecision(answer("approve"), A), { ok: true });
  await settle();
  assert.deepEqual(closes, [{ tags: ["browser-ask-toolu_1"], opts: { userId: "uA" } }]);
  const ok = await route.decide({ tool: "fill", args: { uid: "1_3", value: "refund order 1234" }, pages: PAGES, initiator: "person" });
  assert.equal(ok.approved, true);
});

test("B's preflight under A's tool use id is refused and does not replay A's ask", async (t) => {
  const { route } = harness(t, team());
  await route.preflight(pre(), A);
  const other = await route.preflight(pre({ server: "browser-bee" }), B);
  assert.equal(other.decision, "deny");
});

test("a preflight on a profile the caller cannot reach is denied", async (t) => {
  const { route, pushes } = harness(t, team());
  const out = await route.preflight(pre({ server: "browser-bee", toolUseId: "toolu_9" }), A);
  assert.equal(out.decision, "deny");
  assert.match(out.reason, /not available to this account/);
  const byProfile = await route.preflight(pre({ server: "browser", profile: "bee", toolUseId: "toolu_8" }), A);
  assert.equal(byProfile.decision, "deny", "a profile that is another mount's is refused");
  const own = await route.preflight(pre({ server: "browser-bee", toolUseId: "toolu_7" }), B);
  assert.equal(own.decision, "ask");
  await settle();
  assert.deepEqual(pushes.map((p) => p.opts), [{ userId: "uB" }]);
});

test("each user asks and answers their own question under their own tool use id", async (t) => {
  const { route, pushes } = harness(t, team());
  await route.preflight(pre({ toolUseId: "toolu_a" }), A);
  await route.preflight(pre({ server: "browser-bee", toolUseId: "toolu_b", conversationId: "conv-b", args: { uid: "1_4", value: "refund order 77" } }), B);
  await settle();
  assert.deepEqual(pushes.map((p) => p.opts.userId).sort(), ["uA", "uB"]);
  assert.deepEqual(route.chatDecision(answer("reject", { toolUseId: "toolu_b", conversationId: "conv-b" }), A), { ok: false, reason: "no such question" });
  assert.deepEqual(route.chatDecision(answer("reject", { toolUseId: "toolu_b", conversationId: "conv-b" }), B), { ok: true });
});
