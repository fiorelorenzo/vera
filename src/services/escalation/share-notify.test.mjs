import { test } from "node:test";
import assert from "node:assert/strict";
import { createShareNotify } from "./share-notify.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const ID = "a".repeat(24);

test("the person added is told who and the thing's name, and nothing else; a tap opens it", async () => {
  const sent = [];
  const { send } = createShareNotify({ push: async (...call) => (sent.push(call), { sent: 1 }), words: () => notificationsIn("en") });
  const answer = await send({ by: "Ada", name: "Launch plan", path: `/projects/${ID}`, instructions: "secret" }, { userId: "uBea" });
  assert.deepEqual(answer, { status: 200, body: { ok: true, sent: 1 } });
  assert.deepEqual(sent, [[{ from: "Launch plan", text: "Ada shared this with you.", path: `/projects/${ID}`, tag: `share-${ID}` }, { userId: "uBea" }]]);
});

test("nothing is pushed for an address outside projects and shared chats, or without the two words", async () => {
  const sent = [];
  const { send } = createShareNotify({ push: async () => (sent.push(1), { sent: 1 }), words: () => notificationsIn("en") });
  for (const payload of [{ by: "Ada", name: "x", path: "/c/new?prompt=hi" }, { by: "Ada", name: "x", path: "https://elsewhere.example/" }, { by: "", name: "x", path: `/projects/${ID}` }, { by: "Ada", path: "/share/abc" }]) {
    assert.equal((await send(payload, { userId: "uBea" })).status, 400);
  }
  assert.equal((await send({ by: "Ada", name: "x", path: "/share/abc" }, {})).status, 403);
  assert.equal(sent.length, 0);
});
