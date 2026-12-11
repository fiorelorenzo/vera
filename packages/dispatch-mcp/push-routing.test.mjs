import { test } from "node:test";
import assert from "node:assert/strict";
import { planPush, shouldEscalate, deviceKind, ACTIVE_TTL_MS } from "./push-routing.mjs";

const NOW = 1_000_000_000_000;
const mac = { endpoint: "https://push/mac", deviceId: "mac", kind: "desktop" };
const phone = { endpoint: "https://push/phone", deviceId: "phone", kind: "mobile" };
const ipad = { endpoint: "https://push/ipad", deviceId: "ipad", kind: "mobile", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" };
const seen = (ms) => NOW - ms;

test("nobody active: every device is notified at once, desktop or not", () => {
  const plan = planPush({ subscriptions: [mac, phone, ipad], presence: {}, now: NOW });
  assert.deepEqual(plan.now.map((s) => s.deviceId), ["mac", "phone", "ipad"]);
  assert.equal(plan.later.length, 0);
});

test("active on the desktop: nothing now, the mobile devices wait for the delay", () => {
  const presence = { mac: { kind: "desktop", active: true, at: seen(10_000) } };
  const plan = planPush({ subscriptions: [mac, phone, ipad], presence, now: NOW, mobileDelayMs: 90_000 });
  assert.equal(plan.now.length, 0);
  assert.deepEqual(plan.later.map((s) => s.deviceId), ["phone", "ipad"]);
  assert.equal(plan.delayMs, 90_000);
});

test("active on the phone: nobody else is notified, now or later", () => {
  const presence = { phone: { kind: "mobile", active: true, at: seen(5_000) } };
  const plan = planPush({ subscriptions: [mac, phone], presence, now: NOW });
  assert.deepEqual([plan.now.length, plan.later.length], [0, 0]);
});

test("a heartbeat older than the TTL, or one that said inactive, does not count as looking", () => {
  const stale = { mac: { kind: "desktop", active: true, at: seen(ACTIVE_TTL_MS + 1) } };
  assert.equal(planPush({ subscriptions: [mac, phone], presence: stale, now: NOW }).now.length, 2);
  const left = { mac: { kind: "desktop", active: false, at: seen(1_000) } };
  assert.equal(planPush({ subscriptions: [mac, phone], presence: left, now: NOW }).now.length, 2);
});

test("an active desktop with no mobile device subscribed schedules nothing", () => {
  const presence = { mac: { kind: "desktop", active: true, at: seen(1_000) } };
  const plan = planPush({ subscriptions: [mac], presence, now: NOW });
  assert.deepEqual([plan.now.length, plan.later.length, plan.delayMs], [0, 0, 0]);
});

test("the second wave goes out only if nobody is looking when it is due", () => {
  assert.equal(shouldEscalate({}, NOW), true);
  assert.equal(shouldEscalate({ mac: { kind: "desktop", active: true, at: seen(20_000) } }, NOW), false);
  assert.equal(shouldEscalate({ mac: { kind: "desktop", active: true, at: seen(ACTIVE_TTL_MS + 5_000) } }, NOW), true);
});

test("device class: the page's own word wins over the user agent, which cannot see an iPad", () => {
  assert.equal(deviceKind(ipad), "mobile");
  assert.equal(deviceKind({ userAgent: "Mozilla/5.0 (Linux; Android 10; K) Mobile Safari/537.36" }), "mobile");
  assert.equal(deviceKind({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/154" }), "desktop");
  assert.equal(deviceKind({ kind: "desktop", userAgent: "iPhone" }), "desktop");
});
