import { test } from "node:test";
import assert from "node:assert/strict";
import { createLinear } from "./linear.mjs";

const answer = (status, body, headers = {}) => async () => new Response(JSON.stringify(body), { status, headers });

test("a comment is created under the entry's id, and the token is read for each request", async () => {
  const sent = [];
  let token = "lin_api_first";
  const linear = createLinear({
    token: () => token,
    fetch: async (_url, init) => {
      sent.push([init.headers.authorization, JSON.parse(init.body).variables]);
      return answer(200, { data: {} })();
    },
  });
  await linear.write({ kind: "comment", id: "id-1", card: "card-1", body: "hello", key: "k" });
  token = "oauth-second";
  await linear.write({ kind: "activity", id: "id-2", sessionId: "s", content: { type: "thought", body: "x" }, ephemeral: true });
  assert.deepEqual(sent, [
    ["lin_api_first", { input: { id: "id-1", issueId: "card-1", body: "hello" } }],
    ["Bearer oauth-second", { input: { id: "id-2", agentSessionId: "s", content: { type: "thought", body: "x" }, ephemeral: true } }],
  ]);
});

test("a card is the run's while it is delegated to the token's own user and not finished", async () => {
  const card = (delegate, type, archivedAt = null) => createLinear({ token: () => "t", fetch: answer(200, { data: { viewer: { id: "vera" }, issue: { priority: 2, createdAt: "2026-01-01T00:00:00Z", archivedAt, delegate, state: { type }, labels: { nodes: [{ name: "web", parent: { name: "repo" } }] } } } }) }).readCard("c");
  assert.deepEqual(await card({ id: "vera" }, "started"), { delegated: true, closed: false, canceled: false, priority: 2, createdAt: "2026-01-01T00:00:00Z", labels: [{ name: "web", group: "repo" }] });
  assert.equal((await card({ id: "someone" }, "started")).delegated, false);
  assert.equal((await card(null, "started")).delegated, false);
  assert.equal((await card({ id: "vera" }, "completed")).closed, true);
  assert.deepEqual([(await card({ id: "vera" }, "completed")).canceled, (await card({ id: "vera" }, "canceled")).canceled], [false, true]);
  assert.equal((await card({ id: "vera" }, "started", "2026-01-02T00:00:00Z")).closed, true);
});

test("each refusal says what the outbox may do about it", async () => {
  const failing = (fetch) => createLinear({ token: () => "t", fetch }).readCard("c");
  const error = (code, message = "no") => ({ errors: [{ message, extensions: { code } }] });
  await assert.rejects(failing(answer(400, error("RATELIMITED"), { "x-ratelimit-requests-reset": "1700000000000" })), { kind: "rate-limited", resetAt: 1700000000000 });
  await assert.rejects(failing(answer(401, {})), { kind: "auth" });
  await assert.rejects(failing(answer(200, error("INPUT_ERROR"))), { kind: "permanent", message: "no" });
  await assert.rejects(failing(answer(502, {})), { kind: "transient" });
  await assert.rejects(failing(answer(200, error("INTERNAL_SERVER_ERROR"))), { kind: "transient" });
  await assert.rejects(failing(answer(200, {})), { kind: "transient" });
  await assert.rejects(failing(async () => new Response('{"data": {"comm', { status: 200 })), { kind: "transient" });
  await assert.rejects(failing(async () => { throw new Error("socket hang up"); }), { kind: "transient" });
});

test("unarchived cards are counted over every page, the finished ones with when they finished", async () => {
  const pages = [
    { nodes: [{ id: "a", completedAt: "2026-01-02T00:00:00Z", canceledAt: null }, { id: "b", completedAt: null, canceledAt: null }], pageInfo: { hasNextPage: true, endCursor: "p2" } },
    { nodes: [{ id: "c", completedAt: null, canceledAt: "2026-01-01T00:00:00Z" }], pageInfo: { hasNextPage: false, endCursor: null } },
  ];
  const linear = createLinear({ token: () => "t", fetch: async () => answer(200, { data: { issues: pages.shift() } })() });
  assert.deepEqual(await linear.unarchived(), { total: 3, closed: [{ id: "a", closedAt: "2026-01-02T00:00:00Z" }, { id: "c", closedAt: "2026-01-01T00:00:00Z" }] });
});
