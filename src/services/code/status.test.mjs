import assert from "node:assert/strict";
import { test } from "node:test";
import { serveCode } from "./http.mjs";
import { codeMcp } from "./mcp.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { find, overview } from "./status.mjs";

const trackerDown = chatStrings("en").code.surface.trackerDown;
const NOW = Date.parse("2026-01-10T12:00:00Z");
const board = {
  cards: {
    a: { person: "ada@example.com", identifier: "APP-1", project: "app", state: "claimed", claim: { runner: "box" } },
    b: { person: "ada@example.com", identifier: "APP-2", project: "app", state: "awaiting-owner", pinned: "box", ask: { question: "Which colour?" } },
    c: { person: "ada@example.com", identifier: "APP-3", project: "app", state: "delivering", delivery: { step: "merge", url: "https://example.com/pull/3", question: "g1" } },
    d: { identifier: "APP-4", project: "app", state: "queued" },
    e: { person: "bo@example.com", identifier: "APP-5", project: "app", state: "queued" },
    f: { person: "ada@example.com", identifier: "WEB-1", project: "web", state: "done", doneAt: NOW - 1000 },
  },
};
const status = {
  error: null,
  trackers: [{ id: "linear", ok: false, problem: "auth" }],
  runners: [
    { id: "box", online: true, seenAt: "x", person: "ada@example.com" },
    { id: "bos-box", online: true, seenAt: "x", person: "bo@example.com" },
  ],
};
const ask = (email, project) => overview({ trackerDown, board, status, email, owner: "owner@example.com", project, now: NOW });

test("a person is told their own cards, what waits for them first, and only their runners", () => {
  const told = ask("Ada@example.com");
  assert.deepEqual(told.cards.map((c) => [c.card, c.state]), [["APP-2", "waiting-for-you"], ["APP-3", "waiting-for-you"], ["APP-1", "running"], ["WEB-1", "done"]]);
  assert.equal(told.cards[0].runAsks, "Which colour?");
  assert.equal(told.cards[1].pullRequest, "https://example.com/pull/3");
  assert.deepEqual(told.counts, { "waiting-for-you": 2, running: 1, done: 1 });
  assert.deepEqual(told.runners.map((r) => [r.runner, r.running]), [["box", 1]]);
  assert.match(told.problems[0], /linear/);
  assert.deepEqual(ask("ada@example.com", "web").cards.map((c) => c.card), ["WEB-1"]);
});

test("a claimed card with a question out waits for the person, and its long question is cut", () => {
  const asking = { cards: { a: { person: "ada@example.com", identifier: "APP-1", state: "claimed", claim: { runner: "box" }, ask: { question: "x".repeat(900) } } } };
  const told = overview({ trackerDown, board: asking, status, email: "ada@example.com", now: NOW });
  assert.equal(told.cards[0].state, "waiting-for-you");
  assert.equal(told.cards[0].runAsks.length, 500);
  assert.equal(told.runners[0].running, 1);
});

test("a card with nobody's name on it is the owner's", () => {
  assert.deepEqual(ask("owner@example.com").cards.map((c) => c.card), ["APP-4"]);
});

test("the tool answers the server's bearer and the signed person only", async (t) => {
  const mcp = codeMcp({
    token: () => "secret",
    authorize: (headers) => (headers["x-who"] ? { ok: true, caller: { email: headers["x-who"] } } : { ok: false, reason: "no identity" }),
    overview: ({ email }) => ask(email),
    strings: chatStrings("en").code.surface,
    find: ({ email, card }) => find({ board, email, owner: "ada@example.com", card, now: NOW })?.told ?? null,
  });
  const server = serveCode({ port: 0, status: () => status, runs: {}, mcp });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const call = async (bearer, who, name = "code_status", args = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, ...(who ? { "x-who": who } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call("wrong", "ada@example.com")).status, 401);
  assert.equal((await call("secret")).body.result.isError, true);
  const { result } = (await call("secret", "bo@example.com")).body;
  assert.match(result.content[0].text, /APP-5/);
  assert.equal(result._meta["org.a2ui/ui"].title, "Vera Code");
  const one = (await call("secret", "bo@example.com", "code_run", { card: "app-5" })).body.result;
  assert.deepEqual(one._meta["org.a2ui/ui"].messages[1].updateComponents.components, [{ id: "root", component: "vera.CodeRun", card: "APP-5" }]);
  // Another person's card is not on the board to this one.
  assert.equal((await call("secret", "bo@example.com", "code_run", { card: "APP-1" })).body.result.isError, true);
});
