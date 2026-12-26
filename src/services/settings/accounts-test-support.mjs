// Shared by the tests of the Accounts API: the people, a tenant with subscription providers, and a rig that wires `createAccounts` to a
// fake proxy (src/providers/fake-subscription-proxy.fixture.mjs) with a fake clock. Not a test file itself.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { MANAGEMENT_KEY_FILE, accountPrefix, poolNote, subscriptionPrefix } from "../../providers/subscription-proxy.mjs";
import { startFakeProxy } from "../../providers/fake-subscription-proxy.fixture.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../../secrets/identity-service.mjs";
import { createAccounts } from "./accounts.mjs";
import { openAudit } from "./audit.mjs";

export const IDENTITY_KEY = "k".repeat(32);
/** The installation's keys, and what a service of it checks an identity with. */
export const KEYS = testIdentity("homebase");
export const verifier = () => readServiceIdentityKey("homebase");
export const OWNER = { email: "owner@example.com", userId: "u-owner" };
export const ANN = { email: "ann@example.com", userId: "u-ann" };
export const BOB = { email: "bob@example.com", userId: "u-bob" };
export const CAT = { email: "cat@example.com", userId: "u-cat" };
export const DAN = { email: "dan@example.com", userId: "u-dan" };

/** Ann's role reaches a Claude model, Cat's every model, Dan one voice whose model is a ChatGPT one; Bob (a member, no models, no voice) reaches none. */
export const TENANT = {
  id: "example",
  features: { subscriptionProxy: true },
  access: { owner: OWNER.email, member: { models: [], voices: ["none"] } },
  roles: [
    { name: "claude-people", members: [ANN.email], models: ["claude/claude-opus-4-8"], voices: ["none"], grants: [] },
    { name: "everything", members: [CAT.email], models: ["*"], voices: ["none"], grants: [] },
    { name: "voice-people", members: [DAN.email], models: [], voices: ["helper"], grants: [] },
  ],
  models: {
    providers: [
      { id: "claude", kind: "subscription", service: "claude", label: "Claude", models: [{ id: "claude-opus-4-8", label: "Claude Opus 4.8" }, { id: "claude-sonnet-4-8", label: "Claude Sonnet 4.8" }] },
      { id: "chatgpt", kind: "subscription", service: "codex", label: "ChatGPT", models: [{ id: "gpt-5-codex", label: "GPT-5 Codex" }] },
      { id: "openai", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5", label: "GPT-5" }, { id: "gpt-5-mini", label: "GPT-5 mini" }], grants: [{ who: "role:everything", models: ["*"] }, { who: BOB.email, models: ["gpt-5-mini"] }] },
    ],
  },
  voices: [{ id: "helper", model: "chatgpt/gpt-5-codex" }, { id: "chat", model: "claude/claude-opus-4-8" }],
};

export const noted = (person) => pooled(person);
export const prefixOf = (person) => subscriptionPrefix(IDENTITY_KEY, person.userId);
/** An account of the pool: connected by `person`, given to `holders` (people, every model) or to explicit `grants`, with the account's own prefix `accountPrefixOf(name)`. */
export const pooled = (person, holders = [person], { name, grants } = {}) => poolNote({ uid: person.userId, email: person.email, name, grants: grants ?? holders.map((who) => ({ who: who.email, models: ["*"] })) });
export const accountPrefixOf = (name) => accountPrefix(IDENTITY_KEY, name);

export async function until(check, what = "the condition") {
  const end = Date.now() + 3000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function rig({ tenant = TENANT, key = true, ...options } = {}) {
  const proxy = await startFakeProxy();
  const dir = mkdtempSync(join(tmpdir(), "accounts-test-"));
  if (key) writeFileSync(join(dir, MANAGEMENT_KEY_FILE), "m".repeat(40));
  const audit = openAudit({ file: join(dir, "audit.jsonl"), keyFile: join(dir, "audit.key") });
  const clock = { at: Date.parse("2026-10-23T10:00:00Z") };
  const logged = [];
  const accounts = createAccounts({
    audit,
    tenantNow: async () => tenant,
    docNow: async () => tenant,
    can: (t, email, capability) => t !== null && realCan(t, email, capability),
    credentialRoot: () => dir,
    identityKey: () => IDENTITY_KEY,
    preferencesFile: join(dir, "account-preferences.json"),
    port: proxy.port,
    proxyAuthDir: () => join(dir, "auths"),
    pollMs: 5,
    now: () => clock.at,
    log: (line) => logged.push(line),
    ...options,
  });
  return {
    proxy,
    accounts,
    audit,
    clock,
    logged,
    dir,
    async done() {
      accounts.close();
      await proxy.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const callbackFor = (state, code) => `http://localhost:1455/auth/callback?code=${code}&state=${state}`;
