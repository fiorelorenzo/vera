// An artifact asks questions, the person answers them on its page, and the answers are readable by the agent
// that published it and posted back into the conversation it was published from. What a consumer sees: who may answer,
// how many are answered, when the post is owed and that it is owed once, what `get_artifact` returns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createArtifactStore } from "./store.mjs";
import { createArtifactsServer } from "./http.mjs";
import { createQuestionRecords } from "./records.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { answerOf } from "../../shared/question.mjs";

const BEARER = "b".repeat(40);
const KEY = "k".repeat(64);
const HTML = "<!doctype html><title>x</title><p>hello</p>";
const CONVERSATION = "11111111-2222-4333-8444-555555555555";
const OTHER_CONVERSATION = "99999999-2222-4333-8444-555555555555";
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
};
const idHeader = (uid, email) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud: "artifacts" }, KEY) });
/** `who` of null is the owner; `{}` is a request with no identity. */
const as = (who) => who ?? idHeader("uOwner", "owner@example.com");
const A = idHeader("uA", "a@example.com");
const B = idHeader("uB", "b@example.com");
const QUESTIONS = [
  { id: "layout", text: "Which layout?", kind: "choice", options: ["list first", "page first"] },
  { id: "why", text: "Anything else?", kind: "open" },
];
const body = (slug, extra = {}) => ({ slug, title: `Title ${slug}`, project: "vera", html: HTML, questions: QUESTIONS, ...extra });

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-questions-"));
  const keyFile = join(dir, "identity.key");
  writeFileSync(keyFile, `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = keyFile;
  const root = join(dir, "store");
  const access = serviceAccess({ aud: "artifacts", tenant, tenantId: "t" });
  const store = createArtifactStore({ dir: root, access });
  const server = createArtifactsServer({ store, key: () => BEARER, maxBytes: 1024 * 1024, access });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const rest = (who, method, path, payload) =>
    fetch(base + path, { method, headers: { authorization: `Bearer ${BEARER}`, ...(payload === undefined ? {} : { "content-type": "application/json" }), ...as(who) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  let rpcId = 0;
  const post = (who, msg, session) =>
    fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${BEARER}`, ...as(who), ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(msg) });
  const init = await post(null, { jsonrpc: "2.0", id: ++rpcId, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const session = init.headers.get("mcp-session-id");
  /** An MCP call as the head makes it: `meta` is what LibreChat adds to a loopback server's call. */
  const tool = async (who, name, args = {}, meta) => {
    const res = await post(who, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }, session);
    const { result } = await res.json();
    return { isError: result.isError, text: result.content[0].text };
  };
  const manifest = (slug) => JSON.parse(readFileSync(join(root, slug, "artifact.json"), "utf8"));
  return { root, store, rest, tool, manifest };
}

test("an artifact with two questions is `0 of 2`, then `1 of 2`, then complete, and get_artifact returns the answers", async (t) => {
  const s = await start(t);
  const made = await s.rest(null, "POST", "/artifacts", body("two-questions", { conversationId: CONVERSATION }));
  assert.equal(made.status, 201);
  const fresh = await (await s.rest(null, "GET", "/artifacts/two-questions")).json();
  assert.deepEqual([fresh.answered, fresh.total, fresh.complete, fresh.postDue], [0, 2, false, false]);
  assert.equal(fresh.question, "Which layout?", "the caption defaults to the first question");

  const first = await (await s.rest(null, "POST", "/artifacts/two-questions/answers", { answers: { layout: "page first" } })).json();
  assert.deepEqual([first.answered, first.total, first.complete, first.postDue], [1, 2, false, false]);
  const listed = await (await s.rest(null, "GET", "/artifacts")).json();
  assert.deepEqual([listed.items[0].answered, listed.items[0].total], [1, 2], "the list carries the count");

  const last = await (await s.rest(null, "POST", "/artifacts/two-questions/answers", { answers: { why: "keep the old one too" } })).json();
  assert.deepEqual([last.answered, last.total, last.complete, last.postDue], [2, 2, true, true]);
  assert.equal(last.conversationId, CONVERSATION);

  const read = JSON.parse((await s.tool(null, "get_artifact", { slug: "two-questions" })).text);
  assert.equal(read.complete, true);
  assert.deepEqual(read.questions.map((q) => [q.id, q.answer.value]), [["layout", "page first"], ["why", "keep the old one too"]]);
  const summary = JSON.parse((await s.tool(null, "list_artifacts")).text).items[0];
  assert.deepEqual([summary.answered, summary.total], [2, 2]);
  assert.equal(s.manifest("two-questions").seenAt !== undefined, true, "answering counts as having opened it");
});

test("the post-back is owed once: marking it posted is idempotent, ends the debt, and makes the answers final", async (t) => {
  const s = await start(t);
  await s.rest(null, "POST", "/artifacts", body("once", { conversationId: CONVERSATION }));
  const early = await s.rest(null, "POST", "/artifacts/once/posted", { messageId: "msg-1" });
  assert.equal(early.status, 409, "nothing is posted before every question is answered");
  await s.rest(null, "POST", "/artifacts/once/answers", { answers: { layout: "list first", why: "no" } });
  // A retry of the last answer (a double tap, a repeated request) still reads as one debt, not two.
  const retry = await (await s.rest(null, "POST", "/artifacts/once/answers", { answers: { why: "no" } })).json();
  assert.deepEqual([retry.complete, retry.postDue], [true, true]);

  const posted = await (await s.rest(null, "POST", "/artifacts/once/posted", { messageId: "msg-1" })).json();
  assert.equal(posted.postDue, false);
  assert.ok(posted.postedAt);
  const again = await (await s.rest(null, "POST", "/artifacts/once/posted", { messageId: "msg-2" })).json();
  assert.equal(again.postedAt, posted.postedAt, "the first record is kept");
  assert.equal(s.manifest("once").posted.messageId, "msg-1");
  const afterwards = await s.rest(null, "POST", "/artifacts/once/answers", { answers: { why: "changed my mind" } });
  assert.equal(afterwards.status, 409);
  assert.equal((await afterwards.json()).error.code, "already_posted");
  assert.equal(JSON.parse((await s.tool(null, "get_artifact", { slug: "once" })).text).postedAt, posted.postedAt);
});

test("an artifact with no conversation owes no post, and a replaced artifact starts with no answers", async (t) => {
  const s = await start(t);
  await s.rest(null, "POST", "/artifacts", body("no-chat"));
  const done = await (await s.rest(null, "POST", "/artifacts/no-chat/answers", { answers: { layout: "list first", why: "x" } })).json();
  assert.deepEqual([done.complete, done.postDue, done.conversationId], [true, false, undefined]);
  const replaced = await s.rest(null, "POST", "/artifacts", body("no-chat", { replace: true }));
  assert.equal(replaced.status, 201);
  assert.equal((await (await s.rest(null, "GET", "/artifacts/no-chat")).json()).answered, 0);
});

test("the conversation comes from the call's _meta, which wins over an argument; an argument is taken when there is none", async (t) => {
  const s = await start(t);
  const viaMeta = await s.tool(null, "publish_artifact", body("by-meta", { conversationId: OTHER_CONVERSATION }), { "librechat/conversationId": CONVERSATION });
  assert.equal(viaMeta.isError, false, viaMeta.text);
  assert.equal(s.manifest("by-meta").conversationId, CONVERSATION);
  assert.equal((await s.tool(null, "publish_artifact", body("by-arg", { conversationId: OTHER_CONVERSATION }))).isError, false);
  assert.equal(s.manifest("by-arg").conversationId, OTHER_CONVERSATION);
  assert.equal((await s.tool(null, "publish_artifact", body("by-none"))).isError, false);
  assert.equal("conversationId" in s.manifest("by-none"), false);
  const bad = await s.rest(null, "POST", "/artifacts", body("bad-conv", { conversationId: "../../x" }));
  assert.equal(bad.status, 400);
});

test("questions are validated at publish and answers against their question, all or nothing", async (t) => {
  const s = await start(t);
  const refused = async (extra, pattern) => {
    const res = await s.rest(null, "POST", "/artifacts", body("bad-one", extra));
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match((await res.json()).error.message, pattern);
  };
  await refused({ questions: [{ text: "x", kind: "choice", options: ["only one"] }] }, /options/);
  await refused({ questions: [{ text: "x", kind: "open", options: ["a", "b"] }] }, /open/);
  await refused({ questions: [{ id: "same", text: "x" }, { id: "same", text: "y" }] }, /twice/);
  await refused({ questions: [{ text: "x", answer: { value: "sneaky" } }] }, /unknown field/);
  await refused({ questions: Array.from({ length: 7 }, (_, i) => ({ text: `q${i}` })) }, /limit/);
  await refused({ questions: [{ text: "x", options: ["a", "a"] }] }, /duplicate/);
  await refused({ questions: "nope" }, /array/);
  await refused({ questions: [{ text: "x", optional: "yes" }] }, /optional/);

  await s.rest(null, "POST", "/artifacts", body("valid-one"));
  const answer = (answers) => s.rest(null, "POST", "/artifacts/valid-one/answers", { answers });
  assert.equal((await answer({ layout: "a third way" })).status, 400, "a choice is one of its options");
  assert.equal((await answer({ nope: "x" })).status, 400);
  assert.equal((await answer({ why: "   " })).status, 400);
  assert.equal((await answer({ why: "x".repeat(601) })).status, 400);
  assert.equal((await answer({})).status, 400);
  assert.equal((await answer({ layout: 3 })).status, 400);
  const mixed = await answer({ layout: "list first", why: "   " });
  assert.equal(mixed.status, 400);
  assert.equal((await (await s.rest(null, "GET", "/artifacts/valid-one")).json()).answered, 0, "one bad answer saves none");
  const text = await (await answer({ why: "line one\r\nline two\u0007" })).json();
  assert.equal(text.questions[1].answer.value, "line one\nline two", "line breaks are kept, other control characters are not");
});

test("an artifact published with only a caption keeps working: no questions, nothing to answer", async (t) => {
  const s = await start(t);
  await s.rest(null, "POST", "/artifacts", { slug: "old-style", title: "Old", project: "vera", question: "A or B?", html: HTML });
  const one = await (await s.rest(null, "GET", "/artifacts/old-style")).json();
  assert.deepEqual([one.question, one.total, one.answered, one.complete, one.questions], ["A or B?", 0, 0, false, []]);
  assert.equal("questions" in s.manifest("old-style"), false);
  const res = await s.rest(null, "POST", "/artifacts/old-style/answers", { answers: { q1: "A" } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "no_questions");
});

test("answers that would not fit the manifest the head reads are refused whole, and the manifest is untouched", async (t) => {
  const s = await start(t);
  const wide = Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, text: "漢".repeat(300) }));
  assert.equal((await s.rest(null, "POST", "/artifacts", body("wide-one", { questions: wide }))).status, 201);
  const before = readFileSync(join(s.root, "wide-one", "artifact.json"), "utf8");
  const res = await s.rest(null, "POST", "/artifacts/wide-one/answers", { answers: Object.fromEntries(wide.map((q) => [q.id, "漢".repeat(600)])) });
  assert.equal(res.status, 413);
  assert.equal(readFileSync(join(s.root, "wide-one", "artifact.json"), "utf8"), before);
});

test("only the person an artifact belongs to answers, and another person's artifact is an id that never existed", async (t) => {
  const s = await start(t);
  assert.equal((await s.rest(A, "POST", "/artifacts", body("a-ask", { conversationId: CONVERSATION }))).status, 201);
  const missing = await s.rest(B, "POST", "/artifacts/never-was/answers", { answers: { layout: "list first" } });
  const theirs = await s.rest(B, "POST", "/artifacts/a-ask/answers", { answers: { layout: "list first" } });
  assert.equal(theirs.status, 404);
  assert.equal((await theirs.json()).error.message.replace("a-ask", "X"), (await missing.json()).error.message.replace("never-was", "X"));
  const markB = await s.rest(B, "POST", "/artifacts/a-ask/posted", { messageId: "x" });
  assert.equal(markB.status, 404);
  assert.equal((await s.rest({}, "POST", "/artifacts/a-ask/answers", { answers: { layout: "list first" } })).status, 401, "no identity, no answer");
  assert.equal((await s.tool(B, "get_artifact", { slug: "a-ask" })).isError, true);

  const untouched = await (await s.rest(A, "GET", "/artifacts/a-ask")).json();
  assert.equal(untouched.answered, 0);
  const mine = await s.rest(A, "POST", "/artifacts/a-ask/answers", { answers: { layout: "list first", why: "fine" } });
  assert.equal(mine.status, 200);
  assert.equal((await mine.json()).postDue, true);
  assert.equal(JSON.stringify(JSON.parse((await s.tool(A, "get_artifact", { slug: "a-ask" })).text)).includes("userId"), false);
  assert.equal(JSON.parse((await s.tool(A, "get_artifact", { slug: "a-ask" })).text).questions[0].answer.value, "list first");
});

test("an artifact may only show something: no caption and no questions, no counter, nothing to answer or post", async (t) => {
  const s = await start(t);
  const made = await s.rest(null, "POST", "/artifacts", { slug: "showcase", title: "Just a drawing", project: "vera", html: HTML, conversationId: CONVERSATION });
  assert.equal(made.status, 201);
  const one = await (await s.rest(null, "GET", "/artifacts/showcase")).json();
  assert.deepEqual([one.question, one.total, one.answered, one.optionalTotal, one.complete, one.postDue], ["", 0, 0, 0, false, false]);
  const listed = (await (await s.rest(null, "GET", "/artifacts")).json()).items.find((i) => i.slug === "showcase");
  assert.deepEqual([listed.total, listed.complete], [0, false]);
  assert.equal((await s.rest(null, "POST", "/artifacts/showcase/answers", { answers: { q1: "x" } })).status, 409);
  assert.equal((await s.rest(null, "POST", "/artifacts/showcase/posted", {})).status, 409);
});

test("an optional question: complete once the required ones are in, posted on the explicit send, and counted apart", async (t) => {
  const s = await start(t);
  const questions = [
    { id: "pick", text: "Which one?", kind: "choice", options: ["a", "b"] },
    { id: "note", text: "Anything to add?", kind: "open", optional: true },
  ];
  await s.rest(null, "POST", "/artifacts", body("some-optional", { questions, conversationId: CONVERSATION }));
  const fresh = await (await s.rest(null, "GET", "/artifacts/some-optional")).json();
  assert.deepEqual([fresh.answered, fresh.total, fresh.optionalAnswered, fresh.optionalTotal, fresh.complete, fresh.allAnswered], [0, 1, 0, 1, false, false]);
  assert.equal(s.manifest("some-optional").questions[1].optional, true);
  assert.equal("optional" in s.manifest("some-optional").questions[0], false, "a required question carries no flag");
  assert.equal((await s.rest(null, "POST", "/artifacts/some-optional/posted", {})).status, 409, "a required question is still open");

  const partial = await (await s.rest(null, "POST", "/artifacts/some-optional/answers", { answers: { pick: "b" } })).json();
  assert.deepEqual([partial.answered, partial.total, partial.complete, partial.allAnswered, partial.postDue], [1, 1, true, false, false]);
  const read = JSON.parse((await s.tool(null, "get_artifact", { slug: "some-optional" })).text);
  assert.deepEqual(read.questions.map((q) => [q.id, q.optional === true, q.answer?.value]), [["pick", false, "b"], ["note", true, undefined]]);

  const posted = await s.rest(null, "POST", "/artifacts/some-optional/posted", { messageId: "msg-1" });
  assert.equal(posted.status, 200);
  assert.ok((await posted.json()).postedAt);
  assert.equal((await s.rest(null, "POST", "/artifacts/some-optional/answers", { answers: { note: "late" } })).status, 409, "final once posted");
});

test("answering the optional one too makes every question answered, which is the automatic post", async (t) => {
  const s = await start(t);
  const questions = [{ id: "pick", text: "Which one?", options: ["a", "b"] }, { id: "note", text: "More?", optional: true }];
  await s.rest(null, "POST", "/artifacts", body("all-in", { questions, conversationId: CONVERSATION }));
  await s.rest(null, "POST", "/artifacts/all-in/answers", { answers: { pick: "a" } });
  const done = await (await s.rest(null, "POST", "/artifacts/all-in/answers", { answers: { note: "yes" } })).json();
  assert.deepEqual([done.complete, done.allAnswered, done.postDue, done.optionalAnswered], [true, true, true, 1]);
});

test("an artifact with only optional questions is complete with no required counter", async (t) => {
  const s = await start(t);
  await s.rest(null, "POST", "/artifacts", body("only-optional", { questions: [{ text: "Thoughts?", optional: true }] }));
  const one = await (await s.rest(null, "GET", "/artifacts/only-optional")).json();
  assert.deepEqual([one.total, one.optionalTotal, one.complete, one.allAnswered], [0, 1, true, false]);
});

test("an artifact's questions are one record: resolved with the answers sent, cancelled when the artifact goes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "artifact-records-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gates = createGateBroker({ dir: () => join(root, "gates"), now: () => Date.parse("2026-01-01T00:00:00Z") });
  const store = createArtifactStore({ dir: join(root, "artifacts"), records: createQuestionRecords({ gates }) });
  const questions = [{ id: "pick", text: "Which?", options: ["A", "B"] }, { id: "why", text: "Why?", optional: true }];
  await store.publish({ slug: "one", title: "One", project: "p", html: "<p>x</p>", questions, thumbnail: false });
  const [open] = (await gates.list({})).gates;
  assert.deepEqual(open.form.requestedSchema.properties.pick.enum, ["A", "B"]);
  assert.deepEqual(open.form.requestedSchema.required, ["pick"]);
  await createGateBroker({ dir: () => join(root, "gates") }).prune();
  assert.equal((await gates.list({})).gates[0].status, "pending", "it does not expire while its artifact stands");

  await store.answer("one", { pick: "A" });
  await store.answer("one", { pick: "B" });
  await store.markPosted("one", {});
  assert.deepEqual(answerOf((await gates.list({})).gates[0]), { action: "accept", content: { pick: "B" } });

  await store.publish({ slug: "two", title: "Two", project: "p", html: "<p>x</p>", questions, thumbnail: false });
  await store.close("two");
  const two = (await gates.list({})).gates.find((gate) => gate.form.slug === "two");
  assert.deepEqual(answerOf(two), { action: "cancel" });
});
