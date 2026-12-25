import { identityServers } from "./access-export.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant, TenantSchema } from "./tenant.mjs";
import { mergeValues } from "./service-values.mjs";
import { enabledServices } from "../install/service-spec.mjs";
import { serviceModelRef } from "../providers/model-providers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Writes `content` as `<tmp>/tenant.yaml` in a fresh temp dir and returns the dir. */
function tenantDirWith(content) {
  const dir = mkdtempSync(join(tmpdir(), "tenant-test-"));
  writeFileSync(join(dir, "tenant.yaml"), content, "utf8");
  return dir;
}

// The mounts today's constants actually produce, written from
// src/render/sync-agents.mjs's VOICE_OF. This is the independent source of truth the fixture
// is checked against: if the fixture and this object ever disagree, one of them drifted.
const EXPECTED_VOICE_OF = {
  // The one personal memory server is mounted by the chat voice and by the client voice, which says it works for `acme`.
  memory: ["chat", "acme"],
  dispatch: ["chat"],
  "team-memory": ["chat"],
  "gws-personal": ["chat"],
  meetings: ["chat"],
  "linear-homebase": ["chat"],
  "linear-studio": ["chat"],
  browser: ["chat"],
  // Not in sync-agents.mjs's constant (it predates the watch server); the fixture mounts
  // it on chat alone, which is what a watch being the owner's standing fetch needs.
  watch: ["chat"],
  "gws-acme": ["acme"],
  "linear-acme": ["acme"],
  "jira-acme": ["acme"],
  "slack-acme": ["acme"],
  "staffhub-acme": ["acme"],
  "browser-studio": ["studio"],
};

/** Inverts `tenant.voices[].servers` back into today's `server -> voices` shape. */
function invertVoiceServers(tenant) {
  const out = {};
  for (const voice of tenant.voices) {
    for (const server of voice.servers) {
      (out[server] ??= []).push(voice.id);
    }
  }
  return out;
}

test("tenant.example.yaml validates", () => {
  const raw = readFileSync(join(HERE, "tenant.example.yaml"), "utf8");
  const dir = tenantDirWith(raw);
  try {
    const tenant = loadTenant(dir);
    assert.equal(tenant.id, "example");
    assert.equal(tenant.voices.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tenant.homebase.fixture.yaml validates", () => {
  const raw = readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8");
  const dir = tenantDirWith(raw);
  try {
    const tenant = loadTenant(dir);
    assert.equal(tenant.id, "homebase");
    assert.equal(tenant.voices.length, 3);
    assert.equal(tenant.servers.length, 15);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("homebase fixture's voices inverted equals today's VOICE_OF", () => {
  const raw = readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8");
  const dir = tenantDirWith(raw);
  try {
    const tenant = loadTenant(dir);
    const inverted = invertVoiceServers(tenant);
    assert.deepEqual(Object.keys(inverted).sort(), Object.keys(EXPECTED_VOICE_OF).sort());
    for (const server of Object.keys(EXPECTED_VOICE_OF)) {
      assert.deepEqual(inverted[server].sort(), EXPECTED_VOICE_OF[server].sort(), `server "${server}"`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown top-level key fails the load, naming the key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.notInTheSchema = true;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /notInTheSchema/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown nested key fails the load, naming the key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.persona.middleName = "typo'd in";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /middleName/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Linear API key value anywhere in the file is rejected", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.welcome = "lin_api_thisisnotarealtokenbutshapedlikeone";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /credential-shaped value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a staffhub personal token value is rejected even inside a comment", () => {
  const raw = readFileSync(join(HERE, "tenant.example.yaml"), "utf8");
  const dir = tenantDirWith(`${raw}\n# thpt_leakedbyaccident\n`);
  try {
    assert.throws(() => loadTenant(dir), /credential-shaped value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server's header auth referencing an undefined credential fails", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers[0].auth.ref = "SOME_UNDEFINED_REF";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /SOME_UNDEFINED_REF/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stdio server's env referencing an undefined credential fails, naming the ref", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers.find((s) => s.transport.kind === "stdio").transport.env = { DSN: "SOME_UNDEFINED_REF" };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /SOME_UNDEFINED_REF/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an inbox sender referencing an undefined credential fails, naming the ref", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.inbox = { senders: [{ name: "dispatch", tokenRef: "SOME_UNDEFINED_REF", userId: "000000000000000000000001" }] };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /SOME_UNDEFINED_REF/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an inbox sender whose credential ref exists loads fine", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.credentials.DISPATCH_INBOX_TOKEN = "dispatch-inbox.token";
  tenant.inbox = { senders: [{ name: "dispatch", tokenRef: "DISPATCH_INBOX_TOKEN", userId: "000000000000000000000001" }] };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    const loaded = loadTenant(dir);
    assert.deepEqual(loaded.inbox.senders, [{ name: "dispatch", tokenRef: "DISPATCH_INBOX_TOKEN", userId: "000000000000000000000001" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inbox is optional: a tenant that omits it entirely still loads", () => {
  const raw = readFileSync(join(HERE, "tenant.example.yaml"), "utf8");
  const dir = tenantDirWith(raw);
  try {
    assert.equal(loadTenant(dir).inbox, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inbox.senders rejects an empty list rather than silently disabling the route", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.inbox = { senders: [] };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a voice mounting an undefined server fails", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.voices[0].servers.push("does-not-exist");
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /does-not-exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a voice mounting a feature-gated server whose feature is off fails, naming voice, server and feature", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  // "chat" mounts "memory", a memory server gated by the "memory" feature (`featureOf` in tenant.mjs).
  tenant.features.memory = false;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /voice "chat" mounts server "memory" whose feature "memory" is off/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// memory servers are told by field, not by name.
function homebaseWith(mutate) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  mutate(tenant);
  return tenantDirWith(stringifyYaml(tenant));
}
function loadFails(mutate, pattern) {
  const dir = homebaseWith(mutate);
  try {
    assert.throws(() => loadTenant(dir), pattern);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function loads(mutate) {
  const dir = homebaseWith(mutate);
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const server = (tenant, name) => tenant.servers.find((entry) => entry.name === name);
/** The fixture's one memory server, renamed everywhere a voice names it (the mount, `keep`, the eager keys). */
function renameMemory(t, to) {
  server(t, "memory").name = to;
  for (const voice of t.voices) {
    voice.servers = voice.servers.map((n) => (n === "memory" ? to : n));
    if (voice.keep.memory) {
      voice.keep[to] = voice.keep.memory.map((tool) => tool.replace("_mcp_memory", `_mcp_${to}`));
      delete voice.keep.memory;
    }
    voice.eager = voice.eager.map((tool) => tool.replace("_mcp_memory", `_mcp_${to}`));
  }
}
/** The fixture without its personal memory server and every mount of it. */
function dropMemory(t) {
  t.servers = t.servers.filter((s) => s.name !== "memory");
  for (const voice of t.voices) {
    voice.servers = voice.servers.filter((n) => n !== "memory");
    delete voice.keep.memory;
    voice.eager = voice.eager.filter((tool) => !tool.endsWith("_mcp_memory"));
  }
}

test("a personal memory server must be scope user and mount one bank", () => {
  loadFails((t) => { server(t, "memory").scope = "install"; }, /personal memory server "memory" must be scope: user/);
  loadFails((t) => { server(t, "memory").transport.url = "http://127.0.0.1:8333/mcp/"; }, /must mount one bank/);
  loadFails((t) => { server(t, "memory").transport.url = "http://127.0.0.1:8333/mcp/a/b/"; }, /must mount one bank/);
});

test("a group memory server is install scope with a fixed bank and asks for every tool it does not list as a read", () => {
  loadFails((t) => { server(t, "team-memory").scope = "user"; }, /group memory server "team-memory" is shared by the whole installation/);
  loadFails((t) => { server(t, "team-memory").transport.url = "http://127.0.0.1:8333/mcp/"; }, /one fixed bank/);
  loadFails((t) => { delete server(t, "team-memory").gateUnclassified; delete server(t, "team-memory").readTools; }, /must set gateUnclassified: true/);
  loadFails((t) => { server(t, "team-memory").readTools.push("retain"); }, /lists "retain" in readTools, which is not a Hindsight read tool/);
  loadFails((t) => { server(t, "team-memory").readTools.push("delete_bank"); }, /"delete_bank"/);
  // Hindsight 1.2.1 renamed the knowledge tools to page tools: the new names are reads, and a name only 0.9.2 had is no tool of the pinned image.
  loads((t) => { server(t, "team-memory").readTools.push("search_pages", "get_page_tree", "get_page"); });
  loadFails((t) => { server(t, "team-memory").readTools.push("get_knowledge_page"); }, /"get_knowledge_page" in readTools, which is not a Hindsight read tool/);
  const tenant = loads(() => {});
  assert.equal(server(tenant, "team-memory").gateUnclassified, true);
  assert.deepEqual(server(tenant, "team-memory").readTools, ["recall", "reflect", "list_memories", "get_memory", "list_tags"]);
});

test("a memory server mounts the bank its identity names; the group bank is no one's personal bank", () => {
  loadFails((t) => { server(t, "team-memory").identity = "other-team"; }, /mounts bank "team-homebase" but its identity is "other-team"/);
  loadFails((t) => { server(t, "memory").identity = "elsewhere"; }, /"memory" mounts bank "homebase" but its identity is "elsewhere"/);
  loadFails((t) => { server(t, "team-memory").identity = "homebase"; server(t, "team-memory").transport.url = "http://127.0.0.1:8333/mcp/homebase/"; }, /group memory server "team-memory" must not have the identity "homebase"/);
  loadFails((t) => { server(t, "team-memory").identity = "homebase-team"; server(t, "team-memory").transport.url = "http://127.0.0.1:8333/mcp/homebase-team/"; }, /must not have the identity "homebase-team"/);
  const tenant = loads((t) => { server(t, "team-memory").identity = "homebasement"; server(t, "team-memory").transport.url = "http://127.0.0.1:8333/mcp/homebasement/"; });
  assert.equal(server(tenant, "team-memory").identity, "homebasement");
});

test("a server declares no tags: what a write carries is its voice's client", () => {
  loadFails((t) => { server(t, "memory").tags = ["client:acme"]; }, /Unrecognized key\(s\) in object: 'tags'/);
  loadFails((t) => { server(t, "meetings").tags = []; }, /Unrecognized key\(s\) in object: 'tags'/);
});

test("a voice names the client it works for as a slug, and only a voice does", () => {
  const tenant = loads(() => {});
  assert.equal(tenant.voices.find((v) => v.id === "acme").client, "acme");
  assert.equal(tenant.voices.find((v) => v.id === "chat").client, undefined);
  loadFails((t) => { t.voices.find((v) => v.id === "acme").client = "Acme Corp"; }, /a client is a lowercase slug/);
  loadFails((t) => { t.voices.find((v) => v.id === "acme").client = "client:acme"; }, /a client is a lowercase slug/);
  loadFails((t) => { t.voices.find((v) => v.id === "acme").client = ""; }, /a client is a lowercase slug/);
});

test("a memory server is mounted once by every voice that needs it: a chat voice and a client voice share the one", () => {
  const tenant = loads(() => {});
  assert.deepEqual(tenant.servers.filter((s) => s.memory === "personal").map((s) => s.name), ["memory"]);
  assert.deepEqual(tenant.voices.filter((v) => v.servers.includes("memory")).map((v) => v.id), ["chat", "acme"]);
});

test("at most one group server", () => {
  loadFails((t) => { t.servers.push({ ...structuredClone(server(t, "team-memory")), name: "team-two" }); }, /at most one group memory server/);
});

test("a tenant has exactly one personal memory server, the one every voice mounts", () => {
  loadFails((t) => { t.servers.push({ ...structuredClone(server(t, "memory")), name: "memory-two" }); }, /exactly one memory server per role, found 2 with memory: personal \("memory", "memory-two"\)/);
  loadFails((t) => { t.servers.push({ ...structuredClone(server(t, "memory")), name: "memory-acme", chatMenu: false }); }, /exactly one memory server per role.*voices\[\]\.client/);
  loadFails((t) => { t.servers.push({ ...structuredClone(server(t, "memory")), name: "memory-acme", identity: "other", transport: { ...server(t, "memory").transport, url: "http://127.0.0.1:8333/mcp/other/" } }); }, /exactly one memory server per role, found 2/);
  loadFails((t) => { dropMemory(t); }, /needs exactly one personal memory server \(memory: personal\), found 0/);
});

test("scope user is accepted on any personal memory server whatever its name", () => {
  const tenant = loads((t) => { renameMemory(t, "my-archive"); });
  assert.equal(server(tenant, "my-archive").scope, "user");
  assert.deepEqual(tenant.voices.filter((v) => v.servers.includes("my-archive")).map((v) => v.id), ["chat", "acme"]);
  loadFails((t) => { server(t, "meetings").scope = "user"; }, /supported for a personal memory server/);
});

test("a memory server is gated by features.memory", () => {
  loadFails((t) => {
    t.features.memory = false;
    for (const voice of t.voices) voice.servers = voice.servers.filter((n) => n !== "memory");
  }, /voice "chat" mounts server "team-memory" whose feature "memory" is off/);
  loadFails((t) => {
    renameMemory(t, "my-archive");
    t.features.memory = false;
    t.voices[0].servers = t.voices[0].servers.filter((n) => n !== "team-memory");
  }, /voice "chat" mounts server "my-archive" whose feature "memory" is off/);
});

test("a voice avatar referencing an undefined palette hue fails, naming the voice", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.voices[1].avatar = { kind: "initial", hue: "does-not-exist" };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /voice "support" avatar references undefined palette hue "does-not-exist"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("brand.mark referencing an undefined palette hue fails", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.brand.mark.hue = "does-not-exist";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /brand\.mark references undefined palette hue "does-not-exist"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tenant without brand.theme loads fine (the overlay's default: keep the fork's own accent)", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  assert.equal(tenant.brand.theme, undefined);
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    const loaded = loadTenant(dir);
    assert.equal(loaded.brand.theme, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("brand.theme is accepted when every colour is a 6-digit hex", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.brand.theme = {
    accent: "#ff5500",
    accentHover: "#cc4400",
    dark: { accent: "#00ffaa", accentHover: "#00cc88" },
  };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    const loaded = loadTenant(dir);
    assert.deepEqual(loaded.brand.theme, tenant.brand.theme);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("brand.theme rejects a colour that is not a 6-digit hex", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.brand.theme = {
    accent: "teal",
    accentHover: "#cc4400",
    dark: { accent: "#00ffaa", accentHover: "#00cc88" },
  };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /hex colour/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The example tenant (`tenant.example.yaml`: one anthropic provider "claude"), changed by `mutate`, loaded through the real loader. */
function loadExample(mutate) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  mutate(tenant);
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const BEDROCK_PROVIDER = { id: "bedrock", kind: "bedrock", label: "Bedrock", region: "eu-west-1", models: [{ id: "eu.anthropic.claude-sonnet-5", label: "Sonnet" }] };
/** Points every model reference of the example at `ref`. */
const pointAt = (tenant, ref) => {
  tenant.models.routing = { chat: ref, memoryAgent: ref };
  tenant.models.services = { titles: { model: ref } };
  for (const voice of tenant.voices) voice.model = ref;
};
const asBedrock = (tenant, provider = BEDROCK_PROVIDER) => {
  tenant.models.providers = [provider];
  pointAt(tenant, `${provider.id}/${provider.models[0].id}`);
};

test("a bedrock provider without a region fails", () => {
  assert.throws(() => loadExample((t) => asBedrock(t, { ...BEDROCK_PROVIDER, region: undefined })), /provider "bedrock" \(bedrock\) requires a region/);
});

test("a vertex provider without a region fails", () => {
  const vertex = { id: "gcp", kind: "vertex", label: "Vertex", models: [{ id: "claude-sonnet-5", label: "Sonnet" }] };
  assert.throws(() => loadExample((t) => { asBedrock(t, vertex); t.credentials.GOOGLE_SERVICE_KEY_FILE = "gcp.json"; }), /provider "gcp" \(vertex\) requires a region/);
});

test("a region on a kind that does not take one (anthropic) fails", () => {
  assert.throws(() => loadExample((t) => { t.models.providers[0].region = "us-east5"; }), /provider "claude" \(anthropic\) does not take a region/);
});

test("a baseURL is required for openai-compatible, optional for anthropic and refused for the other kinds", () => {
  const compatible = { id: "local", kind: "openai-compatible", label: "Local", credential: "LOCAL_KEY", models: [{ id: "llama", label: "Llama" }] };
  const withKey = (t) => { t.credentials.LOCAL_KEY = "local.key"; };
  assert.throws(() => loadExample((t) => { withKey(t); asBedrock(t, compatible); }), /provider "local" \(openai-compatible\) requires a baseURL/);
  assert.throws(() => loadExample((t) => { asBedrock(t, { ...BEDROCK_PROVIDER, baseURL: "https://api.example.test/v1" }); }), /does not take a baseURL/);
  assert.equal(loadExample((t) => { t.models.providers[0].baseURL = "https://api.example.test"; }).models.providers[0].baseURL, "https://api.example.test", "an Anthropic key may sit behind an endpoint of its own");
});

test("an openai-compatible provider names a credential, and a subscription provider takes none", () => {
  const compatible = { id: "local", kind: "openai-compatible", label: "Local", baseURL: "https://llm.example.test/v1", models: [{ id: "llama", label: "Llama" }] };
  assert.throws(() => loadExample((t) => asBedrock(t, compatible)), /provider "local" \(openai-compatible\) requires a credential/);
  const plan = { id: "plan", kind: "subscription", service: "claude", label: "Plan", credential: "PLAN_KEY", models: [{ id: "claude-sonnet-5", label: "Sonnet" }] };
  assert.throws(() => loadExample((t) => { t.features.subscriptionProxy = true; t.credentials.PLAN_KEY = "plan.key"; asBedrock(t, plan); }), /\(subscription\) takes no credential/);
});

// A bedrock provider may name an `aws` credential (LOR-1476): the secrets broker, which runs with the Settings service, exchanges it for the short-lived credentials the head is given.
const withBedrockCredential = (t, name = "BEDROCK_AWS", { settings = true } = {}) => {
  t.features.settings = settings;
  t.credentials.SETTINGS_API_KEY = "settings.key";
  t.credentials[name] = "bedrock-aws.secret";
  asBedrock(t, { ...BEDROCK_PROVIDER, credential: name });
};

test("a bedrock provider may name a credential, and with none it keeps the instance role", () => {
  assert.equal(loadExample((t) => withBedrockCredential(t)).models.providers[0].credential, "BEDROCK_AWS");
  assert.equal(loadExample((t) => asBedrock(t)).models.providers[0].credential, undefined);
  assert.throws(() => loadExample((t) => { withBedrockCredential(t); delete t.credentials.BEDROCK_AWS; }), /provider "bedrock" \(bedrock\) uses credential "BEDROCK_AWS", which is not in credentials/);
});

test("a bedrock credential needs the Settings service (the broker), a name the head's AWS clients do not read, and a provider of its own", () => {
  assert.throws(() => loadExample((t) => withBedrockCredential(t, "BEDROCK_AWS", { settings: false })), /names a credential, which the secrets broker exchanges.*features\.settings/);
  // Not a name the head's AWS clients, the installation or a service reads for something else: a service that is handed `ANTHROPIC_API_KEY` or a bearer would be handed the long AWS key.
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "BEDROCK_AWS_ACCESS_KEY_ID", "BEDROCK_AWS_BEARER_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_ENDPOINT_URL", "DISPATCH_API_KEY", "SETTINGS_API_KEY", "bedrock_aws"]) {
    assert.throws(() => loadExample((t) => withBedrockCredential(t, name)), /a bedrock credential is the long AWS key, so it is named BEDROCK_ or CONN_/, name);
  }
  assert.equal(loadExample((t) => withBedrockCredential(t, "CONN_AWS_PROD")).models.providers[0].credential, "CONN_AWS_PROD");
  // Nor one a server or a sender already uses.
  assert.throws(() => loadExample((t) => { withBedrockCredential(t, "BEDROCK_AWS"); t.servers[0].auth = { kind: "header", header: "Authorization", scheme: "Bearer", ref: "BEDROCK_AWS" }; }), /shares the credential "BEDROCK_AWS" with a server or a sender/);
  assert.throws(
    () => loadExample((t) => { const claude = t.models.providers[0]; withBedrockCredential(t, "ANTHROPIC_API_KEY"); t.models.providers.push(claude); }),
    /shares the credential "ANTHROPIC_API_KEY" with another provider/,
  );
});

test("a provider whose credential is not in credentials fails, naming both", () => {
  assert.throws(() => loadExample((t) => { delete t.credentials.ANTHROPIC_API_KEY; }), /provider "claude" \(anthropic\) uses credential "ANTHROPIC_API_KEY", which is not in credentials/);
  assert.throws(() => loadExample((t) => { t.models.providers[0].credential = "WORK_KEY"; }), /uses credential "WORK_KEY", which is not in credentials/);
});

test("two providers with one id fail to load", () => {
  assert.throws(() => loadExample((t) => {
    t.models.providers.push({ id: "claude", kind: "bedrock", label: "Bedrock", region: "eu-west-1", models: [{ id: "eu.anthropic.claude-sonnet-5", label: "Sonnet" }] });
  }), /two providers share the id "claude"/);
});

test("one model id may sit under two providers on different endpoints", () => {
  const loaded = loadExample((t) => {
    t.credentials.OPENAI_API_KEY = "openai.key";
    t.models.providers.push({ id: "openai", kind: "openai", label: "OpenAI", models: [{ id: "claude-opus-5", label: "Same id" }] });
  });
  assert.equal(loaded.models.providers.length, 2);
});

test("two providers on one endpoint serving one model id fail", () => {
  assert.throws(() => loadExample((t) => {
    t.models.providers.push({ id: "other", kind: "anthropic", label: "Other", models: [{ id: "claude-opus-5", label: "Same id" }] });
  }), /one anthropic endpoint|only one provider of it/);
});

test("anthropic and vertex render one endpoint, so a tenant declares only one of them", () => {
  assert.throws(() => loadExample((t) => {
    t.credentials.GOOGLE_SERVICE_KEY_FILE = "gcp.json";
    t.models.providers.push({ id: "vertex", kind: "vertex", region: "eu", label: "Vertex", models: [{ id: "vx-model", label: "Vx" }] });
  }), /both render LibreChat's one anthropic endpoint/);
});

test("a custom-endpoint provider cannot take a name LibreChat keeps for its own", () => {
  assert.throws(() => loadExample((t) => {
    t.models.providers.push({ id: "google", kind: "subscription", service: "codex", label: "Plan", models: [{ id: "gpt-x", label: "X" }] });
  }), /cannot be called "google"/);
});

test("a model reference must name a declared provider and a model it lists", () => {
  assert.throws(() => loadExample((t) => { t.voices[0].model = "nobody/claude-opus-5"; }), /names provider "nobody", which models.providers does not declare/);
  assert.throws(() => loadExample((t) => { t.models.routing.chat = "claude/claude-does-not-exist"; }), /routing\.chat "claude\/claude-does-not-exist" names model "claude-does-not-exist", which provider "claude" does not list/);
  assert.throws(() => loadExample((t) => { t.models.services.titles.model = "claude-opus-5"; }), /services\.titles\.model "claude-opus-5" is not a model reference/);
  assert.throws(() => loadExample((t) => { t.models.services.skills = { model: "claude/claude-nope" }; }), /services\.skills\.model "claude\/claude-nope" names model "claude-nope"/);
});

test("the fields the internal services replaced are refused, not ignored (models.services.<id>.model is the one home)", () => {
  assert.throws(() => loadExample((t) => { t.models.routing.translation = "claude/claude-opus-5"; }), /models\.routing: Unrecognized key\(s\) in object: 'translation'/);
  assert.throws(() => loadExample((t) => { t.models.routing.research = "claude/claude-opus-5"; }), /models\.routing: Unrecognized key\(s\) in object: 'research'/);
  assert.throws(() => loadExample((t) => { t.models.titles.model = "claude/claude-opus-5"; }), /models\.titles: Unrecognized key\(s\) in object: 'model'/);
  assert.throws(() => loadExample((t) => { t.skills = { learner: { model: "claude-sonnet-5" } }; t.features.skills = true; }), /Unrecognized key\(s\) in object: 'model'/);
  assert.throws(() => loadExample((t) => { t.models.services.nap = { model: "claude/claude-opus-5" }; }), /models\.services: Unrecognized key\(s\) in object: 'nap'/);
});

test("models.services is optional: a job left out runs on a default, and summaries stay the conversation's own", () => {
  const loaded = loadExample((t) => { delete t.models.services; delete t.models.titles; });
  for (const job of ["titles", "cards", "quickPrompts"]) assert.equal(loaded.models.services[job].model, "claude/claude-sonnet-5", job);
  assert.equal(loaded.models.services.summaries, undefined);
  assert.equal(loaded.models.titles.language, "conversation");
});

test("a file that still names the retired translation service loads, and the service is gone", () => {
  const loaded = loadExample((t) => { t.models.services.translation = { model: "claude/claude-sonnet-5" }; });
  assert.equal(loaded.models.services.translation, undefined);
});

test("a research service must sit on a kind with a native search tool; a plan is one", () => {
  assert.throws(() => loadExample((t) => {
    t.models.providers.push({ id: "local", kind: "openai-compatible", label: "Local", credential: "LOCAL_LLM_KEY", baseURL: "https://llm.example.test/v1", models: [{ id: "qwen-3", label: "Qwen" }] });
    t.credentials.LOCAL_LLM_KEY = "local.key";
    t.models.services.research = { model: "local/qwen-3" };
  }), /services\.research needs a model on a provider with a native search tool/);
  const planned = loadExample((t) => {
    t.features.subscriptionProxy = true;
    t.features.settings = true;
    t.credentials.SETTINGS_API_KEY = "settings.key";
    t.models.providers = [{ id: "claude-plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-sonnet-5", label: "Sonnet" }] }];
    pointAt(t, "claude-plan/claude-sonnet-5");
    t.models.services = { research: { model: "claude-plan/claude-sonnet-5" } };
  });
  assert.equal(planned.models.services.research.model, "claude-plan/claude-sonnet-5");
});

test("the removed models.endpoint and models.whitelist are refused, not ignored", () => {
  assert.throws(() => loadExample((t) => { t.models.endpoint = "anthropic"; }), /Unrecognized key/);
  assert.throws(() => loadExample((t) => { t.models.whitelist = ["claude-opus-5"]; }), /Unrecognized key/);
});

test("guardrail and inferenceProfileArn on a non-bedrock provider fail to load, naming the kind", () => {
  assert.throws(() => loadExample((t) => { t.models.providers[0].guardrail = { id: "acme-pii-mask", version: "3", trace: true }; }), /provider "claude" \(anthropic\) does not take guardrail/);
  assert.throws(() => loadExample((t) => { t.models.providers[0].inferenceProfileArn = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/acme"; }), /does not take inferenceProfileArn/);
});

test("guardrail and inferenceProfileArn load fine on a bedrock provider", () => {
  const arn = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/acme";
  const loaded = loadExample((t) => asBedrock(t, { ...BEDROCK_PROVIDER, guardrail: { id: "acme-pii-mask", version: "3", trace: true }, inferenceProfileArn: arn }));
  assert.deepEqual(loaded.models.providers[0].guardrail, { id: "acme-pii-mask", version: "3", trace: true });
  assert.equal(loaded.models.providers[0].inferenceProfileArn, arn);
});

test("a price per million tokens loads on a model; a negative one does not", () => {
  const loaded = loadExample((t) => { t.models.providers[0].models[0].price = { input: 3, output: 15, cacheRead: 0.3 }; });
  assert.deepEqual(loaded.models.providers[0].models[0].price, { input: 3, output: 15, cacheRead: 0.3 });
  assert.throws(() => loadExample((t) => { t.models.providers[0].models[0].price = { input: -1, output: 15 }; }));
});

// An oidc tenant of the example (its owner is owner@example.com): the credentials the head signs in with, and a block to change.
const oidcExample = (auth = {}, { credentials = true } = {}) => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.auth = { kind: "oidc", provider: "google", allowedDomains: ["example.com"], ...auth };
  if (credentials) {
    tenant.credentials.OIDC_CLIENT_ID = "oidc-client-id.secret";
    tenant.credentials.OIDC_CLIENT_SECRET = "oidc-client-secret.secret";
    tenant.credentials.OPENID_SESSION_SECRET = "openid-session-secret.secret";
  }
  return tenant;
};
const loadOidc = (tenant) => {
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("auth.kind oidc without its credential refs fails, naming each", () => {
  assert.throws(() => loadOidc(oidcExample({}, { credentials: false })), /requires credentials "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OPENID_SESSION_SECRET" \(missing "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OPENID_SESSION_SECRET"\)/);
  const noSession = oidcExample();
  delete noSession.credentials.OPENID_SESSION_SECRET;
  assert.throws(() => loadOidc(noSession), /\(missing "OPENID_SESSION_SECRET"\)/);
});

test("auth.kind oidc loads for each provider, with the fields of that provider", () => {
  assert.equal(loadOidc(oidcExample()).auth.provider, "google");
  assert.deepEqual(loadOidc(oidcExample({ allowedDomains: ["Example.COM", "example.org"], label: "Entra con Google", emailClaim: "mail" })).auth.allowedDomains, ["example.com", "example.org"]);
  assert.equal(loadOidc(oidcExample({ provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" })).auth.tenantId, "11111111-2222-3333-4444-555555555555");
  assert.equal(loadOidc(oidcExample({ provider: "generic", issuer: "https://idp.example.com/realms/acme" })).auth.issuer, "https://idp.example.com/realms/acme");
});

test("documents.sharepoint loads on an entra sign-in alone, and only for a sharepoint.com address", () => {
  const entra = { provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" };
  const load = (auth, url = "https://acme.sharepoint.com") => loadOidc({ ...oidcExample(auth), documents: { sharepoint: { url } } });
  assert.equal(load(entra).documents.sharepoint.url, "https://acme.sharepoint.com");
  assert.throws(() => load({}), /documents\.sharepoint: .*needs company sign-in with Microsoft Entra ID/);
  assert.throws(() => loadOidc({ ...oidcExample(), auth: { kind: "email-only" }, documents: { sharepoint: { url: "https://acme.sharepoint.com" } } }), /needs company sign-in with Microsoft Entra ID/);
  for (const url of ["http://acme.sharepoint.com", "https://acme.sharepoint.com/sites/x", "https://acme.example.com"]) assert.throws(() => load(entra, url), /documents\.sharepoint\.url/);
});

test("auth.joinPolicy defaults to roster, accepts domain, and refuses anything else", () => {
  assert.equal(loadOidc(oidcExample()).auth.joinPolicy, "roster");
  assert.equal(loadOidc(oidcExample({ joinPolicy: "domain" })).auth.joinPolicy, "domain");
  assert.throws(() => loadOidc(oidcExample({ joinPolicy: "open" })), /joinPolicy/);
});

test("auth.kind oidc refuses what the provider cannot take, naming the field", () => {
  assert.throws(() => loadOidc(oidcExample({ provider: "generic" })), /auth\.issuer: provider "generic" needs issuer/);
  assert.throws(() => loadOidc(oidcExample({ provider: "generic", issuer: "http://idp.example.com" })), /auth\.issuer: "http:\/\/idp\.example\.com" must be an https address/);
  assert.throws(() => loadOidc(oidcExample({ issuer: "https://idp.example.com" })), /auth\.issuer: provider "google" has a fixed issuer/);
  assert.throws(() => loadOidc(oidcExample({ provider: "entra" })), /auth\.tenantId: provider "entra" needs tenantId/);
  assert.throws(() => loadOidc(oidcExample({ provider: "entra", tenantId: "not a tenant" })), /auth\.tenantId: "not a tenant" is not a directory \(tenant\) id: use the GUID/);
  assert.throws(() => loadOidc(oidcExample({ provider: "entra", tenantId: "contoso.onmicrosoft.com" })), /a domain makes Entra's discovery document name another issuer than the one asked/);
  assert.throws(() => loadOidc(oidcExample({ tenantId: "contoso.onmicrosoft.com" })), /auth\.tenantId: tenantId belongs to provider "entra"/);
  assert.throws(() => loadOidc(oidcExample({ provider: "okta" })), /auth\.provider/);
  assert.throws(() => loadOidc(oidcExample({ allowedDomains: [] })), /auth\.allowedDomains/);
  assert.throws(() => loadOidc(oidcExample({ allowedDomains: ["example"] })), /an email domain is lower-case letters, digits, dots and hyphens/);
  assert.throws(() => loadOidc(oidcExample({ label: "Sign in\nnow" })), /auth\.label: must not hold a line break/);
  assert.throws(() => loadOidc(oidcExample({ label: "Pay $5" })), /auth\.label/);
});

test("auth.kind oidc refuses an owner who could not sign in: their domain must be an allowed one", () => {
  assert.throws(() => loadOidc(oidcExample({ allowedDomains: ["acme.example.com"] })), /auth\.allowedDomains: must include the owner's domain "example\.com" \(access\.owner owner@example\.com could not sign in\)/);
});

test("a non-positive models.defaults.maxOutputTokens fails, naming the field", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.models.defaults.maxOutputTokens = 0;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /maxOutputTokens/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server's approval object rejects an unknown key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers[0].approval = { ask: ["delete_workspace"], allowAlways: ["oops"] };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /allowAlways/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `writeTools` is the per-server declarative half of the write gate; its pattern
// shape follows the same convention as `approval` above (bare names or globs, the `_mcp_`
// suffix added by the renderer), so the schema only proves it takes strings and defaults to
// empty.
test("a server's writeTools default to empty and accept bare names and globs", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(dir).servers[0].writeTools, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  tenant.servers[0].writeTools = ["send_message", "create_*"];
  const withWrites = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(withWrites).servers[0].writeTools, ["send_message", "create_*"]);
  } finally {
    rmSync(withWrites, { recursive: true, force: true });
  }
});

test("a server's writeTools reject a non-string entry, naming the field", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers[0].writeTools = [{ tool: "send_message" }];
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /writeTools/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `fileLinks` names the path prefixes whose links in a result are files; the head locks the
// fetch to the server's own origin, so the schema accepts only prefixes that cannot lead off it.
test("a server's fileLinks default to empty and accept path prefixes", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const http = tenant.servers.findIndex((s) => s.transport.kind === "streamable-http");
  const plain = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(plain).servers[http].fileLinks, []);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  tenant.servers[http].fileLinks = ["/attachments/", "/files/v1/"];
  const declared = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(declared).servers[http].fileLinks, ["/attachments/", "/files/v1/"]);
  } finally {
    rmSync(declared, { recursive: true, force: true });
  }
});

test("a fileLinks prefix that could lead off the server is refused, naming the field", () => {
  for (const bad of ["attachments/", "/attachments", "/a/../b/", "/a?x=1/", "/a%2e/", "/a\\b/", "//", "https://evil.example/x/"]) {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    const http = tenant.servers.findIndex((s) => s.transport.kind === "streamable-http");
    tenant.servers[http].fileLinks = [bad];
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      assert.throws(() => loadTenant(dir), /fileLinks/, `prefix ${JSON.stringify(bad)} should be refused`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// `fileLinkOrigin` names the public origin a server writes into its links when it is not its transport's. It is only what the head
// recognises: the schema accepts nothing but an http(s) origin and needs the prefixes it applies to.
test("a server's fileLinkOrigin is unset by default and accepts an origin beside fileLinks", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const http = tenant.servers.findIndex((s) => s.transport.kind === "streamable-http");
  const plain = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.equal(loadTenant(plain).servers[http].fileLinkOrigin, undefined);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  tenant.servers[http].fileLinks = ["/attachments/"];
  tenant.servers[http].fileLinkOrigin = "https://vera.example.com";
  tenant.servers[http].fileLinkTools = ["get_drive_file_download_url"];
  const declared = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.equal(loadTenant(declared).servers[http].fileLinkOrigin, "https://vera.example.com");
    assert.deepEqual(loadTenant(declared).servers[http].fileLinkTools, ["get_drive_file_download_url"]);
  } finally {
    rmSync(declared, { recursive: true, force: true });
  }
});

test("a fileLinkOrigin that is more than an origin, or has no fileLinks to apply to, is refused naming the field", () => {
  const load = (declare) => {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    const http = tenant.servers.findIndex((s) => s.transport.kind === "streamable-http");
    declare(tenant.servers[http]);
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const bad of ["vera.example.com", "https://vera.example.com/", "https://vera.example.com/attachments/", "https://vera.example.com?x=1", "https://user@vera.example.com", "https://VERA.example.com", "ftp://vera.example.com", ""]) {
    assert.throws(
      () =>
        load((server) => {
          server.fileLinks = ["/attachments/"];
          server.fileLinkTools = ["get_drive_file_download_url"];
          server.fileLinkOrigin = bad;
        }),
      /fileLinkOrigin/,
      `origin ${JSON.stringify(bad)} should be refused`,
    );
  }
  assert.throws(
    () =>
      load((server) => {
        server.fileLinkOrigin = "https://vera.example.com";
      }),
    /fileLinkOrigin without fileLinks/,
  );
  assert.throws(
    () =>
      load((server) => {
        server.fileLinks = ["/attachments/"];
        server.fileLinkOrigin = "https://vera.example.com";
      }),
    /fileLinkOrigin without fileLinkTools/,
  );
});

test("fileLinkTools are plain tool names and apply to declared prefixes only", () => {
  const load = (declare) => {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    const http = tenant.servers.findIndex((s) => s.transport.kind === "streamable-http");
    declare(tenant.servers[http]);
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir).servers[http];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(load(() => {}).fileLinkTools, []);
  assert.deepEqual(
    load((server) => {
      server.fileLinks = ["/attachments/"];
      server.fileLinkTools = ["get_drive_file_download_url"];
    }).fileLinkTools,
    ["get_drive_file_download_url"],
  );
  for (const bad of ["", "get_*", "a b", "x/y"]) {
    assert.throws(
      () =>
        load((server) => {
          server.fileLinks = ["/attachments/"];
          server.fileLinkTools = [bad];
        }),
      /fileLinkTools/,
      `tool ${JSON.stringify(bad)} should be refused`,
    );
  }
  assert.throws(() => load((server) => (server.fileLinkTools = ["get_drive_file_download_url"])), /fileLinkTools without fileLinks/);
});

test("a stdio server cannot declare fileLinks: it has no origin to lock the fetch to", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const stdio = tenant.servers.findIndex((s) => s.transport.kind === "stdio");
  assert.ok(stdio >= 0, "the example tenant carries a stdio server");
  tenant.servers[stdio].fileLinks = ["/attachments/"];
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /only a streamable-http server has an origin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TenantSchema is exported for direct use", () => {
  assert.equal(typeof TenantSchema.safeParse, "function");
});

test("a tenant with no deploy block has no ingress set", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  delete tenant.deploy;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(dir).deploy, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key the schema does not know is refused, one that used to exist included", () => {
  const cases = [
    [["deploy", "profile"], "compose"],
    [["deploy", "credentialRoot"], "/srv/vera/example/secrets"],
    [["skills", "groups"], []],
    [["features", "answerFromHead"], true],
    [["gates", "publicUrl"], "https://gates.example.test"],
    [["rulesFile"], "prompts/rules.md"],
    [["corpus"], "/srv/corpus"],
  ];
  for (const [path, value] of cases) {
    const dir = exampleWith((tenant) => {
      let at = tenant;
      for (const key of path.slice(0, -1)) at = at[key] ??= {};
      at[path.at(-1)] = value;
    });
    try {
      assert.throws(() => loadTenant(dir), /Unrecognized key/, path.join("."));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a plain-string credential ref containing .. fails to load, naming the ref", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.credentials.EXAMPLE_TRACKER_API_KEY = "../../etc/passwd";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /credential "EXAMPLE_TRACKER_API_KEY".*contains "\.\."/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a { path } credential ref containing .. fails to load, naming the ref", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.credentials.EXAMPLE_TRACKER_API_KEY = { path: "../personal/example-tracker.pat" };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /credential "EXAMPLE_TRACKER_API_KEY".*contains "\.\."/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- retention ---------------------------------------------------------------

test("retention is optional: a tenant that omits it still loads", () => {
  const raw = readFileSync(join(HERE, "tenant.example.yaml"), "utf8");
  const dir = tenantDirWith(raw);
  try {
    assert.equal(loadTenant(dir).retention, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retention block with conversationsDays and mode loads", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.retention = { conversationsDays: 90, mode: "all" };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.deepEqual(loadTenant(dir).retention, { conversationsDays: 90, mode: "all" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The per-user spend cap.
test("a tenant with spend.perUser loads it intact", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.spend = { perUser: { start: 50000, refill: 20000, interval: { value: 1, unit: "weeks" } } };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    const loaded = loadTenant(dir);
    assert.deepEqual(loaded.spend, tenant.spend);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- roles ------------------------------------------------------------------------

/** The example tenant with `roles` set to `value`, loaded (or the load error thrown). */
function loadWithRoles(value) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.roles = value;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a tenant without a roles key loads with none (the field postdates every existing file)", () => {
  const dir = tenantDirWith(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  try {
    assert.deepEqual(loadTenant(dir).roles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retention mode outside LibreChat's retentionMode enum fails to load", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.retention = { conversationsDays: 90, mode: "everything" };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /retention\.mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spend is optional: a tenant that omits it loads with no spend key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.ok(!("spend" in loadTenant(dir)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conversationsDays outside 1..365 fails to load: 24 times the cap crosses LibreChat's own 8760-hour maximum", () => {
  for (const days of [0, 1.5, 366]) {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    tenant.retention = { conversationsDays: days, mode: "temporary" };
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      assert.throws(() => loadTenant(dir), /retention\.conversationsDays/, `days=${days}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a refill interval unit outside LibreChat's enum fails to load, naming the unit", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.spend = { perUser: { start: 50000, refill: 20000, interval: { value: 1, unit: "fortnights" } } };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /fortnights/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-positive spend.start fails to load, naming the field", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.spend = { perUser: { start: 0, refill: 20000, interval: { value: 1, unit: "weeks" } } };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /spend\.perUser\.start/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The alert thresholds.
test("spend.alerts loads alone (no allowance) and refuses a bad list, naming the field", () => {
  const load = (spend) => {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    tenant.spend = spend;
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(load({ alerts: [0.5, 0.9, 1] }).spend, { alerts: [0.5, 0.9, 1] });
  for (const bad of [[], [0], [1.2], [-0.1], [0.9, 0.8], [0.8, 0.8], [0.1, 0.2, 0.3, 0.4, 0.5], ["80%"]]) {
    assert.throws(() => load({ alerts: bad }), /spend\.alerts/, JSON.stringify(bad));
  }
});

test("an unknown key inside spend.perUser fails to load, naming the key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.spend = { perUser: { start: 50000, refill: 20000, monthlyCap: 80000, interval: { value: 1, unit: "weeks" } } };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /monthlyCap/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interval is required: a perUser block without it fails to load, naming the key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.spend = { perUser: { start: 50000, refill: 20000 } };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /spend\.perUser\.interval/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The REFILL_INTERVAL_UNITS copy in tenant.mjs must track the fork's own enum: if upstream
// adds or renames a unit, a tenant written against the new list must not fail to load here.
// This is the drift check for the copy (fork: packages/data-provider/src/balance.ts:1-8).
test("the refill unit list matches LibreChat's own enum", async () => {
  const units = ["seconds", "minutes", "hours", "days", "weeks", "months"];
  for (const unit of units) {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    tenant.spend = { perUser: { start: 1000, refill: 500, interval: { value: 6, unit } } };
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      assert.equal(loadTenant(dir).spend.perUser.interval.unit, unit, `"${unit}" must load`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an unknown retention key fails the load, naming the key", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.retention = { conversationsDays: 30, mode: "all", auditDays: 365 };
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /auditDays/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a role with a name and grants loads; members/system/admin default", () => {
  const tenant = loadWithRoles([{ name: "sales", capabilities: { AGENTS: ["USE"], MEMORIES: ["USE"] } }]);
  assert.deepEqual(tenant.roles[0].members, []);
  assert.deepEqual(tenant.roles[0].system, []);
  assert.equal(tenant.roles[0].admin, false);
});

test("a capability name outside LibreChat's list is a load error naming the type's valid set", () => {
  assert.throws(
    () => loadWithRoles([{ name: "sales", capabilities: { AGENTS: ["DELETE"] } }]),
    /unknown capability "DELETE" for AGENTS \(valid: USE, CREATE, SHARE, SHARE_PUBLIC\)/,
  );
});

test("a role that grants RUN_CODE does not load, and says there is no code service and where code runs", () => {
  assert.throws(
    () => loadWithRoles([{ name: "analysts", capabilities: { AGENTS: ["USE"], RUN_CODE: ["USE"] } }]),
    /role "analysts" grants RUN_CODE, but this installation runs no code service.*hosted Code API.*workspace_run.*Vera keeps one sandbox/s,
  );
});

test("a role that names RUN_CODE with no bit grants nothing and still loads", () => {
  const tenant = loadWithRoles([{ name: "analysts", capabilities: { RUN_CODE: [] } }]);
  assert.deepEqual(tenant.roles[0].capabilities.RUN_CODE, []);
});

test("a permission type outside LibreChat's list is a load error", () => {
  assert.throws(
    () => loadWithRoles([{ name: "sales", capabilities: { AGENT: { USE: true } } }]),
    /Invalid enum value/,
  );
});

test("a system capability outside the fork's list is a load error", () => {
  assert.throws(
    () => loadWithRoles([{ name: "sales", capabilities: {}, system: ["manage:everything"] }]),
    /Invalid enum value. Expected 'access:admin'/,
  );
});

test("a role named after a system role or a reserved path segment fails to load", () => {
  assert.throws(() => loadWithRoles([{ name: "ADMIN", capabilities: {} }]), /collides with the system role "ADMIN"/);
  assert.throws(() => loadWithRoles([{ name: "Guest", capabilities: {} }]), /collides with the system role "GUEST"/);
  assert.throws(() => loadWithRoles([{ name: "members", capabilities: {} }]), /reserved by the admin API's sub-paths/);
});

test("an email in two rosters fails to load: user.role holds one string", () => {
  assert.throws(
    () => loadWithRoles([
      { name: "sales", capabilities: {}, members: ["ana@acme.example.com"] },
      { name: "ops", capabilities: {}, members: ["ana@acme.example.com"] },
    ]),
    /ana@acme.example.com is a member of both "sales" and "ops"/,
  );
});

test("a member that is not an email fails to load", () => {
  assert.throws(
    () => loadWithRoles([{ name: "sales", capabilities: {}, members: ["ana"] }]),
    /member must be an email address/,
  );
});

test("admin capabilities without access:admin fail to load (the router pair is enforced)", () => {
  assert.throws(
    () => loadWithRoles([{ name: "auditor", capabilities: {}, system: ["read:audit_log"] }]),
    /not "access:admin", without which every admin route answers 403/,
  );
});

test("an admin role carrying grants fails to load, and a second admin role fails too", () => {
  assert.throws(
    () => loadWithRoles([{ name: "owners", capabilities: { AGENTS: ["USE"] }, admin: true }]),
    /carries capability, system or section grants, but its members resolve against the ADMIN principal/,
  );
  assert.throws(
    () => loadWithRoles([
      { name: "owners", capabilities: {}, admin: true },
      { name: "admins", capabilities: {}, admin: true },
    ]),
    /2 roles marked admin: true; exactly one is allowed/,
  );
});

// --- the `oauth-user` arm of ServerAuthSchema --------------------------------------

test("an oauth-user server without its two client refs fails, naming both", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const server = tenant.servers.find((s) => s.auth.kind === "oauth-user");
  delete server.auth.clientIdRef;
  delete server.auth.clientSecretRef;
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /clientIdRef[\s\S]*clientSecretRef|clientSecretRef[\s\S]*clientIdRef/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an oauth-user server referencing an undefined credential fails, naming the ref", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers.find((s) => s.auth.kind === "oauth-user").auth.clientSecretRef = "SOME_UNDEFINED_REF";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /SOME_UNDEFINED_REF/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The `oauth` arm takes an explicit client pair (authorizationUrl/tokenUrl/id/secret); this arm
// deliberately does not - the AS is local, its endpoints come from discovery, and LibreChat
// registers its own client at runtime, so a key like `tokenUrl` here is a misunderstanding of
// which side of the flow the tenant is configuring. `.strict()` is what says so.
test("an oauth-user server rejects the oauth arm's keys", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers.find((s) => s.auth.kind === "oauth-user").auth.tokenUrl = "http://127.0.0.1:8780/token";
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.throws(() => loadTenant(dir), /tokenUrl/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `features.skills` and the `skills` block have to arrive together, with the credential
// the service's own MCP server authenticates with, or the tenant fails to load naming what is
// missing instead of failing at the first tool call.
function exampleWith(mutate) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  mutate(tenant);
  return tenantDirWith(stringifyYaml(tenant));
}
const skillsOn = (t) => {
  t.features.skills = true;
  t.credentials.SKILLS_API_KEY = "skills.token";
  t.skills = {};
};

test("features.skills with a skills block and the credential loads, with the service defaults filled in", () => {
  const dir = exampleWith(skillsOn);
  try {
    const tenant = loadTenant(dir);
    assert.equal(tenant.skills.port, 8323);
    assert.equal(tenant.skills.branch, "main");
    assert.equal("groups" in tenant.skills, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the skills feature, the skills block and the credential are each required by the others", () => {
  const cases = [
    [(t) => { skillsOn(t); delete t.skills; }, /requires a `skills` block/],
    [(t) => { skillsOn(t); delete t.credentials.SKILLS_API_KEY; }, /SKILLS_API_KEY/],
    [(t) => { skillsOn(t); t.features.skills = false; }, /features\.skills is off/],
    [(t) => { skillsOn(t); t.skills.learner = { minToolCalls: 3, typo: 1 }; }, /typo/],
  ];
  for (const [mutate, pattern] of cases) {
    const dir = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(dir), pattern);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// The product's skill trees load for the head and for workers unless the tenant says otherwise.
test("skillTrees defaults to both on with every voice, and names only voices the tenant has", () => {
  const dir = exampleWith(() => {});
  try {
    const tenant = loadTenant(dir);
    assert.deepEqual(tenant.skillTrees, { head: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const narrowed = exampleWith((t) => { t.skillTrees = { head: false, voices: [t.voices[0].id] }; });
  try {
    const tenant = loadTenant(narrowed);
    assert.deepEqual(tenant.skillTrees, { head: false, voices: [tenant.voices[0].id] });
  } finally {
    rmSync(narrowed, { recursive: true, force: true });
  }
  for (const [mutate, pattern] of [
    [(t) => { t.skillTrees = { voices: ["ghost"] }; }, /skillTrees\.voices names undefined voice "ghost"/],
    [(t) => { t.skillTrees = { typo: true }; }, /typo/],
  ]) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

// The routine notifier and the watch server are off unless a tenant asks, and each one
// refuses a tenant that cannot satisfy what the process needs at start.
const OWNER = "000000000000000000000001";
const inboxFor = (t, users = [OWNER]) => {
  t.credentials.INBOX_TOKEN_A = "inbox-a.token";
  t.credentials.INBOX_TOKEN_B = "inbox-b.token";
  t.inbox = { senders: users.map((userId, i) => ({ name: `sender-${i}`, tokenRef: i === 0 ? "INBOX_TOKEN_A" : "INBOX_TOKEN_B", userId })) };
};
const watchServer = (url = "http://127.0.0.1:8324/mcp") => ({
  name: "watch",
  chatMenu: false,
  timeout: 60000,
  identity: "example-user",
  transport: { kind: "streamable-http", url },
  auth: { kind: "header", header: "Authorization", ref: "WATCH_API_KEY", scheme: "Bearer" },
  healthcheck: { tool: "watch_list", args: {} },
  writeTools: ["create", "delete"],
});
const watchOn = (t) => {
  inboxFor(t);
  t.features.watch = true;
  t.credentials.WATCH_API_KEY = "watch.token";
  t.servers.push(watchServer());
};

// The pages server needs no inbox user; it needs its credential and a loopback entry
// with the page_list healthcheck and the four write tools asking for approval.
const pagesServer = (url = "http://127.0.0.1:8325/mcp") => ({
  name: "pages",
  chatMenu: false,
  timeout: 60000,
  identity: "example-user",
  transport: { kind: "streamable-http", url },
  auth: { kind: "header", header: "Authorization", ref: "PAGES_API_KEY", scheme: "Bearer" },
  healthcheck: { tool: "page_list", args: {} },
  writeTools: ["page_create", "page_edit", "page_delete", "page_restore"],
});
const pagesOn = (t) => {
  t.features.pages = true;
  t.credentials.PAGES_API_KEY = "pages.token";
  t.servers.push(pagesServer());
};

test("features.pages defaults off, needs its credential and a loopback pages server with the page_list healthcheck and no inbox user", () => {
  const off = exampleWith(() => {});
  try {
    assert.equal(loadTenant(off).features.pages, false);
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
  const dir = exampleWith(pagesOn);
  try {
    assert.equal(loadTenant(dir).features.pages, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const cases = [
    [(t) => { pagesOn(t); delete t.credentials.PAGES_API_KEY; }, /PAGES_API_KEY/],
    [(t) => { pagesOn(t); t.servers = t.servers.filter((s) => s.name !== "pages"); }, /requires a server named "pages"/],
    [(t) => { pagesOn(t); t.servers.find((s) => s.name === "pages").transport.url = "http://0.0.0.0:8325/mcp"; }, /127\.0\.0\.1/],
    [(t) => { pagesOn(t); t.servers.find((s) => s.name === "pages").transport.url = "https://127.0.0.1:8325/mcp"; }, /127\.0\.0\.1/],
    [(t) => { pagesOn(t); delete t.servers.find((s) => s.name === "pages").healthcheck; }, /healthcheck tool page_list/],
    [(t) => { pagesOn(t); t.features.pages = false; t.voices[0].servers.push("pages"); }, /feature "pages" is off/],
  ];
  for (const [mutate, pattern] of cases) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

// The workspace service: its credential, a loopback `workspace` server with the workspace_list healthcheck, and workspace_delete asking for approval.
const workspaceServer = (url = "http://127.0.0.1:8330/mcp") => ({
  name: "workspace",
  chatMenu: false,
  timeout: 60000,
  identity: "example-user",
  transport: { kind: "streamable-http", url },
  auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" },
  healthcheck: { tool: "workspace_list", args: {} },
  writeTools: ["delete"],
});
const workspaceOn = (t) => {
  t.features.workspace = true;
  t.credentials.WORKSPACE_API_KEY = "workspace.token";
  t.servers.push(workspaceServer());
};

test("features.workspace defaults off, needs its credential and a loopback workspace server with the workspace_list healthcheck, and loads with no tool asking", () => {
  const off = exampleWith(() => {});
  try {
    assert.equal(loadTenant(off).features.workspace, false);
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
  const dir = exampleWith(workspaceOn);
  try {
    assert.equal(loadTenant(dir).features.workspace, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const free = exampleWith((t) => { workspaceOn(t); t.servers.find((s) => s.name === "workspace").writeTools = []; });
  try {
    assert.deepEqual(loadTenant(free).servers.find((s) => s.name === "workspace").writeTools, []);
  } finally {
    rmSync(free, { recursive: true, force: true });
  }
  const cases = [
    [(t) => { workspaceOn(t); delete t.credentials.WORKSPACE_API_KEY; }, /WORKSPACE_API_KEY/],
    [(t) => { workspaceOn(t); t.servers = t.servers.filter((s) => s.name !== "workspace"); }, /requires a server named "workspace"/],
    [(t) => { workspaceOn(t); t.servers.find((s) => s.name === "workspace").transport.url = "http://0.0.0.0:8330/mcp"; }, /127\.0\.0\.1/],
    [(t) => { workspaceOn(t); delete t.servers.find((s) => s.name === "workspace").healthcheck; }, /healthcheck tool workspace_list/],
    [(t) => { workspaceOn(t); t.features.workspace = false; t.voices[0].servers.push("workspace"); }, /feature "workspace" is off/],
  ];
  for (const [mutate, pattern] of cases) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

// `fileRefs` names the arguments of a server's tools that take a file of the voice's workspace folder; the schema keeps them to plain
// tool and argument names, one entry per pair, and the workspace they read from must be on.
test("a server's fileRefs default to empty, take the shape and companions, and are refused when malformed or without the workspace", () => {
  const driveRef = { tool: "create_drive_file", argument: "base64_content", sha256: "base64_sha256", mimeType: "content_mime_type" };
  const withRefs = (refs) => (t) => {
    workspaceOn(t);
    const server = t.servers.find((s) => s.transport.kind === "streamable-http" && s.name !== "workspace");
    server.fileRefs = refs;
    server.writeTools = [...new Set([...(server.writeTools ?? []), ...refs.map((ref) => ref.tool)])];
  };
  const plain = exampleWith(workspaceOn);
  try {
    assert.ok(loadTenant(plain).servers.every((s) => Array.isArray(s.fileRefs) && s.fileRefs.length === 0));
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const dir = exampleWith(withRefs([driveRef]));
  try {
    const server = loadTenant(dir).servers.find((s) => s.fileRefs.length > 0);
    assert.deepEqual(server.fileRefs, [{ ...driveRef, shape: "base64" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const gate of [(s) => { s.writeTools = []; s.approval = { ask: ["create_*"], deny: [] }; }, (s) => { s.writeTools = []; s.gateUnclassified = true; s.readTools = ["list_*"]; }]) {
    const asking = exampleWith((t) => { withRefs([driveRef])(t); gate(t.servers.find((x) => x.fileRefs?.length)); });
    try {
      assert.equal(loadTenant(asking).servers.find((s) => s.fileRefs.length > 0).fileRefs[0].tool, "create_drive_file");
    } finally {
      rmSync(asking, { recursive: true, force: true });
    }
  }
  const cases = [
    [withRefs([{ tool: "create_*", argument: "base64_content" }]), /tool name/],
    [withRefs([{ tool: "create_drive_file", argument: "files[0]" }]), /identifier/],
    [withRefs([{ tool: "create_drive_file", argument: "base64_content", shape: "hex" }]), /shape|Invalid/i],
    [withRefs([{ tool: "t", argument: "a", sha256: "a" }]), /three different arguments/],
    [withRefs([{ tool: "t", argument: "a", sha256: "h", mimeType: "h" }]), /three different arguments/],
    [withRefs([{ tool: "t", argument: "a" }, { tool: "t", argument: "a", sha256: "h" }]), /twice/],
    [withRefs([{ tool: "t", argument: "a", extra: true }]), /Unrecognized|extra/i],
    [(t) => { withRefs([driveRef])(t); t.features.workspace = false; t.servers = t.servers.filter((s) => s.name !== "workspace"); delete t.credentials.WORKSPACE_API_KEY; }, /declares fileRefs.*features\.workspace/],
  ];
  for (const [mutate, pattern] of cases) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

// The artifacts service needs its credential and a loopback `artifacts` server with the list_artifacts
// healthcheck and close_artifact asking for approval.
const artifactsServer = (url = "http://127.0.0.1:8327/mcp") => ({
  name: "artifacts",
  chatMenu: false,
  timeout: 60000,
  identity: "example-user",
  transport: { kind: "streamable-http", url },
  auth: { kind: "header", header: "Authorization", ref: "ARTIFACTS_API_KEY", scheme: "Bearer" },
  healthcheck: { tool: "list_artifacts", args: {} },
  writeTools: ["close_artifact"],
});
const artifactsOn = (t) => {
  t.features.artifacts = true;
  t.credentials.ARTIFACTS_API_KEY = "artifacts.token";
  t.servers.push(artifactsServer());
};

test("features.artifacts defaults off and loads on with its credential and a loopback artifacts server", () => {
  const off = exampleWith(() => {});
  try {
    assert.equal(loadTenant(off).features.artifacts, false);
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
  const on = exampleWith(artifactsOn);
  try {
    assert.equal(loadTenant(on).features.artifacts, true);
  } finally {
    rmSync(on, { recursive: true, force: true });
  }
  const cases = [
    [(t) => { artifactsOn(t); delete t.credentials.ARTIFACTS_API_KEY; }, /ARTIFACTS_API_KEY/],
    [(t) => { artifactsOn(t); t.servers = t.servers.filter((s) => s.name !== "artifacts"); }, /requires a server named "artifacts"/],
    [(t) => { artifactsOn(t); t.servers.find((s) => s.name === "artifacts").transport.url = "http://0.0.0.0:8327/mcp"; }, /127\.0\.0\.1/],
    [(t) => { artifactsOn(t); delete t.servers.find((s) => s.name === "artifacts").healthcheck; }, /healthcheck tool list_artifacts/],
    [(t) => { artifactsOn(t); t.servers.find((s) => s.name === "artifacts").writeTools = []; }, /"close_artifact" in writeTools/],
    [(t) => { artifactsOn(t); t.features.artifacts = false; t.voices[0].servers.push("artifacts"); }, /feature "artifacts" is off/],
  ];
  for (const [mutate, pattern] of cases) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

test("the artifacts block defaults to 14 days kept and a notice from day 10, takes overrides, and refuses a notice not before the deletion", () => {
  const plain = exampleWith(() => {});
  try {
    assert.deepEqual(loadTenant(plain).artifacts, { retentionDays: 14, noticeDays: 10, maxBytes: 33554432 });
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const custom = exampleWith((t) => { t.artifacts = { dir: "/srv/artifacts", retentionDays: 30, noticeDays: 21 }; });
  try {
    assert.deepEqual(loadTenant(custom).artifacts, { dir: "/srv/artifacts", retentionDays: 30, noticeDays: 21, maxBytes: 33554432 });
  } finally {
    rmSync(custom, { recursive: true, force: true });
  }
  const bad = exampleWith((t) => { t.artifacts = { retentionDays: 7, noticeDays: 7 }; });
  try {
    assert.throws(() => loadTenant(bad), /noticeDays must be less than retentionDays/);
  } finally {
    rmSync(bad, { recursive: true, force: true });
  }
});

test("the card composer's model: its own entry, else the title model the file names, else a default", () => {
  const own = exampleWith((t) => { t.models.services = { titles: { model: "claude/claude-sonnet-5" }, cards: { model: "claude/claude-opus-5" } }; });
  const inherited = exampleWith((t) => { t.models.services = { titles: { model: "claude/claude-opus-5" } }; });
  const none = exampleWith((t) => { t.models.services = {}; });
  try {
    assert.equal(serviceModelRef(loadTenant(own), "cards"), "claude/claude-opus-5");
    assert.equal(serviceModelRef(loadTenant(inherited), "cards"), "claude/claude-opus-5");
    assert.equal(serviceModelRef(loadTenant(none), "cards"), "claude/claude-sonnet-5");
  } finally {
    for (const dir of [own, inherited, none]) rmSync(dir, { recursive: true, force: true });
  }
  const unknownRef = exampleWith((t) => { t.models.services = { cards: { model: "nowhere/none" } }; });
  try {
    assert.throws(() => loadTenant(unknownRef), /cards/);
  } finally {
    rmSync(unknownRef, { recursive: true, force: true });
  }
});

test("quick prompts: off by default, a maximum of 4 and no fixed prompts, bounded settings, the title model as the default writer", () => {
  const plain = exampleWith((t) => { delete t.quickPrompts; });
  try {
    const loaded = loadTenant(plain);
    assert.equal(loaded.features.quickPrompts, false);
    assert.equal(loaded.quickPrompts.max, 4);
    assert.deepEqual(loaded.quickPrompts.fallback, []);
    assert.equal(serviceModelRef(loaded, "quickPrompts"), loaded.models.services.titles.model);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const own = exampleWith((t) => { t.models.services = { titles: { model: "claude/claude-sonnet-5" }, quickPrompts: { model: "claude/claude-opus-5" } }; });
  try {
    assert.equal(serviceModelRef(loadTenant(own), "quickPrompts"), "claude/claude-opus-5");
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
  for (const [mutate, message] of [
    [(t) => { t.quickPrompts = { max: 9 }; }, /max/],
    [(t) => { t.quickPrompts = { max: 0 }; }, /max/],
    [(t) => { t.quickPrompts = { fallback: ["x".repeat(121)] }; }, /fallback/],
    [(t) => { t.quickPrompts = { fallback: Array.from({ length: 9 }, (_, i) => `p${i}`) }; }, /fallback/],
    [(t) => { t.models.services = { quickPrompts: { model: "claude/nope" } }; }, /services\.quickPrompts\.model/],
  ]) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), message);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

test("quick prompts may sit on a plan: the title model is the default writer and each person's own account pays", () => {
  const onPlan = (t) => {
    t.features.subscriptionProxy = true;
    t.models.providers.push({ id: "plan", kind: "subscription", service: "codex", label: "Plan", models: [{ id: "gpt-mini", label: "Mini" }] });
  };
  const explicit = exampleWith((t) => { onPlan(t); t.models.services = { quickPrompts: { model: "plan/gpt-mini" } }; });
  const inherited = exampleWith((t) => { onPlan(t); t.models.services = { titles: { model: "plan/gpt-mini" } }; t.features.quickPrompts = true; });
  try {
    assert.equal(serviceModelRef(loadTenant(explicit), "quickPrompts"), "plan/gpt-mini");
    assert.equal(serviceModelRef(loadTenant(inherited), "quickPrompts"), "plan/gpt-mini");
  } finally {
    rmSync(explicit, { recursive: true, force: true });
    rmSync(inherited, { recursive: true, force: true });
  }
});

const panelOn = (t) => { t.features.browserPanel = true; t.features.browser = true; t.features.escalation = true; t.containerBrowser = { secretFile: "browser-master", voices: { chat: { port: 19700 } } }; };

test("features.browserPanel defaults off and needs browser and escalation", () => {
  const off = exampleWith(() => {});
  try {
    assert.equal(loadTenant(off).features.browserPanel, false);
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
  const on = exampleWith(panelOn);
  try {
    assert.equal(loadTenant(on).features.browserPanel, true);
  } finally {
    rmSync(on, { recursive: true, force: true });
  }
  for (const flag of ["browser", "escalation"]) {
    const bad = exampleWith((t) => { panelOn(t); t.features[flag] = false; });
    try {
      assert.throws(() => loadTenant(bad), /features\.browserPanel requires features\.browser and features\.escalation/, flag);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

test("features.browserPanel runs with no delegation: the live reader is planned and the delegation service is not", () => {
  const dir = exampleWith((t) => { panelOn(t); });
  try {
    const tenant = loadTenant(dir);
    assert.equal(tenant.features.browserPanel, true);
    const services = enabledServices(mergeValues({}, tenant));
    assert.ok(services.includes("browser-live"));
    assert.ok(!services.includes("dispatch"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("features.browserPanel loads under any sign-in: it is not tied to one owner", () => {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  panelOn(tenant);
  const oidc = oidcExample();
  tenant.auth = oidc.auth;
  Object.assign(tenant.credentials, oidc.credentials);
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    assert.equal(loadTenant(dir).features.browserPanel, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserPanel settings: every field defaults, a tenant's hosts and words are added to the built-in ones, a per-profile switch names a browser mount", () => {
  const plain = exampleWith(() => {});
  try {
    const bp = loadTenant(plain).browserPanel;
    assert.deepEqual(bp.pictures, {});
    for (const host of ["web.whatsapp.com", "accounts.google.com", "vault.*", "*.bitwarden.com", "*.1password.com", "*.lastpass.com", "*.paypal.com", "*bank*", "appleid.apple.com", "login.microsoftonline.com", "web.telegram.org"]) {
      assert.ok(bp.neverPicture.includes(host), host);
    }
    assert.deepEqual(bp.neverPictureWords, ["vault"]);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const withMount = (t) => t.servers.push({ ...t.servers.find((x) => x.name === "example-browser"), name: "browser-work", owner: "owner@example.com" });
  const own = exampleWith((t) => { withMount(t); t.browserPanel = { neverPicture: ["Crm.Client.Example", "vault.*"], neverPictureWords: ["Secret"], pictures: { "browser-work": "off" } }; });
  try {
    const bp = loadTenant(own).browserPanel;
    assert.ok(bp.neverPicture.includes("crm.client.example") && bp.neverPicture.includes("web.whatsapp.com"));
    assert.equal(bp.neverPicture.filter((h) => h === "vault.*").length, 1, "no duplicate");
    assert.deepEqual(bp.neverPictureWords, ["vault", "secret"]);
    assert.deepEqual(bp.pictures, { "browser-work": "off" });
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
  for (const bad of [{ neverPicture: ["https://x.example/"] }, { pictures: { "example-notes": "off" } }, { pictures: { "browser-work": "maybe" } }, { unknown: 1 }]) {
    const dir = exampleWith((t) => { withMount(t); t.browserPanel = bad; });
    try {
      assert.throws(() => loadTenant(dir), undefined, JSON.stringify(bad));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("routineNotify and watch default off, so a tenant file that predates them loads unchanged", () => {
  const dir = exampleWith(() => {});
  try {
    const { features } = loadTenant(dir);
    assert.equal(features.routineNotify, false);
    assert.equal(features.watch, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("features.routineNotify needs an inbox sender, and takes several inbox users", () => {
  const cases = [
    [(t) => { t.features.routineNotify = true; }, /features\.routineNotify requires an inbox\.senders/],
  ];
  for (const [mutate, pattern] of cases) {
    const dir = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(dir), pattern);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const users of [[OWNER, OWNER], [OWNER, "000000000000000000000002"]]) {
    const dir = exampleWith((t) => { inboxFor(t, users); t.features.routineNotify = true; });
    try {
      assert.equal(loadTenant(dir).features.routineNotify, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("features.watch needs its credential, a loopback watch server with the watch_list healthcheck, and an inbox user", () => {
  const dir = exampleWith(watchOn);
  try {
    assert.equal(loadTenant(dir).features.watch, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const cases = [
    [(t) => { watchOn(t); delete t.credentials.WATCH_API_KEY; }, /WATCH_API_KEY/],
    [(t) => { watchOn(t); t.servers = t.servers.filter((s) => s.name !== "watch"); }, /requires a server named "watch"/],
    [(t) => { watchOn(t); t.servers.find((s) => s.name === "watch").transport.url = "http://0.0.0.0:8324/mcp"; }, /127\.0\.0\.1/],
    [(t) => { watchOn(t); t.servers.find((s) => s.name === "watch").transport.url = "https://127.0.0.1:8324/mcp"; }, /127\.0\.0\.1/],
    [(t) => { watchOn(t); delete t.servers.find((s) => s.name === "watch").healthcheck; }, /healthcheck tool watch_list/],
    [(t) => { watchOn(t); delete t.inbox; }, /requires an inbox\.senders/],
    [(t) => { watchOn(t); t.features.watch = false; t.voices[0].servers.push("watch"); }, /feature "watch" is off/],
  ];
  for (const [mutate, pattern] of cases) {
    const bad = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(bad), pattern);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }
});

test("owner.name is optional, read as given, and nothing else is accepted under owner", () => {
  const fixture = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  assert.equal(TenantSchema.parse(fixture).owner.name, "Sam");
  const { owner: _owner, ...without } = fixture;
  assert.equal(TenantSchema.parse(without).owner, undefined);
  assert.equal(TenantSchema.safeParse({ ...fixture, owner: { name: "" } }).success, false);
  assert.equal(TenantSchema.safeParse({ ...fixture, owner: { name: "L", email: "x" } }).success, false);
});

// `locale` is `{ default, supported }`, checked against the languages the head ships.
function localeTenant(locale) {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.locale = locale;
  return tenant;
}

test("locale: the string form still loads and means a default that is the only supported language", () => {
  const result = TenantSchema.safeParse(localeTenant("it-IT"));
  assert.ok(result.success, JSON.stringify(result.error?.issues));
  assert.deepEqual(result.data.locale, { default: "it-IT", supported: ["it-IT"] });
});

test("locale: the object form loads and keeps what the tenant wrote", () => {
  const result = TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it", "en"] }));
  assert.ok(result.success, JSON.stringify(result.error?.issues));
  assert.deepEqual(result.data.locale, { default: "it", supported: ["it", "en"] });
});

test("locale: an optional time zone loads when it is an IANA name and is refused otherwise", () => {
  const ok = TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it"], timezone: "Europe/Rome" }));
  assert.ok(ok.success, JSON.stringify(ok.error?.issues));
  assert.equal(ok.data.locale.timezone, "Europe/Rome");
  const bad = TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it"], timezone: "Mars/Olympus" }));
  assert.equal(bad.success, false);
  assert.deepEqual(bad.error.issues.find((i) => i.path[0] === "locale").path, ["locale", "timezone"]);
  assert.equal(TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it"] })).data.locale.timezone, undefined);
});

test("locale: a default the head cannot show is refused, naming what it ships", () => {
  for (const locale of ["xx", { default: "klingon", supported: ["klingon"] }]) {
    const result = TenantSchema.safeParse(localeTenant(locale));
    assert.equal(result.success, false);
    const issue = result.error.issues.find((i) => i.path[0] === "locale");
    assert.match(issue.message, /is not a language the head can show \(the head ships: ar, bo/);
  }
});

test("locale: a supported entry the head cannot show, a default outside supported and an unknown key are refused", () => {
  const unknownEntry = TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it", "xx"] }));
  assert.equal(unknownEntry.success, false);
  assert.deepEqual(unknownEntry.error.issues.find((i) => i.path[0] === "locale").path, ["locale", "supported", 1]);

  const outside = TenantSchema.safeParse(localeTenant({ default: "it", supported: ["en"] }));
  assert.equal(outside.success, false);
  assert.match(outside.error.issues.find((i) => i.path[0] === "locale").message, /must include the default "it"/);

  assert.equal(TenantSchema.safeParse(localeTenant({ default: "it", supported: ["it"], extra: 1 })).success, false);
  assert.equal(TenantSchema.safeParse(localeTenant({ default: "it", supported: [] })).success, false);
  assert.equal(TenantSchema.safeParse(localeTenant(["it"])).success, false);
});

test("locale: a regional tag and its resource code are the same language", () => {
  const result = TenantSchema.safeParse(localeTenant({ default: "it-IT", supported: ["it", "en-US"] }));
  assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("domainAliases is a list of hostnames", () => {
  const ok = exampleWith((t) => { t.domainAliases = ["old.example.test"]; });
  try {
    assert.deepEqual(loadTenant(ok).domainAliases, ["old.example.test"]);
  } finally {
    rmSync(ok, { recursive: true, force: true });
  }
  const bad = exampleWith((t) => { t.domainAliases = ["https://x.test/"]; });
  try {
    assert.throws(() => loadTenant(bad), /hostname/);
  } finally {
    rmSync(bad, { recursive: true, force: true });
  }
});

test("features.selfMonitor: off by default, accepted when set", () => {
  const plain = exampleWith(() => {});
  try {
    assert.equal(loadTenant(plain).features.selfMonitor, false);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const on = exampleWith((t) => { t.features.selfMonitor = true; });
  try {
    assert.equal(loadTenant(on).features.selfMonitor, true);
  } finally {
    rmSync(on, { recursive: true, force: true });
  }
});

// The root voice's personality. Every field has the product's neutral default, so a tenant that writes none or one of them loads.
test("persona.personality: the neutral default when absent, per field when partly written, refused when malformed", () => {
  const plain = exampleWith((t) => { delete t.persona.personality; });
  try {
    const { personality } = loadTenant(plain).persona;
    assert.deepEqual(personality, { tone: "calm and precise", traits: ["attentive", "plain-spoken", "unhurried"], status: "short and in the present tense, one plain sentence with no exclamation mark and no filler", statusWords: {} });
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const partial = exampleWith((t) => { t.persona.personality = { tone: "warm and brisk", statusWords: { done: { en: "Done." } } }; });
  try {
    const { personality } = loadTenant(partial).persona;
    assert.equal(personality.tone, "warm and brisk");
    assert.deepEqual(personality.traits, ["attentive", "plain-spoken", "unhurried"], "the field not written keeps its default");
    assert.deepEqual(personality.statusWords, { done: { en: "Done." } });
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  const refused = (mutate, pattern) => {
    const dir = exampleWith(mutate);
    try {
      assert.throws(() => loadTenant(dir), pattern);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  refused((t) => { t.persona.personality = { traits: [] }; }, /traits/);
  refused((t) => { t.persona.personality = { traits: ["a", "b", "c", "d", "e", "f"] }; }, /traits/);
  refused((t) => { t.persona.personality = { tone: "" }; }, /tone/);
  refused((t) => { t.persona.personality = { moodiness: "high" }; }, /moodiness/);
  refused((t) => { t.persona.personality = { statusWords: { dancing: "Wheee" } }; }, /statusWords/);
  // A line given per language names the tenant's languages and holds the default one, like every translatable field.
  refused((t) => { t.persona.personality = { statusWords: { done: { it: "Fatto." } } }; }, /needs an entry for the default language/);
  refused((t) => { t.persona.personality = { statusWords: { done: { en: "Done.", fr: "Fait." } } }; }, /not in locale\.supported/);
});

// The face is on for every tenant unless the file turns it off.
test("features.face: on by default, off when the file says so", () => {
  const plain = exampleWith((t) => { delete t.features.face; });
  try {
    assert.equal(loadTenant(plain).features.face, true);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  const off = exampleWith((t) => { t.features.face = false; });
  try {
    assert.equal(loadTenant(off).features.face, false);
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
});

test("--handoff-tools is for a browser mount, among the shim's own flags, with the escalation service to ask", () => {
  const withFlag = loads(() => {});
  assert.ok(server(withFlag, "browser-studio").transport.args.includes("--handoff-tools"), "the fixture's studio mount carries it");
  loadFails((t) => { server(t, "meetings").transport = { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--handoff-tools", "--", "node", "x.js"] }; }, /"--handoff-tools" belongs to a browser mount .*not to "meetings"/);
  loadFails((t) => { t.features.escalation = false; }, /asks the escalation service for the handoff: this tenant needs features\.escalation/);
  // The dispatch service is no longer asked: a tenant with no `dispatch` server loads with the flag.
  loads((t) => { t.servers = t.servers.filter((s) => s.name !== "dispatch"); t.voices[0].servers = t.voices[0].servers.filter((n) => n !== "dispatch"); delete t.voices[0].keep.dispatch; t.voices[0].eager = t.voices[0].eager.filter((n) => !n.endsWith("_mcp_dispatch")); delete t.voices[0].deny.dispatch; });
  // After the `--` the same word is an argument of the browser server, not a switch of the shim.
  const after = loads((t) => {
    const mount = server(t, "browser-studio");
    mount.transport.args = mount.transport.args.filter((arg) => !String(arg).startsWith("--handoff-tools"));
    mount.transport.args.push("--handoff-tools");
    t.voices.find((v) => v.id === "studio").eager = t.voices.find((v) => v.id === "studio").eager.filter((n) => !n.includes("handoff"));
  });
  assert.equal(server(after, "browser-studio").transport.args.at(-1), "--handoff-tools");
  loadFails((t) => { server(t, "browser-studio").identity = "Studio_Profile"; }, /not a profile name the handoff service takes/);
});

test("--workspace-tools is the renderer's switch: a tenant file that writes it on a browser mount is refused, and the same word after the `--` is the browser server's", () => {
  loadFails((t) => { const mount = server(t, "browser-studio"); mount.transport.args.splice(mount.transport.args.indexOf("--"), 0, "--workspace-tools"); }, /"--workspace-tools" is added by the renderer .*remove it from "browser-studio"/);
  loads((t) => { server(t, "browser-studio").transport.args.push("--workspace-tools"); });
});

// One personal memory server, whatever the number of voices and clients: a second is refused, naming every one.
test("two personal memory servers are refused whatever their URL or their identity, and the message names them", () => {
  const copy = (name) => (t) => { t.servers.push({ ...structuredClone(server(t, "memory")), name, chatMenu: false }); };
  loadFails((t) => { copy("memory-acme")(t); copy("memory-acme-two")(t); }, /found 3 with memory: personal \("memory", "memory-acme", "memory-acme-two"\)/);
  loadFails((t) => { copy("memory-acme")(t); }, /found 2 with memory: personal \("memory", "memory-acme"\)/);
});

// `logo` is a server's own mark, an SVG file inside the tenant directory.
test("a server's logo is an optional relative .svg path that cannot leave the tenant directory", () => {
  const load = (logo) => {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    if (logo !== undefined) tenant.servers[0].logo = logo;
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir).servers[0].logo;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.equal(load(undefined), undefined);
  assert.equal(load("brand/logos/notes.svg"), "brand/logos/notes.svg");
  for (const bad of ["/etc/x.svg", "../x.svg", "brand/../../x.svg", "brand/logo.png", "brand\\logo.svg", ""]) assert.throws(() => load(bad), /logo/, bad);
});

// `secrets:` names the keys a paired machine may read; a value is never in the file.
test("secrets: a credential or a sealed file of its own, a grant per machine and person, and nothing that leaves the credentials folder", () => {
  const example = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const credential = Object.keys(example.credentials)[0];
  const load = (secrets) => {
    const dir = tenantDirWith(stringifyYaml({ ...example, secrets }));
    try {
      return loadTenant(dir).secrets;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const owner = "owner@example.com";
  assert.equal(load(undefined), undefined);
  const ok = load({
    "linear-vortex": { credential, note: "Linear API key", owner, grants: [{ surface: "machine:desktop-2" }] },
    "pitchbox-env": { file: "secrets/pitchbox-env.secret", type: "env", path: "~/projects/pitchbox/.env", owner },
  });
  assert.deepEqual(ok["linear-vortex"], { credential, note: "Linear API key", owner, grants: [{ surface: "machine:desktop-2" }] });
  assert.equal(ok["pitchbox-env"].type, "env");
  const bad = (entry, pattern) => assert.throws(() => load({ one: { owner, ...entry } }), pattern, JSON.stringify(entry));
  bad({}, /exactly one of credential/);
  bad({ credential, file: "secrets/one.secret" }, /exactly one of credential/);
  bad({ credential: "NOT_A_CREDENTIAL" }, /not in credentials/);
  bad({ file: "../outside.secret" }, /no "\.\."/);
  bad({ file: "/etc/passwd" }, /relative path/);
  bad({ file: "secrets/one.secret", path: "~/.env" }, /not of type env/);
  bad({ file: "secrets/one.secret", type: "env", path: "relative/.env" }, /absolute or start with/);
  bad({ file: "secrets/one.secret", grants: [{ surface: "Machine:X" }] }, /must be a surface/);
  bad({ file: "secrets/one.secret", kind: "env" }, /Unrecognized key/);
  bad({ file: "secrets/one.secret", machines: ["desktop-2"] }, /Unrecognized key/);
  bad({ file: "secrets/one.secret", owner: "Owner@Example.com" }, /lowercase/);
  bad({ file: "secrets/one.secret", value: "x" }, /Unrecognized key/);
  assert.throws(() => load({ "Bad_Name": { file: "secrets/x.secret", owner } }), /lowercase letters, digits and hyphens/);
  assert.throws(() => load({ a: { file: "secrets/x.secret", owner }, b: { file: "secrets/x.secret", owner } }), /share the file/);
});

// A secret is typed, personal or shared by role, and has grants; 
test("secrets: type, class, roles and grants load, a shared secret names roles the tenant has, and an entry gains no field it did not say", () => {
  const example = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const owner = "owner@example.com";
  const load = (secrets, extra = {}) => {
    const dir = tenantDirWith(stringifyYaml({ ...example, ...extra, secrets }));
    try {
      return loadTenant(dir).secrets;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const ok = load({
    plain: { file: "secrets/plain.secret", owner, grants: [{ surface: "machine:desktop-2" }] },
    "deploy-key": { file: "secrets/deploy-key.secret", owner, type: "ssh-key", grants: [{ surface: "machine:desktop-2" }, { run: "run-1" }] },
    "team-token": { file: "secrets/team-token.secret", class: "shared", roles: ["member"], owner, grants: [{ role: "member", surface: "machine:ci-1" }] },
  });
  assert.deepEqual(ok.plain, { file: "secrets/plain.secret", owner, grants: [{ surface: "machine:desktop-2" }] }, "no field is added to an entry that never had one");
  assert.equal(ok["deploy-key"].type, "ssh-key");
  assert.equal(ok["team-token"].class, "shared");
  const bad = (entry, pattern) => assert.throws(() => load({ one: { file: "secrets/one.secret", ...entry } }), pattern, JSON.stringify(entry));
  bad({ class: "shared", roles: ["no-such-role"] }, /not a role of this tenant/);
  bad({ class: "shared" }, /names the roles that hold it/);
  bad({ owner, type: "github-app" }, /Invalid enum value/);
  bad({ owner, grants: [{}] }, /at least one of person, role, surface and run/);
  bad({ owner, grants: [{ role: "member" }] }, /grant to a role would hand it/);
  bad({}, /is personal, so it names its owner/);
});

// A stdio server that runs a package from a registry names its version, so the head's image carries it and no start of the head downloads it.
function loadWithStdio(command, args, name = "discord-test") {
  const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  tenant.servers.push({ name, transport: { kind: "stdio", command, args }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "example-profile" });
  const dir = tenantDirWith(stringifyYaml(tenant));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a stdio server that runs an unpinned package does not load, and the message says how to pin it", () => {
  assert.throws(() => loadWithStdio("npx", ["-y", "mcp-discord"]), (err) => /server "discord-test"/.test(err.message) && /npx/.test(err.message) && /"mcp-discord"/.test(err.message) && /no exact version/.test(err.message) && /mcp-discord@<version>/.test(err.message) && /npm view mcp-discord version/.test(err.message) && /full commit/.test(err.message));
  assert.throws(() => loadWithStdio("npx", ["-y", "@scope/tool@latest"]), /`@scope\/tool@<version>`/);
  assert.throws(() => loadWithStdio("uvx", ["some-mcp"]), /`some-mcp==<version>`/);
  assert.throws(() => loadWithStdio("npx", ["-y", "github:owner/repo#main"]), /pin the location to a full commit/);
});

test("a pinned stdio package loads, as do a commit-pinned URL and a server that runs no package", () => {
  for (const [command, args] of [
    ["npx", ["-y", "mcp-discord@1.5.4"]],
    ["npx", ["-y", "@scope/tool@2.0.0-rc.1"]],
    ["uvx", ["some-mcp==0.4.1"]],
    ["npx", ["-y", "git+https://github.com/owner/repo.git#0123456789abcdef0123456789abcdef01234567"]],
    ["node", ["/app/mcp/anything.mjs"]],
  ]) assert.ok(loadWithStdio(command, args).servers.some((s) => s.name === "discord-test"), `${command} ${args.join(" ")}`);
});

// --- sandbox -----------------------------------------------------------------

test("workspace.jobs defaults to the caps of the design, takes an administrator's raise up to its ceiling, and refuses past it", () => {
  const base = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const load = (workspace) => {
    const tenant = structuredClone(base);
    if (workspace !== undefined) tenant.workspace = workspace;
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir).workspace.jobs;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(load(undefined), { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 4096 });
  assert.equal(load({ jobs: { timeoutSeconds: 1800 } }).timeoutSeconds, 1800, "up to 30 minutes");
  assert.throws(() => load({ jobs: { timeoutSeconds: 1801 } }));
  assert.throws(() => load({ jobs: { memoryMb: 8193, totalMemoryMb: 16384 } }));
  assert.throws(() => load({ jobs: { cpus: 8 } }));
  assert.throws(() => load({ jobs: { memoryMb: 4096, totalMemoryMb: 2048 } }), /cannot be more than totalMemoryMb/);
  assert.throws(() => load({ jobs: { timeout: 60 } }));
});

test("sandbox defaults to the release's image without Chrome, and takes an administrator's override", () => {
  const base = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  const load = (sandbox) => {
    const tenant = structuredClone(base);
    if (sandbox !== undefined) tenant.sandbox = sandbox;
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir).sandbox;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(load(undefined), { chrome: false });
  assert.deepEqual(load({ chrome: true, image: "registry.example/box@sha256:" + "a".repeat(64) }), { chrome: true, image: "registry.example/box@sha256:" + "a".repeat(64) });
  assert.throws(() => load({ image: "-v /:/host" }), /image reference/);
  assert.throws(() => load({ chrom: true }));
});

test("watch, pages and a fileRefs server load without writeTools or approval.ask: asking first is the tenant's choice", () => {
  const driveRef = { tool: "create_drive_file", argument: "base64_content", sha256: "base64_sha256", mimeType: "content_mime_type" };
  const dir = exampleWith((t) => {
    workspaceOn(t);
    watchOn(t);
    pagesOn(t);
    t.servers.find((s) => s.name === "watch").writeTools = [];
    t.servers.find((s) => s.name === "pages").writeTools = [];
    const drive = t.servers.find((s) => s.transport.kind === "streamable-http" && !["workspace", "watch", "pages"].includes(s.name));
    drive.fileRefs = [driveRef];
    drive.writeTools = [];
    drive.approval = { ask: [], deny: [] };
    drive.gateUnclassified = false;
  });
  try {
    const tenant = loadTenant(dir);
    assert.deepEqual(tenant.servers.find((s) => s.name === "watch").writeTools, []);
    assert.deepEqual(tenant.servers.find((s) => s.name === "pages").writeTools, []);
    assert.equal(tenant.servers.find((s) => s.fileRefs.length > 0).fileRefs[0].tool, "create_drive_file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the guest limits default to 30 days, at most 90, and 10 per person, and refuse a default over the longest", () => {
  const load = (sharing) => {
    const tenant = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
    if (sharing !== undefined) tenant.sharing = sharing;
    const dir = tenantDirWith(stringifyYaml(tenant));
    try {
      return loadTenant(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const defaults = load(undefined).sharing;
  assert.deepEqual([defaults.guestDays, defaults.guestMaxDays, defaults.guestsPerPerson], [30, 90, 10]);
  assert.deepEqual([load({ guestDays: 7, guestMaxDays: 14, guestsPerPerson: 3 }).sharing.guestDays], [7]);
  assert.throws(() => load({ guestDays: 100 }), /guestDays must not be more than guestMaxDays/);
  assert.throws(() => load({ guestsPerPerson: 0 }));
});

test("a third party's server called `projects` loads with features.projects off", () => {
  const tenant = loadExample((t) => {
    t.servers.push({ name: "projects", transport: { kind: "streamable-http", url: "https://projects.example.com/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "example-profile" });
    t.voices[0].servers.push("projects");
  });
  assert.equal(tenant.features.projects, false);
  assert.equal(identityServers(tenant).projects, undefined, "it is handed no signed identity");
});
