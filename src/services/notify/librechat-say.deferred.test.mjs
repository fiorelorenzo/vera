// The head holds an announcement posted from inside a running turn until that turn's
// answer is saved, so the message follows the answer instead of sitting beside it. It answers the
// sender at once with 202 and the id the message will have; the sender must treat that as a
// delivered post (the turn can be waiting on the very call that posted), push for it as usual and
// say that it was held.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, useInboxTenant } from "../../shared/multi-user.fixture.mjs";

/** Whose pushes these are: the installation's one person. */
const ME = USERS.owner.uid;

let dir;
let server;
let say;
let sayQuietly;
let status = 202;
let body = { messageId: "held-1", conversationId: "conv-9", deferred: true };
const posted = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "say-deferred-"));
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      posted.push(JSON.parse(raw));
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.LIBRECHAT_INBOX_URL = `http://127.0.0.1:${server.address().port}/api/tenant/inbox`;
  useInboxTenant(dir);
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "subscriptions.json");
  process.env.LIBRECHAT_PRESENCE_FILE = join(dir, "presence.json");
  const real = await import("./librechat-say.mjs");
  say = (args, deps) => real.say({ userId: ME, ...args }, deps);
  sayQuietly = (args) => real.sayQuietly({ userId: ME, ...args });
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  posted.length = 0;
  status = 202;
  body = { messageId: "held-1", conversationId: "conv-9", deferred: true };
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, JSON.stringify([{ endpoint: "https://push/phone", keys: {}, deviceId: "phone", kind: "mobile", userId: ME }]));
  writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, "{}");
});

test("a held announcement (202) is a delivered post: the id comes back and the head says it was held", async () => {
  const result = await say({ text: "Task started: ENG-1", from: "task-a1b2", conversationId: "conv-9", push: false });
  assert.equal(result.messageId, "held-1");
  assert.equal(result.conversationId, "conv-9");
  assert.equal(result.deferred, true);
  assert.equal(posted.length, 1);
});

test("the push for a held announcement goes out at once, on the conversation the head chose", async () => {
  const sent = [];
  const result = await say(
    { text: "Task started: ENG-1", from: "task-a1b2", conversationId: "conv-9" },
    { send: async (s, p) => { sent.push({ endpoint: s.endpoint, tag: p.tag, text: p.text }); return { ok: true, gone: false, status: 201, detail: "" }; } },
  );
  assert.equal(result.deferred, true);
  assert.deepEqual(sent.map((s) => [s.endpoint, s.tag]), [["https://push/phone", "chat-conv-9"]]);
  assert.match(sent[0].text, /Task started/);
});

test("sayQuietly reports a held announcement as ok, not as a failure", async () => {
  const outcome = await sayQuietly({ text: "Task started: ENG-1", from: "task-a1b2", conversationId: "conv-9", push: false });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.deferred, true);
});

test("a refusal is still a failure, held or not", async () => {
  status = 401;
  body = { error: "unauthorized" };
  await assert.rejects(say({ text: "x", conversationId: "conv-9", push: false }), /inbox refused the message \(401\)/);
});

test("a note for a conversation that is gone is notified instead of written elsewhere", async () => {
  status = 404;
  body = { error: "no conversation to post into" };
  const sent = [];
  const result = await say({ text: "Done", from: "handoff", conversationId: "gone" }, { send: async (s, p) => { sent.push(p.path); return { ok: true, gone: false, status: 201, detail: "" }; } });
  assert.equal(result.notified, true);
  assert.deepEqual(sent, ["/c/new"]);
  assert.equal(posted.length, 1, "one try at its own conversation, none at another");
});
