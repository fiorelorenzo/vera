// The browser panel's "take control" on the dispatch server's head surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { headRequestHandoff } from "./head-handoff.mjs";
import { escalationText } from "../../render/chat-strings.mjs";

const reason = () => "the tenant's own words";

const granted = { granted: true, id: "h1", deadline: "2026-10-19T12:00:00Z", outcome: Promise.resolve() };

test("it starts the chat's handoff for the profile the panel was given, with a reason that names the panel", async () => {
  const calls = [];
  const out = await headRequestHandoff({ profile: "personal", conversationId: "0b1c2d3e-0000-4000-8000-123456789abc" }, { enabled: () => true, reason, requestHandoff: async (a) => (calls.push(a), granted) });
  assert.deepEqual(calls, [{ profile: "personal", reason: "the tenant's own words", requestedBy: "person", conversationId: "0b1c2d3e-0000-4000-8000-123456789abc" }]);
  assert.deepEqual(out, { isError: false, text: JSON.stringify({ granted: true, deadline: granted.deadline }) });
  assert.doesNotMatch(out.text, /link|url|https?:/, "the screen has no address to hand back");
  for (const locale of ["en", "it"]) assert.doesNotMatch(escalationText(locale).s.panelHandoffReason, /[Ll]orenzo/, "no person is named in what a tenant's phone shows");
  assert.notEqual(escalationText("it").s.panelHandoffReason, escalationText("en").s.panelHandoffReason, "the reason is in the tenant's language");
});

test("a refusal of the handoff service is an answer, not an error", async () => {
  const out = await headRequestHandoff({ profile: "personal" }, { enabled: () => true, reason, requestHandoff: async () => ({ granted: false, reason: "a handoff is already open" }) });
  assert.deepEqual(out, { isError: false, text: JSON.stringify({ granted: false, reason: "a handoff is already open" }) });
});

test("off for a tenant without the panel, and no profile name that is not a plain one gets through", async () => {
  let called = 0;
  const deps = { enabled: () => true, reason, requestHandoff: async () => (called++, granted) };
  assert.equal((await headRequestHandoff({ profile: "personal" }, { ...deps, enabled: () => false })).isError, true);
  for (const profile of [undefined, "", "../etc", "Personal", "a b", "x".repeat(40), "-lead"]) {
    assert.equal((await headRequestHandoff({ profile }, deps)).isError, true, String(profile));
  }
  assert.equal(called, 0);
});

test("a conversation id of another shape is dropped, never recorded", async () => {
  const calls = [];
  await headRequestHandoff({ profile: "personal", conversationId: "not-a-uuid" }, { enabled: () => true, reason, requestHandoff: async (a) => (calls.push(a), granted) });
  assert.equal(calls[0].conversationId, null);
});

test("an outcome that fails later is logged, not thrown", async () => {
  const lines = [];
  await headRequestHandoff({ profile: "personal" }, { enabled: () => true, reason, requestHandoff: async () => ({ ...granted, outcome: Promise.reject(new Error("late")) }), log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(lines.filter((l) => l.includes("outcome")), ["handoff h1 outcome failed: late"]);
});

test("a grant is logged with how long the person waited on this side and where it went: the browser's start, then the handoff", async () => {
  const lines = [];
  const slow = (ms) => new Promise((r) => setTimeout(r, ms));
  await headRequestHandoff({ profile: "personal" }, { enabled: () => true, reason, ensureUp: () => slow(30), requestHandoff: async () => (await slow(30), granted), log: (l) => lines.push(l) });
  const [line] = lines.filter((l) => l.startsWith("take control of personal granted in "));
  assert.ok(line, lines.join("\n"));
  const [, total, browser, handoff] = line.match(/granted in (\d+) ms \(browser (\d+), handoff (\d+)\)/).map(Number);
  assert.ok(browser >= 25 && handoff >= 25, line);
  assert.ok(Math.abs(total - browser - handoff) <= 5, `the total is the two stages: ${line}`);
  const refused = [];
  await headRequestHandoff({ profile: "personal" }, { enabled: () => true, reason, requestHandoff: async () => ({ granted: false, reason: "busy" }), log: (l) => refused.push(l) });
  assert.deepEqual(refused, [], "only a grant is timed: a refusal says why in words");
});

test("a profile that is off is started before the screen is handed over, and the start comes first", async () => {
  const order = [];
  const out = await headRequestHandoff({ profile: "e2e-scratch" }, { enabled: () => true, reason, ensureUp: async (p) => order.push(`up:${p}`), requestHandoff: async (a) => (order.push(`handoff:${a.profile}`), granted) });
  assert.deepEqual(order, ["up:e2e-scratch", "handoff:e2e-scratch"]);
  assert.equal(JSON.parse(out.text).granted, true);
});

test("a profile that cannot be started is an answer in words and no handoff is opened", async () => {
  let called = 0;
  const lines = [];
  const out = await headRequestHandoff({ profile: "e2e-scratch" }, { enabled: () => true, reason, ensureUp: async () => { throw new Error("chrome-profiles up failed"); }, requestHandoff: async () => (called++, granted), log: (l) => lines.push(l) });
  assert.equal(out.isError, false);
  const body = JSON.parse(out.text);
  assert.equal(body.granted, false);
  assert.match(body.reason, /could not be started: chrome-profiles up failed/);
  assert.equal(called, 0);
  assert.equal(lines.length, 1);
});

test("the page a window opens on is a web address and nothing else (the profile wizard's site)", async () => {
  const calls = [];
  const deps = { enabled: () => true, reason, requestHandoff: async (a) => (calls.push(a), granted) };
  await headRequestHandoff({ profile: "work", page: "https://github.com/login" }, deps);
  await headRequestHandoff({ profile: "work", page: "file:///etc/passwd" }, deps);
  await headRequestHandoff({ profile: "work", page: "javascript:alert(1)" }, deps);
  assert.equal(calls[0].page, "https://github.com/login");
  assert.ok(!("page" in calls[1]) && !("page" in calls[2]), "any other scheme is dropped");
});
