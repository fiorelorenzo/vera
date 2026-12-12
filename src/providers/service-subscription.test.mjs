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
import { createModelGateway } from "./provider-gateway.mjs";
import { CLAUDE_PLAN, serviceTenant } from "../tenant/tenant-service-models.fixture.mjs";

const IDENTITY_KEY = "k".repeat(32);
const MANAGEMENT_KEY = "m".repeat(40);
const CLIENT_KEY = "c".repeat(40);
const note = (holders) => poolNote({ uid: "u-owner", email: "owner@example.com", grants: holders.map((who) => ({ who, models: ["*"] })) });

async function rig({ writeKeys = true } = {}) {
  const proxy = await startFakeProxy({ managementKey: MANAGEMENT_KEY });
  const clients = mkdtempSync(join(tmpdir(), "service-subscription-"));
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", skills: "claude-plan/claude-haiku-4-5", translation: "claude-plan/claude-haiku-4-5" });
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

test("a service holder is `service:<id>`, and only the services that run with no person can hold an account", () => {
  assert.equal(serviceHolder("translation"), "service:translation");
  assert.equal(SERVICE_HOLDER_PREFIX, "service:");
  for (const id of ["translation", "skills", "research"]) assert.equal(serviceOfHolder(serviceHolder(id)), id);
  assert.equal(serviceOfHolder("service:titles"), null, "a title is made inside a person's turn: that person's plan pays");
  assert.equal(serviceOfHolder("service:nap"), null);
  assert.equal(serviceOfHolder("ann@example.com"), null);
});

test("the prefixes are those of the accounts given to the service, each the account's own prefix, and nobody else's", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const ann = r.proxy.add({ provider: "claude", email: "ann@example.com", note: note(["ann@example.com"]) });
  const both = r.proxy.add({ provider: "claude", email: "team@example.com", note: note(["ann@example.com", serviceHolder("translation"), serviceHolder("skills")]) });
  const translationOnly = r.proxy.add({ provider: "claude", email: "tr@example.com", note: note([serviceHolder("translation")]) });
  r.proxy.add({ provider: "codex", email: "gpt@example.com", note: note([serviceHolder("translation")]) });
  r.proxy.add({ provider: "claude", email: "gone@example.com", note: note([serviceHolder("translation")]), status: "error" });
  r.proxy.add({ provider: "claude", email: "nobody@example.com", note: "" });

  const translation = await r.subscription("translation").prefixes("claude");
  assert.deepEqual([...translation].sort(), [accountPrefix(IDENTITY_KEY, both), accountPrefix(IDENTITY_KEY, translationOnly)].sort(), "only signed-in Claude accounts that name the translation service");
  assert.deepEqual(await r.subscription("skills").prefixes("claude"), [accountPrefix(IDENTITY_KEY, both)]);
  assert.ok(!translation.includes(accountPrefix(IDENTITY_KEY, ann)), "a person's account is not the service's");
  assert.deepEqual(await r.subscription("translation").prefixes("codex").then((list) => list.length), 1, "the ChatGPT plan has its own account");
});

test("no account given to the service fails closed with the reason, and an unset key or an unreachable proxy says so", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  r.proxy.add({ provider: "claude", email: "ann@example.com", note: note(["ann@example.com", serviceHolder("skills")]) });
  await assert.rejects(r.subscription("research").prefixes("claude"), (err) => err instanceof ServiceUnavailableError && err.code === "no_account" && /"research" service/.test(err.message) && /Settings/.test(err.message));

  const noKeys = await rig({ writeKeys: false });
  t.after(() => noKeys.done());
  assert.throws(() => noKeys.subscription("skills").apiKey(), (err) => err.code === "proxy_not_configured");
  await assert.rejects(noKeys.subscription("skills").prefixes("claude"), (err) => err.code === "proxy_not_configured");
  await assert.rejects(r.subscription("skills", { identityKey: () => null }).prefixes("claude"), (err) => err.code === "proxy_not_configured");

  const down = await rig();
  await down.proxy.close();
  t.after(() => rmSync(down.clients, { recursive: true, force: true }));
  await assert.rejects(down.subscription("skills").prefixes("claude"), (err) => err.code === "proxy_down");
});

test("end to end: the translation service's call carries the client key and the prefix of the account given to it, read live from the proxy", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const given = r.proxy.add({ provider: "claude", email: "svc@example.com", note: note([serviceHolder("translation")]) });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "toolu_1", name: "deliver_translation", input: { text: "Ciao" } }], stop_reason: "tool_use" }), text: async () => "" };
  };
  const gateway = createModelGateway(r.tenant, { readCredential: () => assert.fail("a plan reads no credential"), fetchImpl, subscriptionFor: (serviceId) => r.subscription(serviceId) });
  assert.deepEqual(await gateway.translate({ text: "Hello", targetLocale: "it" }), { text: "Ciao" });
  assert.equal(calls[0].url, `http://127.0.0.1:${r.proxy.port}/v1/messages`);
  assert.equal(calls[0].headers["x-api-key"], CLIENT_KEY);
  assert.equal(calls[0].body.tool_choice.name, "deliver_translation");
  assert.equal(calls[0].body.model, `${accountPrefix(IDENTITY_KEY, given)}/claude-haiku-4-5`);

  // The account is taken away from the service: the next call is refused, nothing is sent.
  const quiet = console.error;
  console.error = () => {};
  try {
    r.proxy.credentials.get(given).note = note([]);
    assert.deepEqual(await gateway.translate({ text: "Hello again", targetLocale: "it" }), { text: "Hello again" });
  } finally {
    console.error = quiet;
  }
  assert.equal(calls.length, 1);
});
