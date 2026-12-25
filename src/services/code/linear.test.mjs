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
  const card = (delegate, type, archivedAt = null) => createLinear({ token: () => "t", fetch: answer(200, { data: { viewer: { id: "vera" }, issue: { priority: 2, createdAt: "2026-01-01T00:00:00Z", archivedAt, dueDate: null, prioritySortOrder: -12.5, delegate, state: { type }, inverseRelations: { nodes: [] }, labels: { nodes: [{ name: "web", parent: { name: "repo" } }] } } } }) }).readCard("c");
  assert.deepEqual(await card({ id: "vera" }, "started"), { delegated: true, otherDelegate: false, assignees: [], ready: false, closed: false, canceled: false, priority: 2, createdAt: "2026-01-01T00:00:00Z", due: null, position: -12.5, blockedBy: [], labels: [{ name: "web", group: "repo" }] });
  assert.equal((await card({ id: "someone" }, "started")).delegated, false);
  assert.equal((await card(null, "started")).delegated, false);
  assert.equal((await card({ id: "vera" }, "completed")).closed, true);
  assert.deepEqual([(await card({ id: "vera" }, "completed")).canceled, (await card({ id: "vera" }, "canceled")).canceled], [false, true]);
  assert.equal((await card({ id: "vera" }, "started", "2026-01-02T00:00:00Z")).closed, true);
});

test("many cards are read in requests of a bounded size, each with what stands before it unfinished", async () => {
  const relation = (type, id, state, archivedAt = null) => ({ type, issue: { id, identifier: id.toUpperCase(), archivedAt, state: { type: state } } });
  const asked = [];
  const linear = createLinear({
    token: () => "t",
    fetch: async (_url, init) => {
      const { ids } = JSON.parse(init.body).variables;
      asked.push(ids.length);
      const nodes = ids.map((id) => ({ id, priority: 1, createdAt: "2026-01-01T00:00:00Z", archivedAt: null, dueDate: "2026-02-01", prioritySortOrder: 4, delegate: { id: "vera" }, state: { type: "unstarted" }, inverseRelations: { nodes: [relation("blocks", "open", "started"), relation("blocks", "done", "completed"), relation("blocks", "gone", "started", "2026-01-02T00:00:00Z"), relation("related", "other", "started")] } }));
      return answer(200, { data: { viewer: { id: "vera" }, issues: { nodes } } })();
    },
  });
  const cards = await linear.readCards(Array.from({ length: 30 }, (_, i) => `c${i}`));
  assert.deepEqual(asked, [25, 5]);
  assert.equal(cards.size, 30);
  assert.deepEqual(cards.get("c29").blockedBy, [{ id: "open", identifier: "OPEN" }]);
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

test("the ready cards are those of the teams in an unstarted state, and taking one delegates it in a session", async () => {
  const sent = [];
  const node = { id: "c1", identifier: "APP-1", title: "Export", priority: 2, createdAt: "2026-01-01T00:00:00Z", archivedAt: null, dueDate: null, prioritySortOrder: 1, delegate: { id: "another-agent" }, assignee: { email: "ada@example.com" }, state: { type: "unstarted" }, inverseRelations: { nodes: [] }, labels: { nodes: [] }, team: { id: "team-1", key: "APP" } };
  const linear = createLinear({
    token: () => "t",
    fetch: async (_url, init) => {
      const { query, variables } = JSON.parse(init.body);
      sent.push([query, variables]);
      if (query.includes("issues(")) return answer(200, { data: { viewer: { id: "vera" }, issues: { nodes: [node], pageInfo: { hasNextPage: false } } } })();
      if (query.includes("issueUpdate")) return answer(200, { data: { issueUpdate: { success: true } } })();
      if (query.includes("agentSessionCreateOnIssue")) return answer(200, { data: { agentSessionCreateOnIssue: { agentSession: { id: "new" } } } })();
      if (query.includes("agentSessions")) return answer(200, { data: { agentSessions: { nodes: [] } } })();
      return answer(200, { data: { viewer: { id: "vera" } } })();
    },
  });
  const { cards, complete } = await linear.readyCards([{ team: "APP" }]);
  assert.deepEqual(sent[0][1].filter, { state: { type: { eq: "unstarted" } }, team: { key: { in: ["APP"] } } });
  assert.deepEqual([complete, cards[0].id, cards[0].teamKey, cards[0].team, cards[0].ready, cards[0].otherDelegate, cards[0].assignees], [true, "c1", "APP", "team-1", true, true, ["ada@example.com"]]);
  // A project with no team takes what no other names: no team narrows the search then.
  await linear.readyCards([{ team: "APP" }, {}]);
  assert.deepEqual(sent.at(-1)[1].filter, { state: { type: { eq: "unstarted" } } });
  assert.deepEqual(await linear.take("c1"), { sessionId: "new" });
  assert.deepEqual(sent.find(([query]) => query.includes("issueUpdate"))[1], { id: "c1", input: { delegateId: "vera" } });
});

test("the app had a card where it stands only when it was delegated to it since it last entered its state", async () => {
  const had = async (entered, history) => createLinear({ token: () => "t", fetch: answer(200, { data: { viewer: { id: "vera" }, issue: { stateHistory: { nodes: [{ startedAt: entered }] }, newest: { nodes: history }, oldest: { nodes: history.toReversed() } } } }) }).vet("c");
  const delegated = (createdAt, id = "vera") => ({ createdAt, toDelegate: { id } });
  assert.deepEqual(await had("2026-01-01", [delegated("2026-02-01")]), { takenBefore: true });
  assert.deepEqual(await had("2026-02-01", [delegated("2026-02-01")]), { takenBefore: true }, "moved there and delegated in one");
  // Moved away and back since: a new span, whatever entry of the history the move was folded into.
  assert.deepEqual(await had("2026-03-01", [delegated("2026-02-01"), { createdAt: "2026-01-15", toDelegate: null }]), { takenBefore: false });
  assert.deepEqual(await had("2026-01-01", [delegated("2026-02-01", "another")]), { takenBefore: false });
});

test("a delegation is given back only where it is the app's, and a session that fails says the card was written", async () => {
  const sent = [];
  let delegate = "somebody";
  const linear = createLinear({
    token: () => "t",
    fetch: async (_url, init) => {
      const { query } = JSON.parse(init.body);
      sent.push(query);
      if (query.includes("agentSessions")) return answer(200, { errors: [{ message: "no", extensions: { code: "INPUT_ERROR" } }] })();
      return answer(200, { data: { viewer: { id: "vera" }, issue: { delegate: { id: delegate } } } })();
    },
  });
  await linear.giveBack("c");
  assert.equal(sent.filter((query) => query.includes("issueUpdate")).length, 0);
  delegate = "vera";
  await linear.giveBack("c");
  assert.equal(sent.filter((query) => query.includes("issueUpdate")).length, 1);
  await assert.rejects(linear.take("c"), { kind: "permanent", written: true });
});
