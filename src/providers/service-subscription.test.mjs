// A service holds a subscription account like a person does (`service:<id>` among an account's holders): what it is given, what it is
// refused, and the request that goes out with the prefix of exactly the accounts given to it, against the fake proxy of the Accounts tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProxy } from "./fake-subscription-proxy.fixture.mjs";
import { API_KEY_FILE, MANAGEMENT_KEY_FILE, accountPrefix, poolNote } from "./subscription-proxy.mjs";
import { SERVICE_HOLDER_PREFIX, serviceHolder, serviceOfHolder } from "./model-providers.mjs";
import { ServiceUnavailableError, createServiceSubscription } from "./service-subscription.mjs";
import { CLAUDE_PLAN, serviceTenant } from "../tenant/tenant-service-models.fixture.mjs";

const IDENTITY_KEY = "k".repeat(32);
const MANAGEMENT_KEY = "m".repeat(40);
const CLIENT_KEY = "c".repeat(40);
const note = (holders) => poolNote({ uid: "u-owner", email: "owner@example.com", grants: holders.map((who) => ({ who, models: ["*"] })) });

async function rig({ writeKeys = true } = {}) {
  const proxy = await startFakeProxy({ managementKey: MANAGEMENT_KEY });
  const clients = mkdtempSync(join(tmpdir(), "service-subscription-"));
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6" });
  const root = join(clients, tenant.id);
  mkdirSync(root, { recursive: true });
  if (writeKeys) {
    writeFileSync(join(root, MANAGEMENT_KEY_FILE), MANAGEMENT_KEY);
    writeFileSync(join(root, API_KEY_FILE), CLIENT_KEY);
  }
  const subscription = (serviceId, extra = {}) => createServiceSubscription({ tenant, serviceId, clientsDir: () => clients, port: proxy.port, identityKey: () => IDENTITY_KEY, ...extra });
  return {
    proxy,
    tenant,
    clients,
    subscription,
    async done() {
      await proxy.close();
      rmSync(clients, { recursive: true, force: true });
    },
  };
}

test("a service holder is `service:<id>`, and only shared work has one: every job done for a person spends that person's accounts", () => {
  assert.equal(serviceHolder("memory"), "service:memory");
  assert.equal(SERVICE_HOLDER_PREFIX, "service:");
  assert.equal(serviceOfHolder("service:memory"), "memory");
  for (const retired of ["translation", "skills", "research"]) assert.equal(serviceOfHolder(serviceHolder(retired)), null, `the retired ${retired} holds nothing`);
  assert.equal(serviceOfHolder("service:titles"), null, "a title is made inside a person's turn: that person's plan pays");
  assert.equal(serviceOfHolder("service:nap"), null);
  assert.equal(serviceOfHolder("ann@example.com"), null);
});

test("the accounts are those given to the service, each with its own prefix, and nobody else's", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const ann = r.proxy.add({ provider: "claude", email: "ann@example.com", note: note(["ann@example.com"]) });
  const both = r.proxy.add({ provider: "claude", email: "team@example.com", note: note(["ann@example.com", serviceHolder("memory")]) });
  const memoryOnly = r.proxy.add({ provider: "claude", email: "tr@example.com", note: note([serviceHolder("memory")]) });
  r.proxy.add({ provider: "codex", email: "gpt@example.com", note: note([serviceHolder("memory")]) });
  r.proxy.add({ provider: "claude", email: "gone@example.com", note: note([serviceHolder("memory")]), status: "error" });
  r.proxy.add({ provider: "claude", email: "nobody@example.com", note: "" });

  const memory = await r.subscription("memory").prefixes("claude");
  assert.deepEqual([...memory].sort(), [accountPrefix(IDENTITY_KEY, both), accountPrefix(IDENTITY_KEY, memoryOnly)].sort(), "only signed-in Claude accounts that name the memory role");
  assert.ok(!memory.includes(accountPrefix(IDENTITY_KEY, ann)), "a person's account is not the service's");
  assert.deepEqual(await r.subscription("memory").prefixes("codex").then((list) => list.length), 1, "the ChatGPT plan has its own account");
});

test("no account given to the service fails closed with the reason, and an unset key or an unreachable proxy says so", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  r.proxy.add({ provider: "claude", email: "ann@example.com", note: note(["ann@example.com"]) });
  await assert.rejects(r.subscription("memory").prefixes("claude"), (err) => err instanceof ServiceUnavailableError && err.code === "no_account" && /"memory" service/.test(err.message) && /Settings/.test(err.message));

  const noKeys = await rig({ writeKeys: false });
  t.after(() => noKeys.done());
  assert.throws(() => noKeys.subscription("memory").apiKey(), (err) => err.code === "proxy_not_configured");
  await assert.rejects(noKeys.subscription("memory").prefixes("claude"), (err) => err.code === "proxy_not_configured");
  await assert.rejects(r.subscription("memory", { identityKey: () => null }).prefixes("claude"), (err) => err.code === "proxy_not_configured");

  const down = await rig();
  await down.proxy.close();
  t.after(() => rmSync(down.clients, { recursive: true, force: true }));
  await assert.rejects(down.subscription("memory").prefixes("claude"), (err) => err.code === "proxy_down");
});
