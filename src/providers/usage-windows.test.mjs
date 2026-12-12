import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SPEND_ALERTS } from "../tenant/tenant.mjs";
import { adminRecipients, alertsOf, budgetReadings, budgetWindow, limitOf, planAlerts, recipientsOf, stateKey, subscriptionProviderId, subscriptionReading, windowId } from "./usage-windows.mjs";

test("window ids: the 5-hour and weekly windows of every source go by 5h and 7d, anything else keeps its name", () => {
  assert.equal(windowId("anthropic:5h"), "5h");
  assert.equal(windowId("anthropic:7d"), "7d");
  assert.equal(windowId("5h"), "5h");
  assert.equal(windowId("7d"), "7d");
  assert.equal(windowId("primary"), "5h");
  assert.equal(windowId("secondary"), "7d");
  assert.equal(windowId("anthropic:extra"), "extra");
  assert.equal(windowId("anthropic:7d:fable"), "7d:fable");
  assert.equal(windowId("anthropic:7d:fable") === windowId("anthropic:7d"), false);
  assert.equal(windowId("budget"), "budget");
});

test("a limit is clamped to 0..1, a reset time is normalised and a missing fraction is no limit", () => {
  assert.deepEqual(limitOf({ id: "x", usedFraction: 1.4, resetsAt: "2026-10-22T10:00:00+02:00" }), { id: "x", usedFraction: 1, resetsAt: "2026-10-22T08:00:00.000Z" });
  assert.equal(limitOf({ id: "x", usedFraction: "0.5" }), null);
  assert.equal(limitOf({ id: "x", usedFraction: 0.5, resetsAt: "never" }).resetsAt, null);
});

test("a subscription reading and a budget reading share one shape", () => {
  const account = subscriptionReading({
    providerId: "chatgpt",
    service: "codex",
    owner: { id: "u1", email: "b@example.com" },
    accountId: "codex-b.json",
    accountLabel: "b@example.com",
    windows: [{ id: "5h", label: "5 hours", utilization: 0.2, resetsAt: "2026-10-22T12:00:00Z" }, { id: "7d", label: "Weekly", utilization: 0.1, resetsAt: null }],
  });
  assert.deepEqual(account, {
    providerId: "chatgpt",
    kind: "subscription",
    who: "b@example.com",
    userId: "u1",
    accountId: "codex-b.json",
    accountLabel: "b@example.com",
    service: "codex",
    limits: [{ id: "5h", usedFraction: 0.2, resetsAt: "2026-10-22T12:00:00.000Z" }, { id: "7d", usedFraction: 0.1, resetsAt: null }],
  });
  const spend = { perUser: { start: 1, refill: 10_000_000, interval: { value: 1, unit: "weeks" } } };
  const [budget] = budgetReadings({ spend, spentByUser: [{ userId: "u1", costUsd: 4 }], people: [{ userId: "u1", email: "b@example.com" }], now: Date.parse("2026-10-22T10:00:00Z") });
  assert.deepEqual(Object.keys(budget), ["providerId", "kind", "who", "userId", "limits"]);
  assert.equal(budget.limits[0].usedFraction, 0.4);
  assert.equal(budget.limits[0].id, "budget");
  assert.equal(budgetReadings({ spend: {}, spentByUser: [{ userId: "u1", costUsd: 4 }] }).length, 0);
});

test("a service's readings carry the id of its subscription provider, else the service's name", () => {
  const tenant = { models: { providers: [{ id: "claude-plan", kind: "subscription", service: "claude" }, { id: "anthropic", kind: "anthropic" }] } };
  assert.equal(subscriptionProviderId(tenant, "claude"), "claude-plan");
  assert.equal(subscriptionProviderId(tenant, "codex"), "codex");
});

test("a budget window is the interval that contains now; months are calendar months", () => {
  const now = Date.parse("2026-10-22T10:00:00Z");
  const day = budgetWindow({ value: 1, unit: "days" }, now);
  assert.equal(day.start.toISOString(), "2026-10-22T00:00:00.000Z");
  assert.equal(day.end.toISOString(), "2026-10-23T00:00:00.000Z");
  const month = budgetWindow({ value: 1, unit: "months" }, now);
  assert.equal(month.start.toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(month.end.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(budgetWindow({ value: 3, unit: "months" }, now).end.toISOString(), "2027-01-01T00:00:00.000Z");
});

const reading = (used, resetsAt = "2026-10-22T12:00:00.000Z", extra = {}) => ({ providerId: "claude", kind: "api-key", who: "a@example.com", userId: null, limits: [{ id: "5h", usedFraction: used, resetsAt }], ...extra });

test("alerts: one per threshold per window, and a second reading in the same window sends nothing", () => {
  const thresholds = [0.8, 0.95];
  let step = planAlerts({ readings: [reading(0.5)], thresholds });
  assert.equal(step.alerts.length, 0);
  step = planAlerts({ readings: [reading(0.82)], state: step.state, thresholds });
  assert.deepEqual(step.alerts.map((a) => a.threshold), [0.8]);
  step = planAlerts({ readings: [reading(0.9)], state: step.state, thresholds });
  assert.equal(step.alerts.length, 0);
  step = planAlerts({ readings: [reading(0.96)], state: step.state, thresholds });
  assert.deepEqual(step.alerts.map((a) => a.threshold), [0.95]);
  step = planAlerts({ readings: [reading(0.99)], state: step.state, thresholds });
  assert.equal(step.alerts.length, 0);
});

test("alerts: a jump over both thresholds sends one alert for the highest and none later for the lower", () => {
  let step = planAlerts({ readings: [reading(0.97)], thresholds: [0.8, 0.95] });
  assert.deepEqual(step.alerts.map((a) => a.threshold), [0.95]);
  step = planAlerts({ readings: [reading(0.97)], state: step.state, thresholds: [0.8, 0.95] });
  assert.equal(step.alerts.length, 0);
});

test("alerts: the next window (a later reset time) starts again; a few seconds of jitter in the reset time do not", () => {
  const thresholds = [0.8];
  let step = planAlerts({ readings: [reading(0.9, "2026-10-22T12:00:00.000Z")], thresholds });
  assert.equal(step.alerts.length, 1);
  step = planAlerts({ readings: [reading(0.9, "2026-10-22T12:00:07.000Z")], state: step.state, thresholds });
  assert.equal(step.alerts.length, 0);
  step = planAlerts({ readings: [reading(0.9, "2026-10-22T17:00:00.000Z")], state: step.state, thresholds });
  assert.equal(step.alerts.length, 1);
});

test("alerts: a window with no reset time starts again once the use falls below the lowest threshold", () => {
  const thresholds = [0.8];
  let step = planAlerts({ readings: [reading(0.9, null)], thresholds });
  assert.equal(step.alerts.length, 1);
  step = planAlerts({ readings: [reading(0.95, null)], state: step.state, thresholds });
  assert.equal(step.alerts.length, 0);
  step = planAlerts({ readings: [reading(0.1, null)], state: step.state, thresholds });
  step = planAlerts({ readings: [reading(0.9, null)], state: step.state, thresholds });
  assert.equal(step.alerts.length, 1);
});

test("alerts: two people on one plan kind are two windows, and a reading that failed forgets nothing", () => {
  const a = reading(0.9, "2026-10-22T12:00:00.000Z", { providerId: "chatgpt", userId: "u1" });
  const b = reading(0.9, "2026-10-22T12:00:00.000Z", { providerId: "chatgpt", userId: "u2" });
  let step = planAlerts({ readings: [a, b], thresholds: [0.8] });
  assert.equal(step.alerts.length, 2);
  step = planAlerts({ readings: [], state: step.state, thresholds: [0.8] });
  step = planAlerts({ readings: [a, b], state: step.state, thresholds: [0.8] });
  assert.equal(step.alerts.length, 0);
});

test("thresholds default to 80% and 95%; the admins are told, a member is not", () => {
  assert.deepEqual(alertsOf({}), [...DEFAULT_SPEND_ALERTS]);
  assert.deepEqual(alertsOf({ spend: { alerts: [0.5] } }), [0.5]);
  const tenant = {
    access: { owner: "owner@example.com" },
    roles: [],
    inbox: { senders: [{ userId: "u1", email: "owner@example.com" }, { userId: "u2", email: "member@example.com" }] },
  };
  assert.deepEqual(adminRecipients(tenant), ["u1"]);
});

test("alerts: one person's two accounts of the same provider are two windows", () => {
  const first = reading(0.9, "2026-10-22T12:00:00.000Z", { providerId: "claude", kind: "subscription", userId: "u1", accountId: "claude-a.json" });
  const second = { ...first, accountId: "claude-b.json" };
  assert.notEqual(stateKey(first, first.limits[0]), stateKey(second, second.limits[0]));
  assert.equal(stateKey(first, first.limits[0]), "claude|u1|claude-a.json|5h");
  assert.equal(stateKey(reading(0.5), { id: "5h" }), "claude|a@example.com|5h");
  let step = planAlerts({ readings: [first, second], thresholds: [0.8] });
  assert.equal(step.alerts.length, 2);
  step = planAlerts({ readings: [first, second], state: step.state, thresholds: [0.8] });
  assert.equal(step.alerts.length, 0);
});

test("an account's alert goes to its owner alone; every other reading goes to the administrators", () => {
  const tenant = {
    access: { owner: "owner@example.com" },
    roles: [],
    inbox: { senders: [{ userId: "u1", email: "owner@example.com" }, { userId: "u2", email: "member@example.com" }] },
  };
  assert.deepEqual(recipientsOf(tenant, { kind: "subscription", userId: "u2" }), ["u2"]);
  assert.deepEqual(recipientsOf(tenant, { kind: "subscription", userId: null }), []);
  assert.deepEqual(recipientsOf(tenant, { kind: "api-key", userId: "u2" }), ["u1"]);
});
