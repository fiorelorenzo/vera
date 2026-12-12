import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretStore } from "./secret-store.mjs";
import { createSecretRoute } from "./secret-route.mjs";
import { createBrowserGateRoute } from "./browser-gate-route.mjs";
import { classifyBrowserAction, matchedRules } from "./browser-gate.mjs";
import { profileRecipient } from "./profile-recipient.mjs";

const multi = {
  access: { owner: "owner@example.com", ownerUserId: "u-owner", member: {} },
  roles: [],
  servers: [
    { name: "browser", owner: "owner@example.com" },
    { name: "browser-bob", owner: "bob@example.com" },
    { name: "browser-eve", owner: "eve@example.com" },
    { name: "browser-nobody" },
  ],
  inbox: { senders: [{ name: "bob", tokenRef: "B", userId: "u-bob", email: "Bob@Example.com" }] },
};

test("a profile's recipient is its owner's user id: the owner's from access.ownerUserId, anyone else's from their inbox sender", () => {
  assert.deepEqual(profileRecipient(multi, "main"), { ok: true, userId: "u-owner" });
  assert.deepEqual(profileRecipient(multi, "bob"), { ok: true, userId: "u-bob" });
});

test("a profile with no owner, an owner with no known id, or no mount at all is refused rather than sent to someone else", () => {
  assert.match(profileRecipient(multi, "nobody").reason, /has no owner/);
  assert.match(profileRecipient(multi, "eve").reason, /no id for/);
  assert.match(profileRecipient(multi, "ghost").reason, /has no owner/);
});

function secretSetup(tenant, profile) {
  const sent = [];
  const store = createSecretStore({ audit: { append: () => "r" }, log: () => {} });
  const route = createSecretRoute({
    store,
    gate: { state: { listening: true, address: "100.64.0.9", port: 6190 } },
    profileForPort: async () => profile,
    recipientOf: (p) => profileRecipient(tenant, p),
    notifier: { create: async (n) => (sent.push(n), { gateId: "g", runId: null }), answered: async () => false, resolve: async () => {} },
    log: () => {},
    pollMs: 20,
  });
  return { route, sent };
}
const ask = { origin: "https://portal.example.test", nonce: "0123456789abcdef0123456789abcdef", fieldType: "password", label: "Login", reason: "log in", title: "Sign in", uid: "3_14", cdpPort: 9392, initiator: "person", runId: null, claimKey: "k".repeat(32) };

test("a password request for Bob's profile is asked of Bob, and one for a profile nobody can be asked about is refused", async () => {
  const bob = secretSetup(multi, "bob");
  assert.equal((await bob.route.request(ask)).ok, true);
  assert.equal(bob.sent[0].userId, "u-bob");
  const eve = secretSetup(multi, "eve");
  const refused = await eve.route.request(ask);
  assert.equal(refused.code, "noRecipient");
  assert.equal(eve.sent.length, 0);
});

test("a bot challenge on Bob's profile raises the handoff for Bob, and on a profile nobody owns raises nothing", async () => {
  const raised = [];
  const logFile = [];
  const route = createBrowserGateRoute({
    classify: classifyBrowserAction,
    matchedRules,
    audit: { append: (r) => (logFile.push(r), "id"), file: "/dev/null" },
    challengeCooldownMs: 0,
    challengeDeps: {
      profileForPort: async (port) => (port === 9391 ? "bob" : port === 9392 ? "nobody" : null),
      recipientOf: async (profile) => profileRecipient(multi, profile),
      raiseHandoff: async (a) => (raised.push(a), { granted: true, deadline: new Date(Date.now() + 3600_000).toISOString(), outcome: new Promise(() => {}) }),
    },
  });
  assert.equal((await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9391 })).raised, true);
  assert.equal(raised[0].userId, "u-bob");
  assert.equal((await route.challenge({ tool: "take_snapshot", signal: "marker:cloudflare", cdpPort: 9392 })).raised, false);
  assert.equal(raised.length, 1);
});
