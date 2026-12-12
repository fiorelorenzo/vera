import { test } from "node:test";
import assert from "node:assert/strict";
import { allowsModel, keyModelsFor, modelChoicesFor, modelsGranted, providerGrants, splitChoiceRef } from "./model-access.mjs";
import { normalizeGrants, normalizeWho } from "./model-grants.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const claude = { id: "claude", kind: "subscription", service: "claude", label: "Claude", models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }] };
const openai = { id: "openai", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5", label: "GPT-5" }, { id: "gpt-5-mini", label: "GPT-5 mini" }, { id: "gpt-5-nano", label: "GPT-5 nano" }] };
const tenant = (patch = {}) => ({
  access: { owner: "owner@example.com", member: { models: ["openai/gpt-5-nano"] } },
  roles: [
    { name: "sales", members: ["ann@example.com", "bob@example.com"], models: ["openai/gpt-5-mini"] },
    { name: "boss", members: ["boss@example.com"], admin: true, models: [] },
  ],
  models: { providers: [claude, openai] },
  ...patch,
});
const accounts = [
  { id: "a1.json", service: "claude", name: "Claude di Seaview", detail: "tech@example.com", grants: [{ who: "role:sales", models: ["sonnet"] }, { who: "ann@example.com", models: ["opus"] }] },
  { id: "a2.json", service: "claude", name: null, detail: "ann@example.com", grants: [{ who: "ann@example.com", models: ["*"] }] },
];

test("a grant is an email, a role or a service; a bare who is every model; a subset naming nothing is no grant", () => {
  assert.equal(normalizeWho(" Ann@Example.com "), "ann@example.com");
  assert.equal(normalizeWho("role: sales "), "role:sales");
  assert.equal(normalizeWho("service:Skills"), "service:skills");
  for (const bad of ["", "ann", "role:", "service:", 7, null]) assert.equal(normalizeWho(bad), null);
  assert.deepEqual(normalizeGrants(["a@example.com", { who: "a@example.com", models: ["x"] }, { w: "b@example.com", m: ["x", "y"] }, { who: "c@example.com", models: [] }]), [
    { who: "a@example.com", models: ["*"] },
    { who: "b@example.com", models: ["x", "y"] },
  ]);
});

test("one account given to two people with different models: each reads only their own", () => {
  const t = tenant();
  assert.deepEqual(modelsGranted(t, "bob@example.com", accounts[0].grants), { all: false, ids: new Set(["sonnet"]) });
  assert.deepEqual(modelsGranted(t, "ann@example.com", accounts[0].grants), { all: false, ids: new Set(["sonnet", "opus"]) }, "a person and their role add up");
  assert.equal(modelsGranted(t, "cat@example.com", accounts[0].grants), null);
  assert.equal(allowsModel(modelsGranted(t, "bob@example.com", accounts[0].grants), "opus"), false);
  assert.equal(allowsModel(modelsGranted(t, "bob@example.com", accounts[0].grants), "sonnet"), true);
  assert.equal(allowsModel(modelsGranted(t, "bob@example.com", accounts[0].grants), undefined), true, "no model named: any grant");
  assert.equal(allowsModel(null, undefined), false);
  assert.equal(allowsModel(modelsGranted(t, "ann@example.com", accounts[1].grants), "not-listed"), true, "a grant to every model reaches a model nothing lists");
});

test("the picker is one group per account or key, the models granted, a plan model naming its account", () => {
  const t = tenant();
  const bob = modelChoicesFor(t, "bob@example.com", { accounts });
  assert.deepEqual(bob.map((g) => [g.id, g.label, g.detail, g.models.map((m) => m.ref)]), [
    ["claude#a1.json", "Claude di Seaview", "tech@example.com", ["claude/sonnet#a1.json"]],
    ["openai", "OpenAI", null, ["openai/gpt-5-mini"]],
  ]);
  const ann = modelChoicesFor(t, "ann@example.com", { accounts });
  assert.deepEqual(ann.map((g) => [g.id, g.label, g.models.map((m) => m.id)]), [
    ["claude#a1.json", "Claude di Seaview", ["opus", "sonnet"]],
    ["claude#a2.json", "ann@example.com", ["opus", "sonnet"]],
    ["openai", "OpenAI", ["gpt-5-mini"]],
  ]);
  assert.deepEqual(ann[0].models.map((m) => m.alsoOn), [["ann@example.com"], ["ann@example.com"]], "with the switch on, a limit moves the turn to the other account that has the model");
  assert.deepEqual(modelChoicesFor(t, "ann@example.com", { accounts, autoSwitch: { claude: false } })[0].models.map((m) => m.alsoOn), [undefined, undefined]);
  assert.deepEqual(modelChoicesFor(t, "bob@example.com", { accounts })[0].models[0].alsoOn, undefined, "an account no other of the person's holds the model of says nothing");
});

test("an administrator has every model of every key and no plan account but the ones given to them; a stranger has nothing", () => {
  const t = tenant();
  assert.deepEqual(modelChoicesFor(t, "owner@example.com", { accounts }).map((g) => [g.id, g.models.length]), [["openai", 3]]);
  assert.deepEqual(modelChoicesFor(t, "boss@example.com", { accounts }).map((g) => g.id), ["openai"]);
  assert.deepEqual(modelChoicesFor(t, "nobody@example.com", { accounts }).map((g) => [g.id, g.models.map((m) => m.id)]), [["openai", ["gpt-5-nano"]]], "a person in no role holds the member role's list");
});

test("a key's role model lists are grants of those models to those roles, next to its own grants", () => {
  const t = tenant();
  assert.deepEqual(providerGrants(t, openai), [{ who: "role:sales", models: ["gpt-5-mini"] }, { who: "role:member", models: ["gpt-5-nano"] }]);
  const granted = { ...openai, grants: [{ who: "ann@example.com", models: ["gpt-5"] }, { who: "role:sales", models: ["gpt-5-nano"] }] };
  assert.deepEqual(keyModelsFor(t, "ann@example.com", granted), { all: false, ids: new Set(["gpt-5", "gpt-5-nano", "gpt-5-mini"]) });
  assert.deepEqual(keyModelsFor(t, "bob@example.com", granted), { all: false, ids: new Set(["gpt-5-nano", "gpt-5-mini"]) });
  assert.equal(providerGrants({ roles: [{ name: "r", models: ["*"] }] }, openai)[0].models[0], "*");
});

test("a stored reference names an account when the person picked one, and an old one means any of their accounts", () => {
  assert.deepEqual(splitChoiceRef("claude/opus#a1.json"), { providerId: "claude", modelId: "opus", accountId: "a1.json" });
  assert.deepEqual(splitChoiceRef("claude/opus"), { providerId: "claude", modelId: "opus", accountId: null });
  for (const bad of ["claude/opus#", "opus", 7, null]) assert.equal(splitChoiceRef(bad), null);
});

test("the tenant file takes grants on a key, not on a plan, for a person or a declared role and models the key lists", () => {
  const load = (mutate) => {
    const doc = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.example.yaml"), "utf8"));
    doc.access = { owner: "owner@example.com" };
    doc.roles = [{ name: "sales", capabilities: {}, members: ["a@example.com"] }];
    mutate(doc);
    const dir = mkdtempSync(join(tmpdir(), "model-access-"));
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(doc), "utf8");
    try {
      return { tenant: loadTenant(dir) };
    } catch (error) {
      return { error: String(error.message) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const withGrants = (grants) => load((t) => { t.models.providers[0].grants = grants; });
  const ok = withGrants([{ who: "role:sales", models: ["claude-sonnet-5"] }, { who: "a@example.com" }, { who: "role:member", models: ["*"] }]);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.tenant.models.providers[0].grants, [{ who: "role:sales", models: ["claude-sonnet-5"] }, { who: "a@example.com", models: ["*"] }, { who: "role:member", models: ["*"] }]);
  assert.match(withGrants([{ who: "role:ghost" }]).error, /no role is called "ghost"/);
  assert.match(withGrants([{ who: "A@example.com" }]).error, /not an email address/);
  assert.match(withGrants([{ who: "a@example.com", models: ["nope"] }]).error, /does not list/);
  assert.match(withGrants([{ who: "a@example.com" }, { who: "a@example.com" }]).error, /twice/);
  assert.match(withGrants([{ who: "service:skills" }]).error, /through its model/);
  assert.match(load((t) => { t.models.providers[0] = { id: "plan", kind: "subscription", service: "claude", label: "P", models: [{ id: "x", label: "X" }], grants: [] }; t.features = { ...t.features, subscriptionProxy: true }; t.voices = []; t.models.routing = { chat: "plan/x", memoryAgent: "plan/x" }; t.models.services = {}; }).error, /takes no grants/);
});
