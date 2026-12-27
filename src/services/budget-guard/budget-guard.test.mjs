// The budget guard measures and logs, and tells people once per window: it never touches `docker` or a container (it used to pause Vera near the wall of a
// shared subscription and never does again). Every provider's windows and the alert that goes once per window are read against a fake subscription proxy (an in-process server
// answering the management API: src/providers/fake-subscription-proxy.fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./budget-guard.mjs";
import { readAccounts, readSpend } from "../../providers/spend-ledger.mjs";
import { MANAGEMENT_KEY_FILE, subscriptionPrefix } from "../../providers/subscription-proxy.mjs";
import { claudeUsage, codexUsage, startFakeProxy } from "../../providers/fake-subscription-proxy.fixture.mjs";

/** Points the guard's state directory at a scratch one, so a run writes its log nowhere real; `log()` reads what it wrote. */
async function withFakeEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), "fake-budget-guard-"));
  const stateDir = join(dir, "state");
  const logPath = join(stateDir, "vera-budget", "log");
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  try {
    await fn({ log: () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "") });
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

const TENANT = {
  id: "example",
  locale: { default: "en" },
  persona: { name: "Vera" },
  features: { subscriptionProxy: true },
  access: { owner: "owner@example.com" },
  roles: [],
  inbox: { senders: [{ userId: "u1", email: "owner@example.com" }, { userId: "u2", email: "member@example.com" }] },
  models: { providers: [{ id: "claude", kind: "subscription", service: "claude", label: "Claude plan" }, { id: "chatgpt", kind: "subscription", service: "codex", label: "ChatGPT plan" }] },
};
const noted = (uid, email) => JSON.stringify({ o: uid, e: email });
const PREFIX = (uid) => subscriptionPrefix("k".repeat(40), uid);
const MANAGEMENT_KEY = "m".repeat(40);

async function withWindowsEnv(fn) {
  const push = join(mkdtempSync(join(tmpdir(), "fake-head-")), "push");
  const clients = mkdtempSync(join(tmpdir(), "fake-clients-"));
  mkdirSync(join(clients, "example"), { recursive: true });
  writeFileSync(join(clients, "example", MANAGEMENT_KEY_FILE), MANAGEMENT_KEY);
  const proxy = await startFakeProxy({ managementKey: MANAGEMENT_KEY });
  const saved = { VERA_PUSH_STATE: process.env.VERA_PUSH_STATE, VERA_CLIENTS_DIR: process.env.VERA_CLIENTS_DIR, VERA_SUBSCRIPTION_PROXY_PORT: process.env.VERA_SUBSCRIPTION_PROXY_PORT };
  process.env.VERA_PUSH_STATE = push;
  process.env.VERA_CLIENTS_DIR = clients;
  process.env.VERA_SUBSCRIPTION_PROXY_PORT = String(proxy.port);
  try {
    await fn({ push, proxy, clients });
  } finally {
    for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
    await proxy.close();
    rmSync(push, { recursive: true, force: true });
    rmSync(clients, { recursive: true, force: true });
  }
}

test("windows: each person's accounts and the allowance are read, kept for the head, and an alert goes once per window to the account's owner only", async () => {
  await withFakeEnv(async () => {
    await withWindowsEnv(async ({ push, proxy }) => {
      const owners = proxy.add({ provider: "claude", email: "owner-claude@example.com", note: noted("u1", "owner@example.com"), prefix: PREFIX("u1") });
      const members = proxy.add({ provider: "codex", email: "member-codex@example.com", note: noted("u2", "member@example.com"), prefix: PREFIX("u2") });
      const second = proxy.add({ provider: "codex", email: "member-work@example.com", note: noted("u2", "member@example.com"), prefix: PREFIX("u2") });
      const nobodys = proxy.add({ provider: "claude", email: "free@example.com" });
      proxy.usage.set(owners, claudeUsage({ five: 0.5, week: 0.97, fiveResetsAt: "2026-10-22T18:00:00Z", weekResetsAt: "2026-10-28T09:00:00Z" }));
      proxy.usage.set(members, codexUsage({ five: 0.9, week: 0.1, fiveResetAt: Date.parse("2026-10-22T18:00:00Z") / 1000 }));
      proxy.usage.set(second, codexUsage({ five: 0.2, week: 0.3 }));
      proxy.usage.set(nobodys, claudeUsage({ five: 0.99, week: 0.99 }));
      const pushed = [];
      const deps = {
        tenant: { ...TENANT, locale: { default: "en", timezone: "Europe/Rome" }, spend: { perUser: { start: 1, refill: 10_000_000, interval: { value: 1, unit: "weeks" } } } },
        spend: async () => [{ userId: "u2", costUsd: 1 }],
        push: async (payload, opts) => pushed.push({ payload, opts }),
        now: () => Date.parse("2026-10-22T10:00:00Z"),
      };
      await run(deps);
      const windows = JSON.parse(readFileSync(join(push, "usage-windows.json"), "utf8"));
      assert.deepEqual(windows.readings.map((r) => [r.providerId, r.kind, r.userId, r.accountId ?? null]), [
        ["claude", "subscription", "u1", owners],
        ["chatgpt", "subscription", "u2", members],
        ["chatgpt", "subscription", "u2", second],
        ["spend", "api-key", "u2", null],
      ]);
      assert.deepEqual(windows.readings[0], {
        providerId: "claude",
        kind: "subscription",
        who: "owner@example.com",
        userId: "u1",
        accountId: owners,
        accountLabel: "owner-claude@example.com",
        service: "claude",
        limits: [{ id: "5h", usedFraction: 0.5, resetsAt: "2026-10-22T18:00:00.000Z" }, { id: "7d", usedFraction: 0.97, resetsAt: "2026-10-28T09:00:00.000Z" }],
      });
      // The owner's own weekly 0.97 goes to the owner. The member's account at 0.9 is past the first threshold alone, which is not told,
      // and the account nobody owns is not measured at all.
      assert.deepEqual(pushed.map((p) => [p.opts.userId, p.payload.from, p.payload.text]), [["u1", "Claude at 95%", "Weekly limit, resets Wednesday at 10:00."]]);
      assert.ok(pushed.every((p) => p.payload.path === "/settings?area=usage"));
      assert.equal(windows.readings.some((r) => r.accountId === nobodys), false);
      // A second reading in the same windows sends nothing.
      await run(deps);
      assert.equal(pushed.length, 1);
    });
  });
});

/** A `transactions` collection answering the guard's own aggregation over these rows: the `$match` operators it uses, then dollars per person. */
function ledgerOf(rows) {
  const holds = { $gte: (a, b) => a >= b, $lt: (a, b) => a < b, $in: (a, b) => b.includes(a), $nin: (a, b) => !b.includes(a), $ne: (a, b) => a !== b };
  const matches = (row, match) => Object.entries(match).every(([field, test]) => (typeof test === "string" ? row[field] === test : Object.entries(test).every(([operator, value]) => holds[operator](row[field], value))));
  const aggregate = (pipeline) => ({
    toArray: async () => {
      const credits = new Map();
      for (const row of rows.filter((each) => pipeline.every((stage) => !stage.$match || matches(each, stage.$match)))) credits.set(row.user, (credits.get(row.user) ?? 0) + Math.abs(row.tokenValue));
      return [...credits].map(([_id, sum]) => ({ _id, credits: sum }));
    },
  });
  return async () => ({ connect: async () => {}, close: async () => {}, db: () => ({ collection: () => ({ aggregate }) }) });
}

test("what a person's own key paid is in no budget reading and raises no alert", async () => {
  await withFakeEnv(async () => {
    const [ada, grace] = ["a".repeat(24), "b".repeat(24)];
    const row = (user, usd, extra = {}) => ({ user, tokenType: "completion", providerKind: "anthropic", tokenValue: -usd * 1e6, createdAt: new Date("2026-10-22T09:00:00Z"), tenantId: TENANT.id, ...extra });
    const rows = [row(ada, 1), row(ada, 20, { ownKey: true }), row(grace, 20, { ownKey: true })];
    const pushed = [];
    const measure = (ledger) =>
      run({
        tenant: { ...TENANT, features: {}, spend: { perUser: { start: 1, refill: 10_000_000, interval: { value: 1, unit: "weeks" } } } },
        spend: (period) => readSpend(period, { tenantId: TENANT.id, uri: "mongodb://head", connect: ledgerOf(ledger) }),
        accounts: async (ids) => ids,
        push: async (payload) => pushed.push(payload),
        now: () => Date.parse("2026-10-22T10:00:00Z"),
      });
    const readings = () => JSON.parse(readFileSync(join(process.env.XDG_STATE_HOME, "vera-budget", "windows.json"), "utf8")).readings.map((reading) => [reading.userId, reading.limits[0].usedFraction]);
    await measure(rows);
    assert.deepEqual(pushed, []);
    assert.deepEqual(readings(), [[ada, 0.1]]);
    // The same spend on the installation's key is read and told: the silence above is the own key's alone.
    await measure(rows.map(({ ownKey: _, ...billed }) => billed));
    assert.deepEqual(readings(), [[ada, 1], [grace, 1]]);
    assert.ok(pushed.length > 0);
  });
});

test("an empty answer about accounts is trusted only from a database that holds somebody", async () => {
  const head = (somebody) => async () => ({
    connect: async () => {},
    close: async () => {},
    db: () => ({ collection: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => somebody }) }),
  });
  const ids = ["a".repeat(24)];
  assert.deepEqual(await readAccounts(ids, { tenantId: "alpha", uri: "mongodb://head", connect: head({ _id: "x" }) }), []);
  await assert.rejects(readAccounts(ids, { tenantId: "alpha", uri: "mongodb://head", connect: head(null) }), /holds no account/);
});

test("a person the head no longer has is neither read about nor alerted again, though a source still names them", async () => {
  await withFakeEnv(async () => {
    const [ada, grace] = ["a".repeat(24), "b".repeat(24)];
    const pushed = [];
    const deps = {
      tenant: { ...TENANT, features: {}, spend: { perUser: { amountUsd: 1, interval: { value: 1, unit: "months" } } } },
      spend: async () => [{ userId: ada, costUsd: 5 }, { userId: grace, costUsd: 0.1 }],
      accounts: async (ids) => ids.filter((id) => id === grace),
      push: async (payload) => pushed.push(payload),
    };
    await run(deps);
    await run(deps);
    assert.deepEqual(pushed, []);
    const windows = JSON.parse(readFileSync(join(process.env.XDG_STATE_HOME, "vera-budget", "windows.json"), "utf8"));
    assert.deepEqual(windows.readings.map((reading) => reading.userId), [grace]);
  });
});

test("an alert about a person the head no longer has is forgotten, a passed-on account's included; nothing is forgotten while accounts cannot be read", async () => {
  await withFakeEnv(async () => {
    const [ada, grace] = ["a".repeat(24), "b".repeat(24)];
    const file = join(process.env.XDG_STATE_HOME, "vera-budget", "alerts.json");
    const sent = { window: null, sent: [0.95] };
    const held = { [`spend|${ada}|budget`]: sent, [`claude|${ada}|shared.json|5h`]: sent, [`spend|${grace}|budget`]: sent, "spend|someone@example.com|budget": sent };
    mkdirSync(join(process.env.XDG_STATE_HOME, "vera-budget"), { recursive: true });
    writeFileSync(file, JSON.stringify(held));
    const deps = { tenant: { ...TENANT, features: {} }, spend: async () => [], push: async () => {} };
    await run({ ...deps, accounts: async () => { throw new Error("the database does not answer"); } });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), held);
    await run({ ...deps, accounts: async (ids) => ids.filter((id) => id === grace) });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), [`spend|${grace}|budget`, "spend|someone@example.com|budget"]);
  });
});

test("windows: an account that cannot be read is logged unmeasured and the others stay; a push that failed is retried; no key or token is logged", async () => {
  await withFakeEnv(async ({ log }) => {
    await withWindowsEnv(async ({ push, proxy }) => {
      const good = proxy.add({ provider: "claude", email: "good@example.com", note: noted("u2", "member@example.com"), prefix: PREFIX("u2") });
      const bad = proxy.add({ provider: "codex", email: "bad@example.com", note: noted("u1", "owner@example.com"), prefix: PREFIX("u1") });
      proxy.usage.set(good, claudeUsage({ five: 0.97, week: 0.1, fiveResetsAt: "2026-10-22T18:00:00Z" }));
      proxy.usage.set(bad, new Error("rate limited"));
      let fail = true;
      const pushed = [];
      const deps = {
        tenant: TENANT,
        push: async (payload, opts) => {
          if (fail) throw new Error("push is down");
          pushed.push({ payload, opts });
        },
      };
      await run(deps);
      assert.match(log(), /alert claude\|u2\|claude-good@example\.com\.json\|5h[^\n]* not sent: push is down/);
      assert.match(log(), /unmeasured subscription codex who=owner@example\.com account=bad@example\.com the account's usage answered 429/);
      const windows = JSON.parse(readFileSync(join(push, "usage-windows.json"), "utf8"));
      assert.deepEqual(windows.readings.filter((r) => r.kind === "subscription").map((r) => r.accountId), [good]);
      fail = false;
      await run(deps);
      // The account's alert goes to its owner once the push is back, and only once.
      assert.deepEqual(pushed.map((p) => p.opts.userId), ["u2"]);
      await run(deps);
      assert.equal(pushed.length, 1);
      for (const secret of [MANAGEMENT_KEY, "$TOKEN$", "Bearer", PREFIX("u2")]) assert.equal(log().includes(secret), false, secret);
    });
  });
});

test("windows: a proxy that is off, has no key or does not answer leaves the other readings alone; the feature off never calls it", async () => {
  await withFakeEnv(async ({ log }) => {
    await withWindowsEnv(async ({ push, proxy, clients }) => {
      const read = () => JSON.parse(readFileSync(join(push, "usage-windows.json"), "utf8")).readings.map((r) => r.kind);
      const pushed = [];
      const base = { push: async (payload, opts) => pushed.push({ payload, opts }) };
      await run({ ...base, tenant: { ...TENANT, features: { subscriptionProxy: false } } });
      assert.deepEqual(read(), []);
      assert.equal(proxy.requests.length, 0);

      rmSync(join(clients, "example", MANAGEMENT_KEY_FILE));
      await run({ ...base, tenant: TENANT });
      assert.match(log(), /unmeasured subscription: the proxy's management key is not set up on this box/);
      assert.deepEqual(read(), []);

      writeFileSync(join(clients, "example", MANAGEMENT_KEY_FILE), MANAGEMENT_KEY);
      await proxy.close();
      await run({ ...base, tenant: TENANT });
      assert.match(log(), /unmeasured subscription the subscription proxy is not reachable/);
      assert.deepEqual(read(), []);
    });
  });
});

test("a sign-in whose renewal is refused is told once to its owner, its holders and the administrators; a passing failure says nothing", async () => {
  await withFakeEnv(async ({ log }) => {
    await withWindowsEnv(async ({ proxy }) => {
      const at = Date.parse("2026-10-22T14:10:00Z");
      const shared = JSON.stringify({ v: 2, o: "u2", e: "member@example.com", g: [{ who: "third@example.com", models: ["*"] }] });
      const gone = proxy.add({ provider: "claude", email: "gone@example.com", note: shared, prefix: PREFIX("u2") });
      const slow = proxy.add({ provider: "claude", email: "slow@example.com", note: noted("u1", "owner@example.com"), prefix: PREFIX("u1") });
      const fresh = proxy.add({ provider: "claude", email: "fresh@example.com", note: noted("u1", "owner@example.com"), prefix: PREFIX("u1") });
      for (const name of [gone, slow]) proxy.credentials.get(name).last_refresh = "2026-10-22T10:00:00Z";
      proxy.credentials.get(fresh).last_refresh = "2026-10-22T13:00:00Z";
      proxy.credentials.get(gone).refresh_error = 'token refresh failed with status 400: {"error": "invalid_grant", "error_description": "Refresh token expired"}';
      proxy.credentials.get(slow).refresh_error = "token refresh failed with status 529: overloaded";
      const pushed = [];
      const deps = {
        tenant: { ...TENANT, inbox: { senders: [...TENANT.inbox.senders, { userId: "u3", email: "third@example.com" }] } },
        push: async (payload, opts) => pushed.push({ payload, opts }),
        now: () => at,
      };
      await run(deps);
      await run(deps);
      assert.deepEqual(pushed.map((p) => p.opts.userId).sort(), ["u1", "u2", "u3"]);
      assert.deepEqual([pushed[0].payload.from, pushed[0].payload.text], ["Claude to reconnect", "It stops answering within a few hours."]);
      assert.equal(pushed[0].payload.path, "/settings?area=usage");
      assert.equal(proxy.requests.some((r) => r.path.endsWith("/credentials/refresh") && r.body.name === fresh), false);
      assert.match(log(), /sign-in needed claude account=gone@example\.com/);
    });
  });
});
