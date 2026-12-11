import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { accessForHead } from "./access-export.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The tenant example with `mutate` applied, loaded, or the load's error message. */
function load(mutate) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  mutate(tenant);
  const dir = mkdtempSync(join(tmpdir(), "tenant-access-"));
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(tenant), "utf8");
  try {
    return { tenant: loadTenant(dir) };
  } catch (error) {
    return { error: String(error.message) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const team = (t) => {
  t.access = { owner: "Owner@Example.com" };
};

test("access is required, and needs an owner, which is lowercased and an email", () => {
  assert.match(load((t) => { delete t.access; }).error, /access: Required/);
  assert.match(load((t) => { t.access = {}; }).error, /access\.owner/);
  assert.match(load((t) => { t.access = { owner: "not an email" }; }).error, /access\.owner must be an email/);
  assert.equal(load(team).tenant.access.owner, "owner@example.com");
  const head = accessForHead(load(team).tenant);
  assert.equal(head.owner, "owner@example.com");
  assert.deepEqual(head.member.grants, []);
  assert.ok(!("multiUser" in head), "the head is no longer told a flag");
});

test("access.multiUser is an unknown key: the single-user switch is gone", () => {
  assert.match(load((t) => { t.access = { owner: "owner@example.com", multiUser: true }; }).error, /Unrecognized key\(s\) in object: 'multiUser'/);
  assert.match(load((t) => { t.access = { owner: "owner@example.com", multiUser: false }; }).error, /multiUser/);
});

test("omp is the only coding agent: a tenant that names none loads, and one that still names the choice does not, and is told which key to delete (LOR-1111)", () => {
  assert.equal(load((t) => { delete t.dispatch; }).error, undefined);
  const bare = load((t) => { t.dispatch = { port: 8319 }; });
  assert.equal(bare.error, undefined);
  for (const key of ["harnesses", "defaultHarness"]) assert.equal(key in bare.tenant.dispatch, false);
  // The owner's live tenant shape.
  const live = load((t) => { t.dispatch = { harnesses: ["omp", "claude", "codex", "gemini"], defaultHarness: "omp" }; });
  assert.match(live.error, /dispatch\.harnesses was removed \(LOR-1111\): omp is the only coding agent.*Delete the key dispatch\.harnesses from tenant\.yaml/);
  assert.match(live.error, /Delete the key dispatch\.defaultHarness from tenant\.yaml/);
  assert.match(load((t) => { t.dispatch = { claudeConfigDir: "~/.claude-work" }; }).error, /Delete the key dispatch\.claudeConfigDir from tenant\.yaml/);
  assert.match(load((t) => { t.dispatch = { sandbox: "required" }; }).error, /dispatch\.sandbox was removed \(LOR-1127\): every assignment runs in a container of the worker image.*Delete the key dispatch\.sandbox from tenant\.yaml/);
});

test("roles carry grants, voices and connectors that must exist; the admin role carries none", () => {
  const ok = load((t) => {
    team(t);
    t.roles = [{ name: "sales", capabilities: {}, members: ["sam@example.com"], grants: ["dispatch.use", "browser.use"], voices: ["chat"], connectors: ["example-tracker"] }];
  });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.tenant.roles[0].grants, ["dispatch.use", "browser.use"]);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, grants: ["settings.reed"] }]; }).error, /grants/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, voices: ["ghost"] }]; }).error, /voice "ghost"/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, connectors: ["ghost"] }]; }).error, /connector "ghost"/);
  assert.match(load((t) => { team(t); t.access.member = { voices: ["ghost"] }; }).error, /access\.member lists voice "ghost"/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "boss", admin: true, capabilities: {}, grants: ["dispatch.use"] }]; }).error, /carries capability, system or section grants/);
});

test("a server may name its owner, lowercased, and a service of the installation cannot have one", () => {
  const owned = (t) => { t.servers.find((s) => s.name === "example-notes").owner = "Sam@Example.com"; };
  const ok = load(owned);
  assert.equal(ok.error, undefined);
  assert.equal(ok.tenant.servers.find((s) => s.name === "example-notes").owner, "sam@example.com");
  assert.deepEqual(accessForHead(ok.tenant).serverOwners, { "example-notes": "sam@example.com" });
});

test("a browser mount always names its owner", () => {
  const browser = (t) => {
    const server = t.servers.find((s) => s.name === "example-browser");
    server.name = "browser-sam";
    for (const voice of t.voices) voice.servers = voice.servers.map((n) => (n === "example-browser" ? "browser-sam" : n));
    return server;
  };
  assert.match(load((t) => { team(t); browser(t); }).error, /browser mount "browser-sam" has no owner/);
  assert.equal(load((t) => { team(t); browser(t).owner = "sam@example.com"; }).error, undefined);
  assert.match(load((t) => { browser(t); }).error, /browser mount "browser-sam" has no owner/);
});

test("memory scope user needs several users and the memory server, and not an owner", () => {
  assert.match(load((t) => { t.servers.find((s) => s.name === "example-tracker").scope = "user"; }).error, /supported for a personal memory server/);
});

test("the browser panel, dispatch and escalation are allowed under any sign-in", () => {
  const panel = (t) => {
    t.features.browser = true;
    t.features.escalation = true;
    t.features.dispatch = true;
    t.features.browserPanel = true;
    t.containerBrowser = { secretFile: "browser-master", voices: { chat: { port: 19700 } } };
  };
  const sso = (t) => {
    t.auth = { kind: "google-sso", allowedDomain: "acme.example.com" };
    t.credentials.GOOGLE_OIDC_CLIENT_ID = "google-oidc-client-id.secret";
    t.credentials.GOOGLE_OIDC_CLIENT_SECRET = "google-oidc-client-secret.secret";
  };
  const sharedLogin = load((t) => { panel(t); sso(t); });
  assert.equal(sharedLogin.error, undefined);
  assert.equal(sharedLogin.tenant.features.browserPanel, true);
});

test("pages and artifacts load (their documents are per person, and the head signs for both), and so do several inbox users for routine notices and the watcher", () => {
  const services = (t) => {
    t.features.pages = true;
    t.features.artifacts = true;
    t.credentials.PAGES_API_KEY = "pages.token";
    t.credentials.ARTIFACTS_API_KEY = "artifacts.token";
    t.servers.push(
      { name: "pages", chatMenu: false, timeout: 60000, identity: "example-user", transport: { kind: "streamable-http", url: "http://127.0.0.1:8325/mcp" }, auth: { kind: "header", header: "Authorization", ref: "PAGES_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "page_list", args: {} }, writeTools: ["page_create", "page_edit", "page_delete", "page_restore"] },
      { name: "artifacts", chatMenu: false, timeout: 60000, identity: "example-user", transport: { kind: "streamable-http", url: "http://127.0.0.1:8327/mcp" }, auth: { kind: "header", header: "Authorization", ref: "ARTIFACTS_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "list_artifacts", args: {} }, writeTools: ["close_artifact"] },
    );
  };
  const many = load((t) => { team(t); services(t); });
  assert.equal(many.error, undefined);
  assert.equal(many.tenant.features.pages, true);
  assert.equal(many.tenant.features.artifacts, true);
  assert.deepEqual(
    (({ pages, artifacts }) => ({ pages, artifacts }))(accessForHead(many.tenant).identityServers),
    { pages: "pages", artifacts: "artifacts" },
  );
  const inbox = (t) => {
    t.inbox = { senders: [{ name: "a", tokenRef: "A_TOKEN", userId: "u1" }, { name: "b", tokenRef: "B_TOKEN", userId: "u2" }] };
    t.credentials.A_TOKEN = "a.token";
    t.credentials.B_TOKEN = "b.token";
    t.features.routineNotify = true;
  };
  assert.equal(load(inbox).error, undefined);
  assert.equal(load((t) => { team(t); inbox(t); }).error, undefined);
});

test("what the head is told is the owner, the roles' grants and members, and the servers that belong to one person", () => {
  const { tenant } = load((t) => {
    team(t);
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["Boss@Example.com"] },
      { name: "sales", capabilities: {}, members: ["sam@example.com"], grants: ["dispatch.use"], voices: ["chat"], connectors: ["example-tracker"] },
    ];
  });
  const head = accessForHead(tenant);
  assert.equal(head.owner, "owner@example.com");
  assert.deepEqual(head.roles.map((r) => [r.name, r.admin, r.members, r.grants]), [
    ["ops", true, ["boss@example.com"], []],
    ["sales", false, ["sam@example.com"], ["dispatch.use"]],
  ]);
  assert.deepEqual(head.member, { grants: [], voices: ["*"], connectors: ["*"], models: [], voicePicker: false }, "no sections listed: none exported, every section; no models listed: the voice's own only; the voice picker is off");
  assert.equal(head.agents, "central");
  assert.doesNotMatch(JSON.stringify(head), /token|secret|key/i, "nothing secret is exported");
});

test("what a role may pick (LOR-699): references a provider lists, none on the admin role, exported to the head, and the same answer from capabilities.mjs", async () => {
  const { accessOf, modelsOf } = await import("./capabilities.mjs");
  const ok = load((t) => {
    team(t);
    t.access.member = { models: ["claude/claude-sonnet-5"] };
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["boss@example.com"] },
      { name: "sales", capabilities: {}, members: ["sam@example.com"], models: ["claude/claude-sonnet-5", "claude/claude-opus-5"] },
      { name: "support", capabilities: {}, members: ["lia@example.com"] },
    ];
  });
  assert.equal(ok.error, undefined);
  const head = accessForHead(ok.tenant);
  assert.deepEqual(head.member.models, ["claude/claude-sonnet-5"]);
  assert.deepEqual(head.roles.map((r) => r.models), [[], ["claude/claude-sonnet-5", "claude/claude-opus-5"], []], "the admin role lists none, an unset list is empty: the voice's own model only");
  const asked = (email) => modelsOf(ok.tenant, email);
  assert.deepEqual(asked("owner@example.com"), ["*"]);
  assert.deepEqual(asked("boss@example.com"), ["*"]);
  assert.deepEqual(asked("sam@example.com"), ["claude/claude-sonnet-5", "claude/claude-opus-5"]);
  assert.deepEqual(asked("lia@example.com"), []);
  assert.deepEqual(asked("nobody@example.com"), ["claude/claude-sonnet-5"], "a person in no role holds the member role's list");
  assert.deepEqual(accessOf(ok.tenant, "sam@example.com").models, ["claude/claude-sonnet-5", "claude/claude-opus-5"]);

  assert.match(load((t) => { team(t); t.access.member = { models: ["claude/not-a-model"] }; }).error, /member models "claude\/not-a-model" names model "not-a-model", which provider "claude" does not list/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, models: ["ghost/x"] }]; }).error, /role "sales" models "ghost\/x" names provider "ghost", which models.providers does not declare/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, models: ["nonsense"] }]; }).error, /is not a model reference/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "boss", admin: true, capabilities: {}, members: ["b@example.com"], models: ["claude/claude-opus-5"] }]; }).error, /admin role "boss" lists models, but its members may pick every model already/);
});

test("the voice picker (LOR-761): off for every role and the member role by default, a switch of each role, the admin role's too, exported and answered the same by capabilities.mjs", async () => {
  const { accessOf, canPickVoice } = await import("./capabilities.mjs");
  const plain = load((t) => {
    team(t);
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["boss@example.com"] },
      { name: "sales", capabilities: {}, members: ["sam@example.com"] },
    ];
  });
  assert.equal(plain.error, undefined);
  assert.equal(plain.tenant.access.member.voicePicker, false, "the member role defaults to no picker");
  assert.deepEqual(plain.tenant.roles.map((r) => r.voicePicker), [false, false], "every role defaults to no picker, the admin role too");
  for (const who of ["owner@example.com", "boss@example.com", "sam@example.com", "nobody@example.com"]) assert.equal(canPickVoice(plain.tenant, who), false, who);

  const on = load((t) => {
    team(t);
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["boss@example.com", "owner@example.com"], voicePicker: true },
      { name: "sales", capabilities: {}, members: ["sam@example.com"], voicePicker: true },
      { name: "support", capabilities: {}, members: ["lia@example.com"] },
    ];
  });
  assert.equal(on.error, undefined, "the admin role may carry the switch");
  const head = accessForHead(on.tenant);
  assert.deepEqual(head.roles.map((r) => [r.name, r.voicePicker]), [["ops", true], ["sales", true], ["support", false]]);
  assert.equal(head.member.voicePicker, false);
  assert.equal(canPickVoice(on.tenant, "owner@example.com"), true, "the owner is in the administrator role and follows its switch");
  assert.equal(canPickVoice(on.tenant, "boss@example.com"), true);
  assert.equal(canPickVoice(on.tenant, "sam@example.com"), true);
  assert.equal(canPickVoice(on.tenant, "lia@example.com"), false, "a role with it off shows no picker beside one with it on");
  assert.equal(canPickVoice(on.tenant, "nobody@example.com"), false, "a person in no role follows the member role");
  assert.equal(accessOf(on.tenant, "sam@example.com").voicePicker, true);

  const member = load((t) => { team(t); t.access.member = { voicePicker: true }; });
  assert.equal(member.error, undefined);
  assert.equal(accessForHead(member.tenant).member.voicePicker, true);
  assert.equal(canPickVoice(member.tenant, "nobody@example.com"), true);
  assert.equal(canPickVoice(member.tenant, "owner@example.com"), true, "an owner in no role follows the member role: list them in a role to give them a switch of their own");

  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, voicePicker: "yes" }]; }).error, /voicePicker/);
});

test("a role no longer lists coding agents: a file that does says which key to delete (LOR-1111)", () => {
  const withRoles = (extra, member = {}) => (t) => {
    team(t);
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["boss@example.com"] },
      { name: "coders", capabilities: {}, members: ["cody@example.com"], ...extra },
    ];
    t.access.member = member;
  };
  assert.equal(load(withRoles({})).error, undefined);
  assert.match(load(withRoles({ agents: ["codex"] })).error, /Delete the key roles\[1\]\.agents from tenant\.yaml/);
  assert.match(load(withRoles({ defaultAgent: "codex" })).error, /Delete the key roles\[1\]\.defaultAgent from tenant\.yaml/);
  assert.match(load(withRoles({}, { agents: ["omp"] })).error, /Delete the key access\.member\.agents from tenant\.yaml/);
  assert.match(load(withRoles({}, { defaultAgent: "omp" })).error, /Delete the key access\.member\.defaultAgent from tenant\.yaml/);
});

test("a shared sign-in loads with the delegation and question services: they are role-based like every other capability", () => {
  const sso = (t) => {
    t.auth = { kind: "google-sso", allowedDomain: "acme.example.com" };
    t.credentials.GOOGLE_OIDC_CLIENT_ID = "google-oidc-client-id.secret";
    t.credentials.GOOGLE_OIDC_CLIENT_SECRET = "google-oidc-client-secret.secret";
    t.features.dispatch = true;
  };
  assert.doesNotMatch(load(sso).error ?? "", /features\.dispatch is refused/);
  assert.doesNotMatch(load((t) => { sso(t); team(t); }).error ?? "", /features\.dispatch is refused/);
});

test("sections and the agents setting: the schema accepts the closed lists and refuses the rest, and an unset list is no key", () => {
  const ok = load((t) => {
    team(t);
    t.access.agents = "personal";
    t.access.member = { sections: ["skills", "files"] };
    t.roles = [
      { name: "ops", admin: true, capabilities: {}, members: ["boss@example.com"] },
      { name: "sales", capabilities: {}, members: ["sam@example.com"], sections: [] },
      { name: "support", capabilities: {}, members: ["lia@example.com"] },
    ];
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.tenant.access.agents, "personal");
  assert.deepEqual(ok.tenant.roles[1].sections, [], "an empty list is a person who sees chats only");
  assert.equal(ok.tenant.roles[2].sections, undefined, "unset stays unset: the default is every section");
  const head = accessForHead(ok.tenant);
  assert.deepEqual(head.member.sections, ["skills", "files"]);
  assert.deepEqual(head.roles.map((r) => r.sections), [undefined, [], undefined]);
  assert.ok(!("sections" in head.roles[2]), "an unset list is not a key in what the head is told");
  assert.equal(head.agents, "personal");
  assert.match(load((t) => { team(t); t.access.agents = "everyone"; }).error, /access\.agents/);
  assert.match(load((t) => { team(t); t.access.member = { sections: ["billing"] }; }).error, /sections/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "sales", capabilities: {}, sections: ["memory", "billing"] }]; }).error, /sections/);
  assert.match(load((t) => { team(t); t.roles = [{ name: "boss", admin: true, capabilities: {}, sections: ["files"] }]; }).error, /carries capability, system or section grants/);
});

test("with access.agents central, a role naming the builder or the marketplace bit is refused; with personal it is not", () => {
  const role = (capabilities) => (t) => { team(t); t.roles = [{ name: "sales", capabilities }]; };
  assert.match(load(role({ AGENTS: ["USE", "CREATE"] })).error, /AGENTS\.CREATE, but access\.agents is "central"/);
  assert.match(load(role({ MARKETPLACE: ["USE"] })).error, /MARKETPLACE\.USE, but access\.agents is "central"/);
  assert.equal(load(role({ AGENTS: ["USE"] })).error, undefined);
  assert.equal(load((t) => { role({ AGENTS: ["USE", "CREATE"], MARKETPLACE: ["USE"] })(t); t.access.agents = "personal"; }).error, undefined);
});

test("a voice may name its owner, mounts only that person's servers and the installation's services, and a shared voice cannot spawn it (LOR-1122)", () => {
  const owned = (t) => {
    t.servers.find((s) => s.name === "example-notes").owner = "Sam@Example.com";
    const voice = t.voices.find((v) => v.id === "support");
    voice.owner = "Sam@Example.com";
    voice.servers = ["example-notes"];
    delete t.voices.find((v) => v.id === "chat").subagents;
  };
  const ok = load(owned);
  assert.equal(ok.error, undefined);
  assert.equal(ok.tenant.voices.find((v) => v.id === "support").owner, "sam@example.com");
  assert.deepEqual(accessForHead(ok.tenant).voiceOwners, { support: "sam@example.com" });
  assert.match(load((t) => { owned(t); t.servers.find((s) => s.name === "example-notes").owner = "lee@example.com"; }).error, /voice "support" belongs to sam@example.com and mounts "example-notes", which belongs to lee@example.com/);
  assert.match(load((t) => { owned(t); delete t.servers.find((s) => s.name === "example-notes").owner; }).error, /mounts "example-notes", which is shared: a personal voice mounts servers owned by the same person/);
  assert.match(load((t) => { owned(t); t.voices.find((v) => v.id === "chat").subagents = { childVoices: ["support"], allowSelf: false }; }).error, /child voice "support", which belongs to sam@example.com/);
  assert.match(load((t) => { t.voices[0].owner = "not an email"; }).error, /a voice owner must be an email address/);
});
