// The push of a chat paused on a question: one per pause, none for a call the browser gate already pushed, closed when answered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateBroker } from "./gate-store.mjs";
import { answerOf } from "../../shared/question.mjs";

const { createChatPauseRoute } = await import("./chat-pause-route.mjs");

const CALLER = { userId: "user-1" };

function harness({ announced = () => false, locale = "en", broker = undefined } = {}) {
  const pushes = [];
  const closes = [];
  const route = createChatPauseRoute({
    push: async (message, to) => void pushes.push({ ...message, ...to }),
    close: async (tags, to) => void closes.push({ tags, ...to }),
    announced,
    locale: () => locale,
    gates: () => broker,
  });
  return { route, pushes, closes };
}

const pause = (over = {}) => ({ conversationId: "convo-1", actionId: "action-1", toolUseIds: ["toolu_1", "toolu_2"], kind: "approval", ...over });
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a paused chat pushes once, opening that chat, and answering takes the push down", async () => {
  const { route, pushes, closes } = harness();

  assert.deepEqual(await route.asked(pause(), CALLER), { ok: true, pushed: true });
  assert.deepEqual(await route.asked(pause(), CALLER), { ok: true, pushed: false });
  await route.answered(pause(), CALLER);
  await settled();

  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].path, "/c/convo-1");
  assert.equal(pushes[0].tag, "browser-ask-toolu_1");
  assert.equal(pushes[0].userId, "user-1");
  assert.match(pushes[0].text, /approval/);
  assert.deepEqual(closes, [{ tags: ["browser-ask-toolu_1", "browser-ask-toolu_2"], userId: "user-1" }]);
});

test("a call the browser gate already pushed is not pushed again", async () => {
  const { route, pushes } = harness({ announced: (id) => id === "toolu_2" });

  assert.deepEqual(await route.asked(pause(), CALLER), { ok: true, pushed: false });
  await settled();

  assert.deepEqual(pushes, []);
});

test("a question is worded as one, in the installation's language", async () => {
  const { route, pushes } = harness({ locale: "it" });

  await route.asked(pause({ kind: "question" }), CALLER);
  await route.asked(pause({ actionId: "action-2", toolUseIds: ["toolu_3"], kind: "question", title: "Post di gennaio", question: "Quale immobile nel prossimo post?" }), CALLER);
  await settled();

  assert.deepEqual(pushes.map(({ from, text }) => [from, text]), [
    ["Nuova chat", "C'è una domanda in attesa."],
    ["Post di gennaio", "Quale immobile nel prossimo post?"],
  ]);
});

test("an approval names the chat and what is approved; a temporary chat is named by neither", async () => {
  const { route, pushes } = harness();

  await route.asked(pause({ title: "Demo with Ada", what: "mail to Ada Byron" }), CALLER);
  await route.asked(pause({ actionId: "action-2", toolUseIds: ["toolu_3"], title: "Secret plan", what: "delete the plan", temporary: true }), CALLER);
  await settled();

  assert.deepEqual(pushes.map(({ from, text }) => [from, text]), [
    ["Demo with Ada", "To approve: mail to Ada Byron."],
    ["Temporary chat", "An action waits for your approval."],
  ]);
});

test("a pause reported after its answer is not pushed", async () => {
  const { route, pushes } = harness();

  await route.answered(pause(), CALLER);
  assert.deepEqual(await route.asked(pause(), CALLER), { ok: true, pushed: false });
  await settled();

  assert.deepEqual(pushes, []);
});

test("the push is in the language the head names, else the installation's, whose tag carries a region", async () => {
  const named = harness({ locale: "en-US" });
  const unnamed = harness({ locale: "it-IT" });

  await named.route.asked(pause({ language: "it" }), CALLER);
  await unnamed.route.asked(pause(), CALLER);
  await settled();

  assert.match(named.pushes[0].text, /approvazione/);
  assert.match(unnamed.pushes[0].text, /approvazione/);
});

test("a request that names no chat, no call or no person sends nothing", async () => {
  const { route, pushes } = harness();

  for (const [payload, caller] of [[pause({ conversationId: "a/b" }), CALLER], [pause({ toolUseIds: [] }), CALLER], [pause(), { userId: null }]]) {
    assert.equal((await route.asked(payload, caller)).ok, false);
  }
  await settled();

  assert.deepEqual(pushes, []);
});

test("a model's question is kept as a record and resolved with the answer the chat resumed with", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chat-pause-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broker = createGateBroker({ dir: () => dir });
  const { route } = harness({ broker });
  const requestedSchema = { type: "object", properties: { day: { type: "string", title: "Which day?" } } };
  const report = { ...pause(), kind: "question", requestedSchema };
  await route.asked(report, CALLER);
  await route.asked(report, CALLER);
  const [open, ...more] = (await broker.list({})).gates;
  assert.equal(more.length, 0);
  assert.deepEqual([open.kind, open.silent, open.question, open.userId], ["ask", true, "Which day?", "user-1"]);
  await route.answered({ ...report, answer: { action: "accept", content: { day: "Tuesday" } } }, CALLER);
  const [closed] = (await broker.list({})).gates;
  assert.deepEqual(answerOf(closed), { action: "accept", content: { day: "Tuesday" } });
});

test("a record that cannot be written still pushes the question", async () => {
  const { route, pushes } = harness({ broker: { list: async () => Promise.reject(new Error("disk full")) } });
  const out = await route.asked({ ...pause(), kind: "question", requestedSchema: { type: "object", properties: {} } }, CALLER);
  assert.deepEqual(out, { ok: true, pushed: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushes.length, 1);
});
