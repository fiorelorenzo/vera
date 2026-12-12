// LOR-811: whether a person's assignment can be given to omp on a compose install that serves its agents from the subscription pool, decided at the reservation through the
// Settings route as that person: omp is ready for someone who holds a usable account of either plan or when the installation gave it a key, and a person who has neither is refused,
// before anything is created, with the sentence that says to get an account given. The route is a recording stand-in (`usePoolRoute`).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "../../install/scaffold.mjs";

const OWNER = { userId: "u-owner", email: "owner@assistant.example.test" };
const home = mkdtempSync(join(tmpdir(), "dispatch-pool-"));
const tenantDir = join(home, "tenant");
const clients = join(home, "clients");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, ".local/state/agent-pickup/runs"), { recursive: true });

const tenant = buildTenant({ domain: "assistant.example.test", adminEmail: OWNER.email, adminUserId: OWNER.userId, features: "standard" });
tenant.features.subscriptionProxy = true;
tenant.features.settings = true;
tenant.credentials.SETTINGS_API_KEY ??= "settings.token";
// Ann is a person with a role that may give assignments; the owner may as an administrator.
tenant.roles = [{ name: "team", capabilities: {}, members: ["ann@example.com"], grants: ["dispatch.use"] }];
for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
  mkdirSync(dirname(join(tenantDir, rel)), { recursive: true });
  writeFileSync(join(tenantDir, rel), text);
}
mkdirSync(join(clients, tenant.id), { recursive: true });
Object.assign(process.env, {
  HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: clients,
  // The worker image every assignment runs in, as the compose service names it.
  ASSISTANT_AGENT_IMAGE: "assistant-worker:test", ASSISTANT_AGENT_NETWORK: "assistant-agents",
  ASSISTANT_AGENT_SOCKETS: join(home, "run-sockets"),
});
delete process.env.DISPATCH_DRY_RUN;
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");
after(() => rmSync(home, { recursive: true, force: true }));

const owner = { ...OWNER, isOwner: true, via: "identity" };
const ann = { userId: "u-ann", email: "ann@example.com", isOwner: false, via: "identity" };
/** What the Settings route says each person holds, and what it was asked: `held[uid] = { claude: bool, codex: bool }`. */
const held = {};
const asked = [];
/** What the route says a person holds that is not working: `unusable[uid] = { claude: [{ id, label, state, resetsAt }] }`. */
const unusable = {};
const route = {
  inspectSync: ({ userId, service }) => ({ accounts: [], autoSwitch: true, unavailable: unusable[userId]?.[service] ?? [] }),
  holdsSync: ({ userId, email, service }) => {
    asked.push({ userId, email, service });
    return held[userId]?.[service] === true;
  },
};
/** The picker keeps an answer for a couple of seconds; a test that changes what a person holds starts from none kept. */
const forget = () => dispatch.usePoolRoute(route);
forget();
/** The reservation's refusal of omp for this person, or null when it got past the choice of agent (a later step, with no repository here, is what stops it). */
const refusal = (caller = owner) => {
  try {
    dispatch.dispatchTask({ repo: "any", task: "do the thing", caller });
  } catch (err) {
    return /no account to spend|No worker image|not signed in/.test(err.message) ? err.message : null;
  }
  return null;
};

test("omp is ready for a person who holds an account of either plan, and the question is asked as that person and nobody else", () => {
  forget();
  asked.length = 0;
  held[OWNER.userId] = { claude: true, codex: false };
  assert.equal(refusal(), null);
  assert.ok(asked.length > 0 && asked.every((entry) => entry.userId === OWNER.userId && entry.email === OWNER.email), JSON.stringify(asked));
  assert.deepEqual([...new Set(asked.map((entry) => entry.service))].sort(), ["claude", "codex"]);
  forget();
  held[OWNER.userId] = { claude: false, codex: true };
  assert.equal(refusal(), null, "the ChatGPT plan is as good as the Claude plan");
});

test("a person who holds no account of either plan is refused at the reservation, with the way to get one, before a run exists", () => {
  forget();
  held[OWNER.userId] = { claude: false, codex: false };
  assert.match(refusal(), /omp has no account to spend for this person\. Ask an administrator to give you a Claude or a ChatGPT account under Settings, Models and accounts/);
  assert.throws(() => dispatch.dispatchResearch({ question: "what?", caller: owner }), /omp has no account to spend/);
});

test("a person whose only account is not usable right now is refused with that account named, not told none is given (LOR-823)", () => {
  forget();
  held[OWNER.userId] = { claude: false, codex: false };
  unusable[OWNER.userId] = { claude: [{ id: "acct", label: "tech@example.com", state: "expired", resetsAt: null }] };
  try {
    const message = refusal();
    assert.match(message, /omp has no account to spend for this person right now\. The Claude account given to you is not usable right now \(tech@example\.com is signed out and has to be signed in again\)/);
    assert.doesNotMatch(message, /none is given/);
    forget();
    delete unusable[OWNER.userId];
    assert.match(refusal(), /Ask an administrator to give you a Claude or a ChatGPT account/, "holding nothing still says to get one given");
  } finally {
    delete unusable[OWNER.userId];
  }
});

test("another person's accounts are not this person's: each caller is asked as themselves, and one without an identity's id is nobody's", () => {
  forget();
  held["u-ann"] = { claude: true, codex: false };
  held[OWNER.userId] = { claude: false, codex: false };
  asked.length = 0;
  assert.equal(refusal(ann), null);
  assert.match(refusal(owner), /no account to spend/, "Ann's account is not the owner's");
  assert.deepEqual([...new Set(asked.map((entry) => entry.userId))].sort(), ["u-ann", OWNER.userId]);
  asked.length = 0;
  const nameless = { email: "nobody@example.com", isOwner: false, via: "identity" };
  assert.match(refusal(nameless), /no account to spend/);
  assert.deepEqual(asked, [], "a person whose identity carries no id cannot be asked for, so none of the owner's is borrowed for them");
});

test("the installation's key still serves omp for a person with no account", () => {
  forget();
  const file = join(clients, tenant.id, tenant.credentials.ANTHROPIC_API_KEY);
  held[OWNER.userId] = { claude: false, codex: false };
  assert.match(refusal(), /no account to spend/, "no account and no key");
  writeFileSync(file, `sk-ant-${"k".repeat(20)}\n`);
  forget();
  try {
    assert.equal(refusal(), null, "API keys keep working for a person with no account");
  } finally {
    rmSync(file, { force: true });
  }
});
