import { test } from "node:test";
import assert from "node:assert/strict";
import { createShareNotify, MAX_PER_HOUR } from "./share-notify.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const ID = "a".repeat(24);

test("the person added is told who and the thing's name, and nothing else; a tap opens it", async () => {
  const sent = [];
  const { send } = createShareNotify({ push: async (...call) => (sent.push(call), { sent: 1 }), words: () => notificationsIn("en") });
  const answer = await send({ from: "uAda", by: "Ada", name: "Launch plan", path: `/projects/${ID}`, instructions: "secret" }, { userId: "uBea" });
  assert.deepEqual(answer, { status: 200, body: { ok: true, sent: 1 } });
  assert.deepEqual(sent, [[{ from: "Launch plan", text: "Ada shared this with you.", path: `/projects/${ID}`, tag: `share-${ID}` }, { userId: "uBea" }]]);
});

test("nothing is pushed for an address outside projects and shared chats, or without the two words", async () => {
  const sent = [];
  const { send } = createShareNotify({ push: async () => (sent.push(1), { sent: 1 }), words: () => notificationsIn("en") });
  for (const payload of [{ from: "uAda", by: "Ada", name: "x", path: "/c/new?prompt=hi" }, { from: "uAda", by: "Ada", name: "x", path: "https://elsewhere.example/" }, { from: "uAda", by: "", name: "x", path: `/projects/${ID}` }, { from: "uAda", by: "Ada", path: "/share/abc" }, { by: "Ada", name: "x", path: "/share/abc" }]) {
    assert.equal((await send(payload, { userId: "uBea" })).status, 400);
  }
  assert.equal((await send({ from: "uAda", by: "Ada", name: "x", path: "/share/abc" }, {})).status, 403);
  assert.equal(sent.length, 0);
});

test("a person is told of one thing once a day, and one sender's pushes are capped by the hour, silently", async () => {
  let sent = 0;
  let at = 0;
  const { send } = createShareNotify({ push: async () => ({ sent: ++sent }), words: () => notificationsIn("en"), now: () => at });
  const told = (path, userId = "uBea") => send({ from: "uAda", by: "Ada", name: "x", path }, { userId });
  await told("/share/one");
  assert.deepEqual(await told("/share/one"), { status: 200, body: { ok: true, sent: 0 } });
  await told("/share/one", "uCal");
  assert.equal(sent, 2);
  for (let i = 0; i < MAX_PER_HOUR; i += 1) await told(`/share/many-${i}`);
  assert.equal(sent, MAX_PER_HOUR);
  at = 24 * 60 * 60 * 1000 + 1;
  await told("/share/one");
  assert.equal(sent, MAX_PER_HOUR + 1);
});
