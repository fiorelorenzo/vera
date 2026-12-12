// LOR-600: the tag of a push is its only handle once it left the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTag, runTag, gateTag, browserAskTag, isTag, isConversationId, cleanTags, closePayload, MAX_TAGS_PER_CLOSE } from "./push-tags.mjs";

test("every kind of notification has a tag that is itself a valid tag", () => {
  for (const tag of [chatTag("3f6c0a52-8f0e-4c6e-9b1a-2c7d9a1e4b11"), runTag("LOR-600"), runTag("task-ab12cd34"), gateTag("gate_abc123"), browserAskTag("toolu_01ABCdef")]) {
    assert.ok(isTag(tag), tag);
  }
  assert.equal(chatTag("c1"), "chat-c1");
  assert.equal(runTag("LOR-600"), "run-LOR-600");
  assert.equal(gateTag("g1"), "gate-g1");
  assert.equal(browserAskTag("t1"), "browser-ask-t1");
});

test("a tag or a conversation id with a space, a slash, a control character or nothing is refused", () => {
  for (const bad of ["", " chat-x", "chat x", "chat/x", "chat-\n", "-chat", "x".repeat(200), null, undefined, 4, {}]) {
    assert.equal(isTag(bad), false, JSON.stringify(bad));
    assert.equal(isConversationId(bad), false, JSON.stringify(bad));
  }
});

test("cleanTags keeps the well-formed ones once, and no more than the limit", () => {
  assert.deepEqual(cleanTags(["chat-a", "chat-a", "no good", "gate-b", 5]), ["chat-a", "gate-b"]);
  assert.deepEqual(cleanTags("chat-a"), []);
  const many = Array.from({ length: MAX_TAGS_PER_CLOSE + 10 }, (_, i) => `gate-${i}`);
  assert.equal(cleanTags(many).length, MAX_TAGS_PER_CLOSE);
});

test("a close payload carries its type, the clean tags, the conversation only when valid, and the time", () => {
  assert.deepEqual(closePayload({ tags: ["chat-a", "bad tag"], conversationId: "a", at: 5 }), { type: "close", tags: ["chat-a"], conversationId: "a", at: 5 });
  assert.deepEqual(closePayload({ tags: ["gate-g"], conversationId: "bad id", at: 5 }), { type: "close", tags: ["gate-g"], at: 5 });
});
