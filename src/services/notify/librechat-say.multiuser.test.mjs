// two users on one installation, one flat subscriptions.json. A push, a delayed second wave, a close and
// the inbox post each stay inside the recipient.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir;
let server;
let posted = [];
let say;
let pushToSubscribers;
let pushToEveryDevice;
let closeNotifications;
let escalate;
const NOW = 2_000_000_000_000;
const ok = { ok: true, gone: false, status: 201, detail: "" };

const subs = [
  { endpoint: "https://push/a-mac", keys: {}, deviceId: "a-mac", kind: "desktop", userId: "uA" },
  { endpoint: "https://push/a-phone", keys: {}, deviceId: "a-phone", kind: "mobile", userId: "uA" },
  { endpoint: "https://push/b-mac", keys: {}, deviceId: "b-mac", kind: "desktop", userId: "uB" },
  { endpoint: "https://push/b-phone", keys: {}, deviceId: "b-phone", kind: "mobile", userId: "uB" },
  { endpoint: "https://push/legacy", keys: {}, deviceId: "legacy", kind: "desktop" },
];
const team = (extra = {}) => ({
  id: "t",
  access: { owner: "a@example.com", ownerUserId: "uA" },
  credentials: { TA: "a.token", TB: "b.token", TC: "c.token" },
  inbox: { senders: [{ name: "a", userId: "uA", tokenRef: "TA" }, { name: "b", userId: "uB", tokenRef: "TB" }] },
  ...extra,
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "say-multi-"));
  mkdirSync(join(dir, "clients", "t"), { recursive: true });
  writeFileSync(join(dir, "clients", "t", "a.token"), "token-a\n");
  writeFileSync(join(dir, "clients", "t", "b.token"), "token-b\n");
  server = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      posted.push(req.headers["x-tenant-token"]);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ messageId: "m", conversationId: "c1" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.LIBRECHAT_INBOX_URL = `http://127.0.0.1:${server.address().port}/api/tenant/inbox`;
  process.env.VERA_CLIENTS_DIR = join(dir, "clients");
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "subscriptions.json");
  process.env.LIBRECHAT_PRESENCE_FILE = join(dir, "presence.json");
  process.env.LIBRECHAT_CLOSE_DIR = join(dir, "close-requests");
  process.env.LIBRECHAT_CLOSED_FILE = join(dir, "closed-tags.json");
  process.env.LIBRECHAT_SENT_DIR = join(dir, "sent-tags");
  ({ say, pushToSubscribers, pushToEveryDevice, closeNotifications, escalate } = await import("./librechat-say.mjs"));
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  posted = [];
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, JSON.stringify(subs));
  writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, "{}");
  rmSync(process.env.LIBRECHAT_SENT_DIR, { recursive: true, force: true });
  rmSync(process.env.LIBRECHAT_CLOSED_FILE, { force: true });
});

const setPresence = (p) => writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, JSON.stringify(p));
function recorder() {
  const sent = [];
  const jobs = [];
  return {
    sent,
    jobs,
    deps: { now: NOW, tenant: team(), send: async (s) => { sent.push(s.endpoint); return ok; }, schedule: (job) => jobs.push(job) },
  };
}
const payload = { from: "run", conversationId: "c1", text: "done", tag: "chat-c1" };

test("a push for user A reaches only A's devices, B's only B's, a legacy entry only the owner's", async () => {
  const a = recorder();
  await pushToSubscribers(payload, { ...a.deps, userId: "uA" });
  assert.deepEqual(a.sent.sort(), ["https://push/a-mac", "https://push/a-phone", "https://push/legacy"]);
  const b = recorder();
  await pushToSubscribers(payload, { ...b.deps, userId: "uB" });
  assert.deepEqual(b.sent.sort(), ["https://push/b-mac", "https://push/b-phone"]);
});

test("an undefined or null recipient is the owner", async () => {
  for (const userId of [undefined, null]) {
    const r = recorder();
    await pushToSubscribers(payload, { ...r.deps, userId });
    assert.deepEqual(r.sent.sort(), ["https://push/a-mac", "https://push/a-phone", "https://push/legacy"]);
  }
});

test("presence of another user does not hold back this user's phone", async () => {
  setPresence({ "b-mac": { kind: "desktop", active: true, at: NOW - 1000, userId: "uB" } });
  const a = recorder();
  await pushToSubscribers(payload, { ...a.deps, userId: "uA" });
  assert.equal(a.sent.length, 3, "A is not looking at anything: everything goes now");
  assert.equal(a.jobs.length, 0);
  const b = recorder();
  await pushToSubscribers(payload, { ...b.deps, userId: "uB" });
  assert.deepEqual(b.sent, [], "B looks at a desktop: nothing now");
  assert.deepEqual(b.jobs[0].endpoints, ["https://push/b-phone"], "the delayed wave holds B's phone alone");
  assert.equal(b.jobs[0].userId, "uB");
});

test("the delayed wave stays inside the recipient even if its job named another user's endpoint", async () => {
  const sent = [];
  await escalate(
    { delayMs: 0, payload: { ...payload, at: NOW }, endpoints: ["https://push/b-phone", "https://push/a-phone"], userId: "uB" },
    { tenant: team(), sleep: async () => {}, now: () => NOW, send: async (s) => { sent.push(s.endpoint); return ok; } },
  );
  assert.deepEqual(sent, ["https://push/b-phone"]);
});

test("pushToEveryDevice stays inside the recipient", async () => {
  const r = recorder();
  await pushToEveryDevice({ ...payload, tag: "gate-g1" }, { ...r.deps, userId: "uB" });
  assert.deepEqual(r.sent.sort(), ["https://push/b-mac", "https://push/b-phone"]);
});

test("a forced close for A never reaches B's devices", async () => {
  const r = recorder();
  await closeNotifications({ tags: ["gate-g1"], force: true, userId: "uA" }, r.deps);
  assert.deepEqual(r.sent.sort(), ["https://push/a-mac", "https://push/a-phone", "https://push/legacy"]);
  const b = recorder();
  await closeNotifications({ tags: ["gate-g2"], force: true, userId: "uB" }, b.deps);
  assert.deepEqual(b.sent.sort(), ["https://push/b-mac", "https://push/b-phone"]);
});

test("a close after a push goes to the devices that took it, and a recipient-named close stays inside the recipient", async () => {
  const push = recorder();
  await pushToSubscribers(payload, { ...push.deps, userId: "uB" });
  const r = recorder();
  await closeNotifications({ tags: ["chat-c1"], userId: "uA", at: NOW + 1 }, r.deps);
  assert.deepEqual(r.sent, [], "A closes nothing of B's");
  const b = recorder();
  await closeNotifications({ tags: ["chat-c1"], userId: "uB", at: NOW + 1 }, b.deps);
  assert.deepEqual(b.sent.sort(), ["https://push/b-mac", "https://push/b-phone"]);
});

test("say posts through the recipient's own sender token and pushes to the recipient's devices only", async () => {
  const sent = [];
  const deps = { tenant: team(), now: NOW, send: async (s) => { sent.push(s.endpoint); return ok; }, schedule() {} };
  await say({ text: "hello", from: "run", userId: "uB", conversationId: "conv-1" }, deps);
  assert.deepEqual(posted, ["token-b"]);
  assert.deepEqual(sent.sort(), ["https://push/b-mac", "https://push/b-phone"]);
  posted = [];
  await say({ text: "hello", from: "run", userId: "uA", conversationId: "conv-1" }, deps);
  assert.deepEqual(posted, ["token-a"]);
  posted = [];
  await say({ text: "hello", from: "run", conversationId: "conv-1" }, deps);
  assert.deepEqual(posted, ["token-a"], "no recipient is the owner");
});

test("say refuses a recipient with no inbox sender, naming the user, and never borrows another user's token", async () => {
  await assert.rejects(say({ text: "hello", from: "run", userId: "uC", conversationId: "conv-1" }, { tenant: team(), send: async () => ok, schedule() {} }), /no inbox sender for user uC/);
  assert.deepEqual(posted, []);
});

test("the drained close request carries the user it names", async () => {
  const { parseCloseRequest } = await import("./push-close.mjs");
  assert.equal(parseCloseRequest({ tags: ["chat-c1"], userId: "uB", at: NOW }, NOW).userId, "uB");
  assert.equal("userId" in parseCloseRequest({ tags: ["chat-c1"], at: NOW }, NOW), false);
  assert.equal("userId" in parseCloseRequest({ tags: ["chat-c1"], userId: "x y", at: NOW }, NOW), false);
});
