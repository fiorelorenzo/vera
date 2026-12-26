// A plan's board read on GitHub: the planning service's reader over the real tracker tools, with GitHub doubled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBoardReader } from "../planning/board.mjs";
import { createGitHubTracker } from "./github-tracker.mjs";

const NOW = Date.parse("2026-03-01T00:00:00Z");
const PERSON = { userId: "u1" };
const BOARD = "PVT_kwDOabc123";
const issue = (number, extra = {}) => ({ number, id: number * 10, title: `Issue ${number}`, body: "What is needed.", state: "open", html_url: `https://github.example/acme/shop/issues/${number}`, updated_at: "2026-02-20T00:00:00Z", labels: [], ...extra });

function reader(link, github) {
  const call = createGitHubTracker({
    accounts: { github, tokenFor: async () => ({ token: "t" }), refused: async () => {} },
    person: async (userId) => ({ userId }),
    records: { list: async () => [{ id: "p", repositories: [{ repositoryId: 7 }] }] },
  });
  const transport = {
    links: async () => [{ server: "github", kind: "github", name: "Shop", state: "ok", ...link }],
    call: async ({ identity, project, link: at, tool, args }) => call(identity, { id: at.id, project, tool, args }),
  };
  return createBoardReader({ transport, now: () => NOW });
}

test("the issues of a repository are read, open and recently closed, with where each one is", async () => {
  const asked = [];
  const get = async (_token, path) => {
    asked.push(path);
    if (path === "/repositories/7") return { full_name: "acme/shop" };
    if (path.startsWith("/repos/acme/shop/issues?state=open")) return [issue(1), issue(2, { pull_request: {} })];
    if (path.startsWith("/repos/acme/shop/issues?state=closed"))
      return [issue(3, { state: "closed", state_reason: "not_planned", closed_at: "2026-02-01T00:00:00Z" }), issue(4, { state: "closed", closed_at: "2024-01-01T00:00:00Z" })];
    if (path.startsWith("/repos/acme/shop/labels")) return [{ id: 5, name: "bug" }];
    return [{ number: 1, title: "Returns" }];
  };
  const board = await reader({ id: "r7" }, { get })({ project: "p", identity: PERSON });
  assert.deepEqual(board.unread, []);
  assert.deepEqual(board.cards.map((card) => [card.key, card.state, card.tracker, card.container, card.cardId]), [["shop#1", "open", "github", "acme/shop", "1"], ["shop#3", "canceled", "github", "acme/shop", "3"]]);
  assert.deepEqual(board.labels, [{ id: "5", name: "bug" }]);
  assert.ok(asked.some((path) => path.includes("state=closed") && path.includes("since=")));
});

test("a Projects board is read through its items, each with its own repository", async () => {
  const content = (number, repository, extra = {}) => ({ content: { number, title: `Item ${number}`, body: "", state: "OPEN", url: `https://github.example/${repository}/issues/${number}`, updatedAt: "2026-02-20T00:00:00Z", repository: { nameWithOwner: repository }, ...extra } });
  const pages = [
    { pageInfo: { hasNextPage: true, endCursor: "a" }, nodes: [content(1, "acme/shop"), { content: {} }] },
    { pageInfo: { hasNextPage: false }, nodes: [content(12, "acme/other", { state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-02-01T00:00:00Z" })] },
  ];
  const github = { graphql: async (_token, _query, { after }) => ({ node: { items: pages[after ? 1 : 0] } }), get: async () => assert.fail("a board needs no repository") };
  const board = await reader({ id: BOARD }, github)({ project: "p", identity: PERSON });
  assert.deepEqual(board.unread, []);
  assert.deepEqual(board.cards.map((card) => [card.state, card.container, card.cardId]), [["open", "acme/shop", "1"], ["done", "acme/other", "12"]]);
});
