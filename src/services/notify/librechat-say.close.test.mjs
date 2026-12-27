// Every push is tagged, and a close reaches every device whatever the presence file says.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, useInboxTenant } from "../../shared/multi-user.fixture.mjs";

/** Whose pushes these are: the installation's one person. */
const ME = USERS.owner.uid;

// The push, presence, close and closed-tag files all hang off one scratch directory, set before
// the module loads, so nothing here reads or writes the live push state.
let dir;
let server;
let say;
let pushToSubscribers;
let pushToEveryDevice;
let closeNotifications;
let drainClosures;
let escalate;
let inboxConversation = "conv-77";
const inboxBodies = [];
const NOW = 2_000_000_000_000;
const subs = [
  { endpoint: "https://push/mac", keys: {}, deviceId: "mac", kind: "desktop", userId: ME },
  { endpoint: "https://push/phone", keys: {}, deviceId: "phone", kind: "mobile", userId: ME },
  { endpoint: "https://push/tablet", keys: {}, deviceId: "tablet", kind: "mobile", userId: ME },
];
const ok = { ok: true, gone: false, status: 201, detail: "" };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "say-close-"));
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      inboxBodies.push(JSON.parse(raw || "{}"));
      // `connection: close`: the client never reuses a socket the server may already have closed after its keep-alive timeout, which a slow runner reaches between two tests (ECONNRESET).
      res.writeHead(201, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ messageId: "m1", conversationId: inboxConversation }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.LIBRECHAT_INBOX_URL = `http://127.0.0.1:${server.address().port}/api/tenant/inbox`;
  useInboxTenant(dir);
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "subscriptions.json");
  process.env.LIBRECHAT_PRESENCE_FILE = join(dir, "presence.json");
  const real = await import("./librechat-say.mjs");
  ({ closeNotifications, drainClosures, escalate } = real);
  say = (args, deps) => real.say({ userId: ME, ...args }, deps);
  pushToSubscribers = (payload, deps) => real.pushToSubscribers(payload, { userId: ME, ...deps });
  pushToEveryDevice = (payload, deps) => real.pushToEveryDevice(payload, { userId: ME, ...deps });
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, JSON.stringify(subs));
  writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, "{}");
  rmSync(join(dir, "closed-tags.json"), { force: true });
  rmSync(join(dir, "sent-tags"), { recursive: true, force: true });
  inboxConversation = "conv-77";
  rmSync(join(dir, "close-requests"), { recursive: true, force: true });
});

const setPresence = (p) => writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, JSON.stringify(p));
const recorder = () => {
  const sent = [];
  return { sent, send: async (s, p, o) => { sent.push({ endpoint: s.endpoint, payload: p, urgency: o?.urgency }); return ok; } };
};
/** Something pushed and still on the devices: what a close has to find to be sent (`sent-tags/`).
 * `only` names the endpoints that took it; the others refuse. */
const pushed = (tag, conversationId = null, at = NOW - 1000, only = null) =>
  pushToEveryDevice(
    { from: "x", text: "y", tag, conversationId, at },
    { send: async (s) => (!only || only.includes(s.endpoint) ? ok : { ok: false, gone: false, status: 503, detail: "" }), now: NOW },
  );

test("a chat message is pushed under its conversation's tag", async () => {
  const r = recorder();
  await say({ text: "hello", from: "Aria", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.equal(r.sent.length, 3);
  for (const { payload } of r.sent) {
    assert.equal(payload.tag, "chat-conv-77");
    assert.equal(payload.conversationId, "conv-77");
    assert.equal(payload.at, NOW);
  }
});

test("a dispatch run's own words are pushed under the run's tag, not the conversation's", async () => {
  const r = recorder();
  await say({ text: "started", from: "ENG-600", run: "ENG-600", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.ok(r.sent.every((s) => s.payload.tag === "run-ENG-600"));
});

test("a run identifier that cannot be a tag falls back to the conversation's tag rather than failing a posted message", async () => {
  const r = recorder();
  await say({ text: "started", run: "has a space", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.ok(r.sent.every((s) => s.payload.tag === "chat-conv-77"));
});

test("the run is sent to the head, so it never writes the note into a conversation that is not the run's", async () => {
  const r = recorder();
  await say({ text: "started", from: "ENG-600", run: "ENG-600", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.equal(inboxBodies.at(-1).run, "ENG-600");
  await say({ text: "from a person's terminal", from: "usage", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.equal("run" in inboxBodies.at(-1), false, "a sender that is not a run names none");
});

test("a run with no conversation is pushed to open the tray on it, never a thread", async () => {
  const before = inboxBodies.length;
  const r = recorder();
  const result = await say({ text: "finished", from: "task-9", run: "task-9" }, { send: r.send, now: NOW });
  assert.equal(result.notified, true);
  assert.equal(inboxBodies.length, before, "nothing is written into any conversation");
  assert.equal(r.sent.length, 3);
  for (const { payload } of r.sent) {
    assert.equal(payload.tag, "run-task-9");
    assert.equal(payload.conversationId, undefined);
    assert.equal(payload.path, "/c/new?task=task-9");
  }
});

test("a note that names no conversation reaches the person as a notification of its own, naming who sent it", async () => {
  const before = inboxBodies.length;
  const r = recorder();
  await say({ text: "Handoff on `studio` closed", from: "handoff" }, { send: r.send, now: NOW });
  await say({ text: "Handoff on `personal` closed", from: "handoff" }, { send: r.send, now: NOW });
  assert.equal(inboxBodies.length, before, "nothing is written into any conversation");
  assert.equal(r.sent.length, 6, "every device, whatever is on screen: there is no chat that could show it");
  assert.equal(r.sent[0].payload.from, "handoff");
  assert.equal(r.sent[0].payload.text, "Handoff on studio closed");
  assert.equal(r.sent[0].payload.path, "/c/new");
  assert.notEqual(r.sent[0].payload.tag, r.sent[3].payload.tag, "one note does not replace another");
});

test("a push without a tag is a programming error: it throws and sends nothing, on both routes", async () => {
  const r = recorder();
  await assert.rejects(() => pushToSubscribers({ from: "x", text: "y" }, { send: r.send, now: NOW }), /needs a tag/);
  await assert.rejects(() => pushToEveryDevice({ from: "x", text: "y", conversationId: "c" }, { send: r.send }), /needs a tag/);
  await assert.rejects(() => pushToEveryDevice({ from: "x", tag: "has space" }, { send: r.send }), /needs a tag/);
  assert.deepEqual(r.sent, []);
});

test("the delayed wave carries the same tag and the time it was scheduled", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 5_000, userId: ME } });
  const jobs = [];
  const r = recorder();
  await pushToSubscribers({ from: "x", text: "y", conversationId: "c1", tag: "chat-c1" }, { send: r.send, now: NOW, schedule: (j) => jobs.push(j) });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].payload.tag, "chat-c1");
  assert.equal(jobs[0].scheduledAt, NOW);
});

test("a close goes to EVERY subscription even while a desktop is active, as a close payload with high urgency", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 5_000, userId: ME } });
  await pushed("gate-g1");
  const r = recorder();
  const out = await closeNotifications({ tags: ["gate-g1"], at: NOW }, { send: r.send, now: NOW });
  assert.deepEqual(r.sent.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/phone", "https://push/tablet"]);
  assert.ok(r.sent.every((s) => s.urgency === "high"));
  assert.deepEqual(r.sent[0].payload, { type: "close", tags: ["gate-g1"], at: NOW });
  assert.equal(out.sent, 3);
});

test("a close for a conversation names every tag it holds but a gate's, and the conversation; and also ignores an active phone", async () => {
  setPresence({ phone: { kind: "mobile", active: true, at: NOW - 1_000, userId: ME } });
  await pushed("chat-conv-5", "conv-5");
  await pushed("run-ENG-1", "conv-5");
  await pushed("gate-g9", "conv-5");
  await pushed("chat-other", "other");
  const r = recorder();
  await closeNotifications({ conversationId: "conv-5" }, { send: r.send, now: NOW });
  assert.equal(r.sent.length, 3);
  assert.deepEqual(r.sent[0].payload, { type: "close", tags: ["chat-conv-5", "run-ENG-1"], conversationId: "conv-5", at: NOW });
  const gate = recorder();
  await closeNotifications({ tags: ["gate-g9"] }, { send: gate.send, now: NOW });
  assert.equal(gate.sent.length, 3, "the gate is still pending, and closes under its own tag");
});

test("the device that reported the click is left out; every other one is closed", async () => {
  await pushed("chat-c1", "c1");
  const r = recorder();
  await closeNotifications({ tags: ["chat-c1"], exceptEndpoint: "https://push/phone" }, { send: r.send, now: NOW });
  assert.deepEqual(r.sent.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/tablet"]);
});

test("a close with nothing valid in it sends nothing", async () => {
  const r = recorder();
  const out = await closeNotifications({ tags: ["not a tag"] }, { send: r.send, now: NOW });
  assert.equal(out.sent, 0);
  assert.match(out.reason, /nothing to close/);
  assert.deepEqual(r.sent, []);
});

test("nothing was pushed under those tags: no device is sent an empty close, and a repeat of a handled one is quiet too", async () => {
  const r = recorder();
  const idle = await closeNotifications({ conversationId: "never-pushed" }, { send: r.send, now: NOW });
  assert.match(idle.reason, /nothing pending/);
  await pushed("chat-c2", "c2");
  await closeNotifications({ conversationId: "c2" }, { send: r.send, now: NOW });
  assert.equal(r.sent.length, 3);
  await closeNotifications({ conversationId: "c2" }, { send: r.send, now: NOW + 1000 });
  assert.equal(r.sent.length, 3, "the second look at the same conversation closes nothing");
});

test("a message pushed after the close was decided is not closed by it", async () => {
  await pushed("chat-c3", "c3", NOW + 5_000);
  const r = recorder();
  const out = await closeNotifications({ conversationId: "c3", at: NOW }, { send: r.send, now: NOW });
  assert.match(out.reason, /nothing pending/);
  assert.deepEqual(r.sent, []);
});

test("a push that no device took is not pending: there is nothing to close", async () => {
  await pushToEveryDevice({ from: "x", tag: "gate-g5", conversationId: null }, { send: async () => ({ ok: false, gone: false, status: 503, detail: "" }), now: NOW - 1000 });
  const out = await closeNotifications({ tags: ["gate-g5"] }, { send: async () => { throw new Error("must not be called"); }, now: NOW });
  assert.match(out.reason, /nothing pending/);
});

test("a close to a subscription the push service reports gone prunes it, like any push", async () => {
  await pushed("gate-g1");
  const send = async (s) => (s.endpoint.endsWith("tablet") ? { ok: false, gone: true, status: 410, detail: "" } : ok);
  const out = await closeNotifications({ tags: ["gate-g1"] }, { send, now: NOW });
  assert.equal(out.dropped, 1);
  assert.deepEqual(JSON.parse(readFileSync(process.env.LIBRECHAT_PUSH_FILE, "utf8")).map((s) => s.deviceId), ["mac", "phone"]);
});

test("no subscriptions: a close is sent to nobody and still recorded for the delayed wave", async () => {
  await pushed("gate-g1");
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, "[]");
  const out = await closeNotifications({ tags: ["gate-g1"] }, { send: async () => { throw new Error("must not be called"); }, now: NOW });
  assert.match(out.reason, /no subscriptions/);
  assert.ok(JSON.parse(readFileSync(join(dir, "closed-tags.json"), "utf8"))["gate-g1"]);
});

test("the delayed wave is skipped when the notification was closed after it was scheduled, and goes out when it was closed before", async () => {
  setPresence({});
  const payload = { from: "x", text: "y", conversationId: "c1", tag: "chat-c1", at: NOW - 200_000 };
  const job = { payload, endpoints: ["https://push/phone"], delayMs: 1, userId: ME, scheduledAt: NOW - 200_000 };
  const r = recorder();
  await closeNotifications({ conversationId: "c1", at: NOW - 100_000 }, { send: async () => ok, now: NOW - 100_000 });
  const skipped = await escalate(job, { now: () => NOW, sleep: async () => {}, send: r.send });
  assert.equal(skipped.handled, true);
  assert.deepEqual(r.sent, []);

  const later = await escalate({ ...job, scheduledAt: NOW - 50_000 }, { now: () => NOW, sleep: async () => {}, send: r.send });
  assert.equal(later.sent, 1);
});

test("the delayed wave of a gate is not skipped because its conversation was opened", async () => {
  const payload = { from: "x", text: "y", conversationId: "c1", tag: "gate-g1", url: "http://l/d/x/y" };
  await closeNotifications({ conversationId: "c1" }, { send: async () => ok, now: NOW - 10 });
  const r = recorder();
  const out = await escalate({ payload, endpoints: ["https://push/phone"], delayMs: 1, userId: ME, scheduledAt: NOW - 100 }, { now: () => NOW, sleep: async () => {}, send: r.send });
  assert.equal(out.sent, 1);
});

test("drainClosures sends what the head left in the request directory, once, and empties it", async () => {
  await pushed("chat-conv-9", "conv-9", Date.now() - 1000);
  const requests = join(dir, "close-requests");
  mkdirSync(requests);
  writeFileSync(join(requests, `${Date.now()}-a.json`), JSON.stringify({ conversationId: "conv-9", at: Date.now() }));
  const r = recorder();
  assert.equal(await drainClosures({ send: r.send }), 1);
  assert.equal(r.sent.length, 3);
  assert.deepEqual(r.sent[0].payload.tags, ["chat-conv-9"]);
  assert.deepEqual(readdirSync(requests), []);
  writeFileSync(join(requests, `${Date.now()}-b.json`), JSON.stringify({ conversationId: "conv-9", at: Date.now() }));
  assert.equal(await drainClosures({ send: r.send }), 1, "the same report again is handled");
  assert.equal(r.sent.length, 3, "and sends nothing: there is nothing left to close");
});

test("a close goes only to the devices that took the push, not to one it was held back from or that refused it", async () => {
  await pushed("chat-c1", "c1", NOW - 1000, ["https://push/mac", "https://push/tablet"]);
  const r = recorder();
  await closeNotifications({ conversationId: "c1" }, { send: r.send, now: NOW });
  assert.deepEqual(r.sent.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/tablet"]);
});

test("each device is sent a close for exactly the tags it holds", async () => {
  await pushed("chat-c1", "c1", NOW - 1000, ["https://push/mac", "https://push/phone"]);
  await pushed("run-ENG-1", "c1", NOW - 900, ["https://push/mac"]);
  const r = recorder();
  await closeNotifications({ conversationId: "c1" }, { send: r.send, now: NOW });
  const byDevice = Object.fromEntries(r.sent.map((s) => [s.endpoint, s.payload.tags]));
  assert.deepEqual(byDevice, { "https://push/mac": ["chat-c1", "run-ENG-1"], "https://push/phone": ["chat-c1"] });
});

test("a delayed wave to the phone adds it to the tag's devices instead of replacing the desktop", async () => {
  await pushed("chat-c1", "c1", NOW - 1000, ["https://push/mac"]);
  const job = { payload: { from: "x", text: "y", conversationId: "c1", tag: "chat-c1", at: NOW - 2000 }, endpoints: ["https://push/phone"], delayMs: 1, userId: ME, scheduledAt: NOW - 2000 };
  await escalate(job, { now: () => NOW, sleep: async () => {}, send: async () => ok });
  const r = recorder();
  await closeNotifications({ tags: ["chat-c1"] }, { send: r.send, now: NOW });
  assert.deepEqual(r.sent.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/phone"]);
});

test("a close goes to the devices that took the notification: one gate taken by the phone is closed on the phone alone", async () => {
  await pushed("gate-g7", null, NOW - 1000, ["https://push/phone"]);
  const r = recorder();
  const out = await closeNotifications({ tags: ["gate-g7"] }, { send: r.send, now: NOW });
  assert.deepEqual(r.sent.map((sent) => sent.endpoint), ["https://push/phone"]);
  assert.equal(out.sent, 1);
});

test("a close of a tag the ledger does not know sends nothing, a gate's included", async () => {
  const out = await closeNotifications({ tags: ["gate-lost"] }, { send: async () => { throw new Error("must not be called"); }, now: NOW });
  assert.match(out.reason, /nothing pending/);
});

test("a close file the container wrote cannot take down a gate's or a browser question's notification", async () => {
  await pushed("gate-g1", "c1");
  await pushed("browser-ask-t1", "c1");
  await pushed("chat-c1", "c1");
  const requests = join(dir, "close-requests");
  mkdirSync(requests);
  writeFileSync(join(requests, "1.json"), JSON.stringify({ tags: ["gate-g1", "browser-ask-t1"], at: Date.now() }));
  const r = recorder();
  await drainClosures({ send: r.send });
  assert.deepEqual(r.sent, []);
  const gate = recorder();
  await closeNotifications({ tags: ["gate-g1"] }, { send: gate.send, now: NOW });
  assert.equal(gate.sent.length, 3, "the gate is still there to be closed by its answer");
});

test("say() does not reject after the message was posted when its push cannot be built", async () => {
  inboxConversation = "has a space";
  const r = recorder();
  const result = await say({ text: "hello", from: "Aria", conversationId: "conv-77" }, { send: r.send, now: NOW });
  assert.equal(result.messageId, "m1");
  assert.equal(result.push.sent, 0);
  assert.match(result.push.reason, /the conversation is not a plain id/);
  assert.deepEqual(r.sent, []);
});
