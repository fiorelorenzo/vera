// What the head may change in `models` and in the models a role may pick, and what it refuses, in words. Real tenant, real
// store, real vault; the executor is a recorder, the resolver answers public addresses unless a test says otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ADMIN, EDITOR, USERMGR, makeSettings } from "./test-support.mjs";
import { NEW_REF, editableRefs, managedRefs, writableRefs } from "./changes.mjs";
import { credentialWithheld } from "./secret-rules.mjs";
import { withheldReason } from "./secret-withheld.mjs";
import { modelProblems } from "./models.mjs";

// Invented per run, so no value that looks like a key is committed (gitleaks).
const KEY = `key-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}-abcdef`;
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

async function rejects(promise, { status, code, match }) {
  await assert.rejects(promise, (err) => {
    if (status !== undefined) assert.equal(err.status, status, `status ${err.status}: ${err.message}`);
    if (code !== undefined) assert.equal(err.code, code);
    if (match) assert.match([err.message, ...(err.problems ?? []).map((p) => p.message)].join("\n"), match);
    return true;
  });
}

const provider = (extra = {}) => ({ id: "local", kind: "openai-compatible", label: "Local", baseURL: "https://llm.example.com/v1", credential: "CONN_LOCAL_KEY", models: [{ id: "local-1", label: "Local one" }, { id: "local-2", label: "Local two", price: { input: 1, output: 3 } }], ...extra });
const addLocal = (extra) => ({
  ops: [
    { op: "set", path: ["credentials", "CONN_LOCAL_KEY"], value: "conn-local-key.secret" },
    { op: "append", path: ["models", "providers"], value: provider(extra) },
  ],
  credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: KEY }],
});
const config = async (s) => (await s.settings.state(ADMIN)).config;
const providerIndex = (cfg, id) => cfg.models.providers.findIndex((p) => p.id === id);

/** A tenant that already has the "local" provider, saved. */
async function withLocal(t, options) {
  const s = await makeSettings(options);
  t.after(s.cleanup);
  await s.settings.change(ADMIN, addLocal());
  return s;
}

test("models is the head's: an editor changes a label, a price and the default model, and the plan is render, up -d, sync", async (t) => {
  const s = await withLocal(t);
  const cfg = await config(s);
  const at = providerIndex(cfg, "local");
  const result = await s.settings.change(EDITOR, {
    ops: [
      { op: "set", path: ["models", "providers", at, "models", 0, "label"], value: "Local first" },
      { op: "set", path: ["models", "providers", at, "models", 0, "price"], value: { input: 0.5, output: 1.5 } },
      { op: "set", path: ["models", "routing", "memoryAgent"], value: "local/local-2" },
      { op: "set", path: ["models", "services", "titles", "model"], value: "local/local-1" },
      { op: "set", path: ["voices", 0, "model"], value: "local/local-1" },
    ],
  });
  assert.equal(result.restart, "render");
  // `veractl apply --class render --skip-sync` is `veractl up` up to the head running what was rendered; the sync follows the restarts, the doctor runs last.
  assert.deepEqual(result.job.steps.map((x) => x.spec).filter((x) => x.kind === "apply" || x.kind === "services"), [{ kind: "apply", class: "render", roles: false, doctor: false, sync: false }, { kind: "services", enable: [], disable: [] }, { kind: "apply", class: "sync", roles: false }, { kind: "apply", class: "doctor" }]);
  const saved = parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  assert.equal(saved.models.routing.memoryAgent, "local/local-2");
  assert.deepEqual(saved.models.providers[at].models[0].price, { input: 0.5, output: 1.5 });
  assert.equal(git(s.dir, "log", "-1", "--format=%an").trim(), "Ed Editor");
});

test("a provider and its key are one change: the key is sealed in the vault, named CONN_, never in the file, the answer or the audit", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const result = await s.settings.change(ADMIN, addLocal());
  assert.equal(result.restart, "render");
  const state = await s.settings.state(ADMIN);
  assert.deepEqual(state.config.models.providers.at(-1), provider());
  const row = state.credentials.find((c) => c.ref === "CONN_LOCAL_KEY");
  assert.deepEqual([row.set, row.source, row.editable], [true, "vault", true]);
  assert.deepEqual(row.usedBy, ["models.providers[1].credential"]);
  const onDisk = readFileSync(join(s.clients, "homebase", "conn-local-key.secret"), "utf8");
  assert.ok(onDisk.startsWith("vera-vault:v2:") && !onDisk.includes(KEY));
  for (const text of [JSON.stringify(result), JSON.stringify(state), readFileSync(join(s.state, "audit.jsonl"), "utf8"), readFileSync(join(s.dir, "tenant.yaml"), "utf8"), git(s.dir, "log", "-p", "-3")]) assert.ok(!text.includes(KEY));
});

test("changing a provider's key later replaces the value in place and re-renders", async (t) => {
  const s = await withLocal(t);
  const before = readFileSync(join(s.clients, "homebase", "conn-local-key.secret"), "utf8");
  const result = await s.settings.change(ADMIN, { credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: `${KEY}-two` }] });
  assert.equal(result.restart, "render");
  assert.notEqual(readFileSync(join(s.clients, "homebase", "conn-local-key.secret"), "utf8"), before);
});

test("an editor can change models but cannot add a provider or move where a key goes: that takes credentials.write", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await rejects(s.settings.change(EDITOR, addLocal()), { status: 403, match: /credentials\.write/ });
  await s.settings.change(ADMIN, addLocal());
  const at = providerIndex(await config(s), "local");
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["models", "providers", at, "baseURL"], value: "https://llm.example.com/v2" }] }), { status: 403, match: /credentials\.write/ });
});

test("a provider or a model that a voice, a routing entry or the title model still uses cannot be removed: the reason names who", async (t) => {
  const s = await withLocal(t);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "model"], value: "local/local-1" }, { op: "set", path: ["models", "services", "titles", "model"], value: "local/local-2" }, { op: "set", path: ["models", "routing", "chat"], value: "local/local-2" }] });
  const at = providerIndex(await config(s), "local");
  const head = await s.store.head();

  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", at] }] }), { status: 422, code: "invalid", match: /the voice "Aria" still uses local\/local-1, but the provider "Local" is removed by this change/ });
  const refusal = await s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", at] }] }).catch((e) => e);
  const who = refusal.problems.map((p) => p.message.split(" still uses")[0]).sort();
  assert.deepEqual(who, ["the chat model", "the title model", "the voice \"Aria\""]);

  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", at, "models", 1] }] }), { status: 422, match: /the title model still uses local\/local-2, but "Local" no longer lists that model/ });
  assert.equal(await s.store.head(), head);
  assert.equal(git(s.dir, "status", "--porcelain"), "");

  // Moving them first, in the same change, is fine.
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "model"], value: "claude/claude-opus-5" }, { op: "set", path: ["models", "services", "titles", "model"], value: "claude/claude-haiku-4-5-20251001" }, { op: "set", path: ["models", "routing", "chat"], value: "claude/claude-opus-5" }, { op: "unset", path: ["models", "providers", at] }] });
  assert.equal(ok.unchanged, false);
});

test("a service row is one change: setting its model, clearing it, and what the schema and the integrity rules say to a bad one", async (t) => {
  const s = await withLocal(t);
  // Set a service that had none: `skills` and `translation` take the provider's model, kept as a reference.
  const set = await s.settings.change(EDITOR, { ops: [{ op: "set", path: ["models", "services", "skills", "model"], value: "local/local-1" }, { op: "set", path: ["models", "services", "translation", "model"], value: "local/local-2" }] });
  assert.equal(set.restart, "render");
  const saved = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).models.services;
  assert.equal(saved().skills.model, "local/local-1");
  assert.equal(saved().translation.model, "local/local-2");

  // A service model must be a model some provider lists, and research one a provider with a native search tool.
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["models", "services", "skills", "model"], value: "local/nope" }] }), { status: 422, match: /services\.skills\.model "local\/nope" names model "nope"/ });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["models", "services", "research", "model"], value: "local/local-1" }] }), { status: 422, match: /services\.research needs a model on a provider with a native search tool/ });

  // A service still on a provider's model keeps the removal out, in its own words; clearing the row first makes it fine.
  const at = providerIndex(await config(s), "local");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", at, "models", 0] }] }), { status: 422, match: /the learner model still uses local\/local-1, but "Local" no longer lists that model/ });
  const cleared = await s.settings.change(EDITOR, { ops: [{ op: "unset", path: ["models", "services", "skills"] }] });
  assert.equal(cleared.unchanged, false);
  assert.equal(saved().skills, undefined);

  // The removed fields have no home: a change that tries to write one is refused as unknown.
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["models", "routing", "translation"], value: "local/local-1" }] }), { status: 422, match: /Unrecognized key/ });
});

test("what a role may pick is held too: the member role and a declared role block the removal of the model they list", async (t) => {
  const s = await withLocal(t);
  await s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access", "member", "models"], value: ["local/local-2"] }] });
  const at = providerIndex(await config(s), "local");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", at, "models", 1] }] }), { status: 422, match: /the member role still uses local\/local-2/ });
});

test("a kind whose required field is missing is refused in words", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const without = (field) => {
    const request = addLocal();
    delete request.ops[1].value[field];
    return request;
  };
  await rejects(s.settings.change(ADMIN, without("baseURL")), { status: 422, match: /"Local" needs an address/ });
  await rejects(s.settings.change(ADMIN, addLocal({ models: [] })), { status: 422, match: /"Local" needs at least one model/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: { id: "aws", kind: "bedrock", label: "AWS", models: [{ id: "eu.model", label: "M" }] } }] }), { status: 422, match: /"AWS" needs a region/ });
  const bare = addLocal();
  delete bare.ops[1].value.credential;
  await rejects(s.settings.change(ADMIN, bare), { status: 422, match: /"Local" needs a key/ });
});

test("a provider with no key yet is refused: its key is typed in the same change, or already set", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const noKey = { ...addLocal(), credentials: [] };
  await rejects(s.settings.change(ADMIN, noKey), { status: 422, match: /"Local" has no key yet: type its key in the same change/ });
  assert.equal(git(s.dir, "status", "--porcelain"), "");
});

test("an address must be a public https address: not http, not the machine, not its network, not a name that resolves inside it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const baseURL of ["http://llm.example.com/v1", "https://127.0.0.1/v1", "https://[::1]/v1", "https://169.254.169.254/latest", "https://192.168.1.5/v1", "https://box.internal/v1", "https://printer.local/v1"]) {
    await rejects(s.settings.change(ADMIN, addLocal({ baseURL })), { status: 403, match: /"Local": / });
  }
  const inside = await makeSettings({ resolveHost: async () => [{ address: "10.0.0.7", family: 4 }] });
  t.after(inside.cleanup);
  await rejects(inside.settings.change(ADMIN, addLocal()), { status: 403, match: /inside this machine/ });
  assert.equal(git(s.dir, "status", "--porcelain"), "");
  // A public one goes through, and a subscription takes no typed address at all (its endpoint is the installation's own proxy, rendered
  // from an install setting), so the address policy has nothing to exempt: a typed one is the schema's refusal, not a way round the policy.
  await s.settings.change(ADMIN, addLocal());
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "subscriptionProxy"], value: true }, { op: "append", path: ["models", "providers"], value: { id: "plan", kind: "subscription", service: "codex", label: "Plan", baseURL: "https://llm.example.com/v1", models: [{ id: "gpt-x", label: "GPT" }] } }] }), { status: 422, match: /does not take a baseURL/ });
});

test("moving a provider to another host would take its stored key there: only with the key typed again in the same change", async (t) => {
  const s = await withLocal(t);
  const at = providerIndex(await config(s), "local");
  const move = [{ op: "set", path: ["models", "providers", at, "baseURL"], value: "https://other.example.com/v1" }];
  await rejects(s.settings.change(ADMIN, { ops: move }), { status: 403, match: /its address moves to other\.example\.com, and it would take its stored key there/ });
  const same = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["models", "providers", at, "baseURL"], value: "https://llm.example.com/v2" }] });
  assert.equal(same.unchanged, false, "the same host keeps its key");
  const ok = await s.settings.change(ADMIN, { ops: move, credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: `${KEY}-new` }] });
  assert.equal(ok.unchanged, false);
});

test("a provider's key is a credential made for providers: never one the installation or a connector uses, and a new one is CONN_", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const ref of ["HINDSIGHT_API_KEY", "DISPATCH_API_KEY", "WATCH_API_KEY", "DISPATCH_INBOX_TOKEN"]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: provider({ credential: ref }) }] }), { status: 403, match: /belongs to the installation|already used by another/ });
  }
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: provider({ credential: "LINEAR_STUDIO_API_KEY" }) }] }), { status: 403, match: /already used by another provider or connector|belongs to the installation/ });
  await rejects(s.settings.change(ADMIN, { ...addLocal({ credential: "JWT_SECRET" }), ops: [{ op: "set", path: ["credentials", "JWT_SECRET"], value: "jwt.secret" }, { op: "append", path: ["models", "providers"], value: provider({ credential: "JWT_SECRET" }) }], credentials: [{ ref: "JWT_SECRET", action: "set", value: KEY }] }), { status: 403, match: /named CONN_/ });
  // Two providers never share a key: it would be sent to both hosts.
  await s.settings.change(ADMIN, addLocal());
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: provider({ id: "second", baseURL: "https://other.example.com/v1" }) }] }), { status: 403, match: /already used by another provider or connector; a provider has a key of its own/ });
});

test("the keys the head may write are the connectors' and the providers'", () => {
  const tenant = {
    servers: [{ name: "crm", transport: { kind: "streamable-http", url: "https://crm.example.com/mcp" }, auth: { kind: "header", ref: "CRM_KEY" } }],
    models: { providers: [{ id: "claude", kind: "anthropic" }, { id: "oai", kind: "openai", credential: "CONN_OAI_KEY" }, { id: "aws", kind: "bedrock" }, { id: "l", kind: "openai-compatible", credential: "CONN_L" }] },
    inbox: { senders: [] },
  };
  assert.deepEqual([...editableRefs(tenant)].sort(), ["ANTHROPIC_API_KEY", "CONN_L", "CONN_OAI_KEY", "CRM_KEY"]);
});

test("the OAuth client of company sign-in may be written from the head, but is never a key a machine may be leased", () => {
  const tenant = {
    auth: { kind: "oidc" },
    credentials: { OIDC_CLIENT_ID: "id.secret", OIDC_CLIENT_SECRET: "secret.secret", OPENID_SESSION_SECRET: "session.secret" },
    servers: [],
    models: { providers: [] },
    inbox: { senders: [] },
  };
  assert.deepEqual([...writableRefs(tenant)].sort(), ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"], "written from the head; the session secret is the operator's");
  assert.deepEqual([...writableRefs({ ...tenant, auth: { kind: "email-only" } })], [], "an email installation has no client to write");
  assert.deepEqual([...editableRefs(tenant)], [], "what a machine key or a sandbox may be leased is not widened by it");
  // The rule a secrets.write holder is held to when a typed secret names a credential: the client secret is withheld, whatever may write it.
  const rules = { credentials: tenant.credentials, managed: managedRefs(tenant), editable: editableRefs(tenant), personal: new Set(), newRef: NEW_REF };
  for (const ref of ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OPENID_SESSION_SECRET"]) assert.match(credentialWithheld(ref, rules), /is not the key of a connector or a model provider, so it is the operator's/, ref);
  assert.match(withheldReason(tenant, tenant, { credential: "OIDC_CLIENT_SECRET" }), /so it is the operator's and is not given to a machine/);
});

// ---- what a role may pick -----------------------------------------------------------------------------------------------------------------

test("roles[].models and access.member.models are users.manage's: a reference a provider lists, the admin role has none", async (t) => {
  const s = await withLocal(t);
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["access", "member", "models"], value: ["local/local-1"] }] }), { status: 403, match: /users\.manage/ });
  const ok = await s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access", "member", "models"], value: ["local/local-1", "claude/claude-sonnet-5"] }] });
  assert.equal(ok.restart, "render");
  assert.deepEqual((await config(s)).access.member.models, ["local/local-1", "claude/claude-sonnet-5"]);
  await rejects(s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access", "member", "models"], value: ["local/not-there"] }] }), { status: 422, match: /member models "local\/not-there" names model "not-there", which provider "local" does not list/ });
  await rejects(s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access", "member", "models"], value: ["ghost/model"] }] }), { status: 422, match: /names provider "ghost", which models.providers does not declare/ });

  const role = { name: "support", capabilities: {}, members: ["sam@example.com"], models: ["local/local-2"] };
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles"], value: [role] }] });
  assert.deepEqual((await config(s)).roles.at(-1).models, ["local/local-2"]);
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["roles"], value: { name: "boss", admin: true, members: ["boss@example.com"], models: ["local/local-1"], capabilities: {} } }] }), { status: 422, match: /admin role "boss" lists models, but its members may pick every model already/ });
});

// ---- the rules on their own ---------------------------------------------------------------------------------------------------------------

test("modelProblems: only what the change causes; a reference that never resolved is the schema's, not this change's", async () => {
  const base = { models: { providers: [{ id: "a", label: "A", kind: "openai", models: [{ id: "m1", label: "M1" }] }], routing: { chat: "a/m1", memoryAgent: "a/m1" }, services: { titles: { model: "a/m1" } } }, voices: [{ id: "v", label: "V", model: "ghost/x" }] };
  const after = JSON.parse(JSON.stringify(base));
  after.models.providers[0].models = [{ id: "m2", label: "M2" }];
  const out = await modelProblems({ before: base, after, managed: new Set(), newRef: /^CONN_/, checkUrl: async () => null });
  assert.deepEqual(out.integrity.map((p) => p.path).sort(), ["models.routing.chat", "models.routing.memoryAgent", "models.services.titles.model"], "the voice's ghost reference is not blamed on this change");
  assert.equal(out.needsCredentials, false);
  assert.deepEqual(out.policy, []);
});

test("the files a change leaves in the credentials folder hold no key in clear", async (t) => {
  const s = await withLocal(t);
  for (const name of readdirSync(join(s.clients, "homebase"))) assert.ok(!readFileSync(join(s.clients, "homebase", name), "utf8").includes(KEY), name);
});
