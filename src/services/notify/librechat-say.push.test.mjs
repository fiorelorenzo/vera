import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, useInboxTenant } from "../../shared/multi-user.fixture.mjs";

/** Whose pushes these are: the installation's one person. */
const ME = USERS.owner.uid;

// Subscription and presence files are read at import: point them at a scratch directory first,
// so nothing here reads or prunes the live subscription list.
let dir;
let pushToSubscribers;
let pushToEveryDevice;
let escalate;
const NOW = 2_000_000_000_000;
const subs = [
  { endpoint: "https://push/mac", keys: {}, deviceId: "mac", kind: "desktop", userId: ME },
  { endpoint: "https://push/phone", keys: {}, deviceId: "phone", kind: "mobile", userId: ME },
];
const payload = { from: "task-a", conversationId: "c1", text: "done", tag: "chat-c1" };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "say-push-"));
  useInboxTenant(dir);
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "subscriptions.json");
  process.env.LIBRECHAT_PRESENCE_FILE = join(dir, "presence.json");
  const real = await import("./librechat-say.mjs");
  ({ escalate } = real);
  pushToSubscribers = (payload, deps) => real.pushToSubscribers(payload, { userId: ME, ...deps });
  pushToEveryDevice = (payload, deps) => real.pushToEveryDevice(payload, { userId: ME, ...deps });
});
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, JSON.stringify(subs));
  writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, "{}");
});

const setPresence = (p) => writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, JSON.stringify(p));

function recorder(overrides = {}) {
  const sent = [];
  const jobs = [];
  return {
    sent,
    jobs,
    deps: {
      now: NOW,
      send: async (s, p, opts) => { sent.push({ endpoint: s.endpoint, urgency: opts?.urgency, text: p.text }); return { ok: true, gone: false, status: 201, detail: "" }; },
      schedule: (job) => jobs.push(job),
      ...overrides,
    },
  };
}

test("a push with nothing written opens its conversation under the chat's tag, once per device", async () => {
  const { say } = await import("./librechat-say.mjs");
  const sent = [];
  const send = async (subscription, message) => { sent.push([subscription.endpoint, message.tag, message.path, message.text]); return { ok: true, gone: false, status: 201, detail: "" }; };
  await say({ conversationId: "c1", userId: ME, notification: { from: "Brief", text: "Three stories" }, write: false }, { now: NOW, send });
  assert.deepEqual(sent, subs.map((s) => [s.endpoint, "chat-c1", "/c/c1", "Three stories"]));
});

test("an active desktop keeps the phone quiet now and schedules it behind the delay", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 5_000, userId: ME } });
  const r = recorder();
  const result = await pushToSubscribers(payload, r.deps);
  assert.deepEqual(r.sent, []);
  assert.equal(r.jobs.length, 1);
  assert.deepEqual(r.jobs[0].endpoints, ["https://push/phone"]);
  assert.ok(r.jobs[0].delayMs > 0);
  assert.equal(result.escalation.devices, 1);
});

test("nobody active: both devices are pushed immediately with high urgency, nothing scheduled", async () => {
  const r = recorder();
  await pushToSubscribers(payload, r.deps);
  assert.deepEqual(r.sent.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/phone"]);
  assert.ok(r.sent.every((s) => s.urgency === "high"));
  assert.equal(r.jobs.length, 0);
});

test("a subscription the push service reports gone is removed from the list", async () => {
  const r = recorder({ send: async (s) => (s.endpoint.endsWith("phone") ? { ok: false, gone: true, status: 410, detail: "" } : { ok: true, gone: false, status: 201, detail: "" }) });
  const result = await pushToSubscribers(payload, r.deps);
  assert.equal(result.dropped, 1);
  assert.deepEqual(JSON.parse(readFileSync(process.env.LIBRECHAT_PUSH_FILE, "utf8")).map((s) => s.deviceId), ["mac"]);
});

test("escalation: he left the desktop, so the held-back phone is notified", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 200_000, userId: ME } });
  const r = recorder();
  const out = await escalate({ payload, endpoints: ["https://push/phone"], delayMs: 1, userId: ME }, { now: () => NOW, sleep: async () => {}, send: r.deps.send });
  assert.deepEqual(r.sent.map((s) => s.endpoint), ["https://push/phone"]);
  assert.equal(out.sent, 1);
});

test("escalation: he is still looking after the delay, so the phone stays silent", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 10_000, userId: ME } });
  const r = recorder();
  const out = await escalate({ payload, endpoints: ["https://push/phone"], delayMs: 1, userId: ME }, { now: () => NOW, sleep: async () => {}, send: r.deps.send });
  assert.equal(out.skipped, true);
  assert.deepEqual(r.sent, []);
});

test("pushToEveryDevice: every device is pushed now even while a desktop is active, with the path and tag intact", async () => {
  setPresence({ mac: { kind: "desktop", active: true, at: NOW - 5_000, userId: ME } });
  const seen = [];
  const send = async (s, p, opts) => { seen.push({ endpoint: s.endpoint, urgency: opts?.urgency, p }); return { ok: true, gone: false, status: 201, detail: "" }; };
  const decision = { from: "Aria", text: "Approve the payout?", path: "/c/new?ask=gate_x", tag: "gate-g1", conversationId: null };
  const result = await pushToEveryDevice(decision, { send, now: NOW });
  assert.deepEqual(seen.map((s) => s.endpoint).sort(), ["https://push/mac", "https://push/phone"]);
  assert.ok(seen.every((s) => s.urgency === "high"));
  assert.deepEqual(seen[0].p, { ...decision, at: NOW });
  assert.equal(result.sent, 2);
});

test("pushToEveryDevice: an address is never a destination: a url, or a path that leaves the app, is refused and nothing is sent", async () => {
  const sent = [];
  const send = async (s, p) => { sent.push(p); return { ok: true, gone: false, status: 201, detail: "" }; };
  const base = { from: "Aria", text: "Q?", tag: "gate-g1" };
  await assert.rejects(() => pushToEveryDevice({ ...base, url: "http://100.64.0.1:6190/d/x/y" }, { send, now: NOW }), /never an address/);
  for (const path of ["//evil.example/x", "https://evil.example/x", "/c/a b", "c/new", "/\\evil"]) {
    await assert.rejects(() => pushToEveryDevice({ ...base, path }, { send, now: NOW }), /path of this app/, path);
  }
  assert.deepEqual(sent, []);
  await pushToEveryDevice({ ...base, path: "/c/new?ask=gate_x" }, { send, now: NOW });
  assert.ok(sent.length > 0);
});

test("pushToEveryDevice: a subscription the push service reports gone is pruned, and the rest still count as sent", async () => {
  const send = async (s) => (s.endpoint.endsWith("phone") ? { ok: false, gone: true, status: 410, detail: "" } : { ok: true, gone: false, status: 201, detail: "" });
  const result = await pushToEveryDevice(payload, { send });
  assert.equal(result.sent, 1);
  assert.equal(result.dropped, 1);
  assert.deepEqual(JSON.parse(readFileSync(process.env.LIBRECHAT_PUSH_FILE, "utf8")).map((s) => s.deviceId), ["mac"]);
});

test("pushToEveryDevice: no subscriptions is sent 0 with a reason, not a throw", async () => {
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, "[]");
  const result = await pushToEveryDevice(payload, { send: async () => { throw new Error("must not be called"); } });
  assert.equal(result.sent, 0);
  assert.deepEqual(result.failed, []);
  assert.equal(result.dropped, 0);
  assert.match(result.reason, /no subscriptions/);
});
