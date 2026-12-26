import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadTenant, parseTenantText } from "../tenant/tenant.mjs";
import { renderSecrets } from "../render/render-env.mjs";
import { FEATURE_PRESETS, INGRESS_KINDS, buildTenant, checkAnswers, credentialPlan, presetFeatures, tenantFiles } from "./scaffold.mjs";
import { mountOfProfile } from "../services/browser-broker/profile-mount.mjs";

const base = { domain: "vera.example.test", adminEmail: "admin@vera.example.test" };

/** Writes the scaffold into a temp directory and loads it with the real schema. */
function load(answers) {
  const tenant = buildTenant(answers);
  const dir = mkdtempSync(join(tmpdir(), "scaffold-"));
  try {
    for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("every preset and ingress kind builds a tenant the schema loads", () => {
  for (const features of FEATURE_PRESETS) {
    for (const kind of INGRESS_KINDS) {
      const answers = {
        ...base,
        features,
        ingress: kind === "private" ? { kind, address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"] } : kind === "acme" ? { kind, email: "ops@example.test" } : { kind },
        browserEgress: features === "full" ? ["example.com"] : [],
      };
      const tenant = load(answers);
      assert.equal(tenant.deploy.ingress.kind, kind);
    }
  }
});

test("the defaults are neutral: a generic id and persona, the standard preset, the public certificate", () => {
  const tenant = load(base);
  assert.equal(tenant.id, "vera");
  assert.equal(tenant.persona.name, "Vera");
  assert.equal("dispatch" in tenant.features, false, "a new install is not given the coding agents");
  assert.equal(tenant.features.browser, false);
  assert.equal(tenant.features.skills, false, "skills needs a repository of its own: left to Settings");
  assert.equal(tenant.deploy.ingress.kind, "acme");
});

test("memory is in the standard and full presets: the owner's archive, the group's, Hindsight's key and a prompt that says what is true", () => {
  for (const features of ["standard", "full"]) {
    const tenant = load({ ...base, features, browserEgress: features === "full" ? ["example.com"] : [] });
    assert.equal(tenant.features.memory, true, features);
    const [mine, group] = ["memory", "team-memory"].map((name) => tenant.servers.find((s) => s.name === name));
    assert.equal(mine.memory, "personal");
    assert.equal(mine.scope, "user", "every person has a bank of their own");
    assert.equal(mine.identity, "vera-owner");
    assert.equal(mine.transport.url, "http://127.0.0.1:8333/mcp/vera-owner/", "through the gate, one bank");
    assert.equal(group.memory, "group");
    assert.equal(group.scope, "install");
    assert.equal(group.identity, "vera-team");
    assert.equal(group.gateUnclassified, true, "a write to the group's archive asks");
    for (const server of [mine, group]) assert.deepEqual(server.auth, { kind: "header", header: "Authorization", ref: "HINDSIGHT_API_KEY", scheme: "Bearer" });
    assert.deepEqual(tenant.credentials.HINDSIGHT_API_KEY, "hindsight.token");
    assert.ok(tenant.voices[0].servers.includes("memory") && tenant.voices[0].servers.includes("team-memory"));
    assert.ok(tenant.voices[0].keep["team-memory"].includes("retain_mcp_team-memory"));
    assert.ok(!tenant.voices[0].keep.memory.some((tool) => /delete|clear|update_bank/.test(tool)), "no destructive tool is kept");
  }
  const files = tenantFiles(buildTenant(base));
  assert.match(files["prompts/memory.md"], /two archives/i);
  assert.doesNotMatch(files["prompts/memory.md"], /keeps no long-term memory/);
  const minimal = load({ ...base, features: "minimal" });
  assert.equal(minimal.features.memory, false, "the smallest install runs no Hindsight");
  assert.ok(!minimal.servers.some((s) => s.memory) && !("HINDSIGHT_API_KEY" in minimal.credentials));
  assert.match(tenantFiles(buildTenant({ ...base, features: "minimal" }))["prompts/memory.md"], /keeps no long-term memory/);
});

test("an API key is the provider's; an address in front of it goes to the provider", () => {
  const key = load(base);
  assert.equal(key.models.providers[0].kind, "anthropic");
  assert.equal(key.models.providers[0].baseURL, undefined);
  assert.equal(key.credentials.ANTHROPIC_ENDPOINT_URL, undefined);
  const proxied = load({ ...base, anthropicBaseUrl: "https://llm.example.test/" });
  assert.equal(proxied.models.providers[0].kind, "anthropic");
  assert.equal(proxied.models.providers[0].baseURL, "https://llm.example.test");
  assert.ok(proxied.credentials.ANTHROPIC_API_KEY && proxied.credentials.ANTHROPIC_ENDPOINT_URL);
  assert.equal(proxied.models.services.research, undefined, "an endpoint in front of the key may not carry the search tool");
  assert.ok(key.models.services.research);
});

test("a fresh scaffold names no delegation: no dispatch feature, server, key, harness or sender, and no voice that delegates", () => {
  for (const features of FEATURE_PRESETS) {
    const tenant = buildTenant({ ...base, features, browserEgress: features === "full" ? ["example.com"] : [] });
    const text = tenantFiles(tenant)["tenant.yaml"];
    assert.equal("dispatch" in tenant.features, false, features);
    assert.equal(tenant.containerHarness, undefined, features);
    assert.equal(tenant.dispatch, undefined, features);
    assert.equal(tenant.servers.some((server) => server.name === "dispatch"), false, features);
    assert.equal(tenant.credentials.DISPATCH_API_KEY, undefined, features);
    assert.equal(tenant.credentials.DISPATCH_INBOX_TOKEN, undefined, features);
    assert.doesNotMatch(text, /containerHarness|DISPATCH_|delegat/i, features);
    assert.doesNotMatch(tenant.voices[0].description, /delegat/i, features);
  }
  assert.deepEqual(buildTenant(base).inbox.senders.map((sender) => [sender.name, sender.tokenRef]), [["inbox", "INBOX_TOKEN"]]);
});

test("an install made before the rename keeps its sender `dispatch` and DISPATCH_INBOX_TOKEN: it loads and its token is still the head's", () => {
  const clientsDir = mkdtempSync(join(tmpdir(), "scaffold-clients-"));
  const outDir = mkdtempSync(join(tmpdir(), "scaffold-out-"));
  try {
    const tenant = buildTenant(base);
    tenant.inbox.senders = [{ name: "dispatch", tokenRef: "DISPATCH_INBOX_TOKEN", userId: "65f0c0ffee0000000000abcd" }];
    delete tenant.credentials.INBOX_TOKEN;
    tenant.credentials.DISPATCH_INBOX_TOKEN = "dispatch-inbox.token";
    const loaded = parseTenantText(tenantFiles(tenant)["tenant.yaml"], "tenant.yaml");
    assert.deepEqual(loaded.inbox.senders, [{ name: "dispatch", tokenRef: "DISPATCH_INBOX_TOKEN", userId: "65f0c0ffee0000000000abcd" }]);
    mkdirSync(join(clientsDir, loaded.id), { recursive: true });
    for (const file of Object.values(loaded.credentials)) writeFileSync(join(clientsDir, loaded.id, file), `${file}-value\n`);
    const written = readFileSync(renderSecrets(loaded, { clientsDir, outDir }).path, "utf8");
    assert.match(written, /^TENANT_INBOX_TOKENS=\{"dispatch-inbox.token-value":"65f0c0ffee0000000000abcd"\}$/m);
    assert.doesNotMatch(written, /^DISPATCH_INBOX_TOKEN=/m);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the full preset has a browser whose allowed hosts are the answer and nothing else", () => {
  const tenant = load({ ...base, features: "full", browserEgress: ["example.com", "*.example.org"] });
  assert.deepEqual(tenant.containerBrowser.voices.chat.egress, ["example.com", "*.example.org"]);
  assert.equal(load({ ...base, features: "full" }).containerBrowser.voices.chat.egress.length, 0, "a browser reaches nothing until the admin says where it may go");
  assert.equal(load(base).containerBrowser, undefined);
});

test("the browser mount is found by the profile of the voice that uses it, so a screen handoff on a fresh install reads as open", () => {
  const tenant = load({ ...base, features: "full" });
  const voice = Object.keys(tenant.containerBrowser.voices)[0];
  assert.equal(mountOfProfile(tenant, voice), "browser", "the profile the browser container is named after is the one the mount drives");
  assert.equal(mountOfProfile(tenant, tenant.id), null, "the tenant id is not a Chrome profile");
});

test("the inbox user is the placeholder until the admin exists, then theirs", () => {
  assert.equal(buildTenant(base).inbox.senders[0].userId, "000000000000000000000000");
  assert.equal(buildTenant({ ...base, adminUserId: "65f0c0ffee0000000000abcd" }).inbox.senders[0].userId, "65f0c0ffee0000000000abcd");
  assert.equal(buildTenant({ ...base, features: "minimal" }).inbox, undefined);
});

test("the first admin is the owner from the first write, and their head id follows when known", () => {
  assert.deepEqual(buildTenant(base).access, { owner: "admin@vera.example.test", ownAccounts: "by-permission" });
  assert.deepEqual(buildTenant({ ...base, adminEmail: "Ada@Example.Test", adminUserId: "65f0c0ffee0000000000abcd" }).access, { owner: "ada@example.test", ownerUserId: "65f0c0ffee0000000000abcd", ownAccounts: "by-permission" });
  assert.equal(load({ ...base, features: "full" }).servers.find((s) => s.name === "browser").owner, "admin@vera.example.test", "a browser mount names its owner");
  assert.throws(() => buildTenant({ ...base, adminEmail: undefined }), /admin email/);
});

test("every credential the tenant names has a recipe, and no value is ever in the tenant file", () => {
  for (const features of FEATURE_PRESETS) {
    const tenant = buildTenant({ ...base, features, ingress: { kind: "internal" } });
    const plan = credentialPlan(tenant);
    assert.equal(plan.length, Object.keys(tenant.credentials).length);
    const files = tenantFiles(tenant)["tenant.yaml"];
    assert.doesNotMatch(files, /sk-ant|-----BEGIN|[0-9a-f]{64}/);
  }
});

test("the plan of a tenant that came from elsewhere keeps its own file names, derives each browser voice's bearer, and leaves a `path:` ref alone", () => {
  const tenant = buildTenant({ ...base, features: "full", browserEgress: ["example.com"] });
  tenant.containerBrowser.voices.client = { port: 9392, egress: [] };
  tenant.servers.push({ name: "browser-client", transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-http-client.mjs", "--browserUrl", "http://127.0.0.1:9392"], env: { BROWSER_TOKEN: "BROWSER_TOKEN_CLIENT" } } });
  tenant.credentials.BROWSER_TOKEN_CLIENT = "browser-client.token";
  tenant.credentials.LINEAR_API_KEY = "linear.pat"; // a vendor's token: no recipe
  tenant.credentials.DISPATCH_API_KEY = { path: "personal/dispatch.token" }; // lives in another directory
  tenant.credentials.TENANT_PUSH_PUBLIC_KEY = "tenant-push-public-key.secret"; // a known ref, a file name of its own
  const plan = Object.fromEntries(credentialPlan(tenant).map((p) => [p.ref, p]));
  assert.deepEqual(plan.BROWSER_TOKEN_CLIENT, { ref: "BROWSER_TOKEN_CLIENT", file: "browser-client.token", recipe: "derived-browser-token", profile: "client" });
  assert.equal(plan.BROWSER_TOKEN_CHAT.profile, "chat");
  assert.deepEqual(plan.LINEAR_API_KEY, { ref: "LINEAR_API_KEY", file: "linear.pat", recipe: "given" });
  assert.equal(plan.DISPATCH_API_KEY, undefined);
  assert.equal(plan.TENANT_PUSH_PUBLIC_KEY.file, "tenant-push-public-key.secret");
});

test("the answers are checked, each problem naming the answer", () => {
  assert.deepEqual(checkAnswers(base), []);
  const bad = checkAnswers({ id: "Bad_Id", domain: "localhost", ingress: { kind: "carrier-pigeon", email: "nope" }, anthropicBaseUrl: "ftp://x", features: "huge", browserEgress: ["10.0.0.1"] });
  for (const word of ["tenant id", "domain", "access kind", "certificate contact", "Anthropic address", "feature preset", "browser host"]) {
    assert.ok(bad.some((p) => p.includes(word)), `${word}: ${bad.join(" | ")}`);
  }
  assert.throws(() => buildTenant({ ...base, domain: "nope" }), /not a hostname/);
  assert.ok(checkAnswers({ ...base, ingress: { kind: "internal", email: "ops@example.test" } }).some((p) => p.includes("only makes sense with access kind acme")));
});

test("presets only ever turn on, never invent, flags and `minimal` runs nothing optional", () => {
  assert.deepEqual(Object.values(presetFeatures("minimal")).filter(Boolean), []);
  const standard = presetFeatures("standard");
  const full = presetFeatures("full");
  for (const [flag, on] of Object.entries(standard)) if (on) assert.equal(full[flag], true, `full keeps ${flag}`);
});

test("--no-memory keeps the preset's other services and leaves out Hindsight, the memory servers and the memory prompt", () => {
  const on = load({ ...base, features: "full", browserEgress: ["example.com"] });
  const off = load({ ...base, features: "full", browserEgress: ["example.com"], memory: false });
  assert.equal(on.features.memory, true);
  assert.equal(off.features.memory, false);
  assert.equal(off.features.browser, true, "the rest of the preset is unchanged");
  assert.ok(!off.servers.some((s) => s.name === "memory" || s.name === "team-memory"));
  assert.ok(on.servers.some((s) => s.name === "memory"));
});

const oidc = { kind: "oidc", provider: "google", allowedDomains: ["vera.example.test"] };

test("an install with company sign-in builds a tenant the schema loads: the provider block, the three credentials with their recipes, and no owner id until they sign in", () => {
  const tenant = load({ ...base, auth: oidc });
  assert.deepEqual(tenant.auth, { kind: "oidc", provider: "google", allowedDomains: ["vera.example.test"], joinPolicy: "roster" });
  assert.equal(tenant.access.owner, "admin@vera.example.test");
  assert.equal(tenant.access.ownerUserId, undefined, "bound when the owner has signed in (veractl auth bind-owner)");
  const recipes = Object.fromEntries(credentialPlan(tenant).map((c) => [c.ref, c.recipe]));
  assert.equal(recipes.OIDC_CLIENT_ID, "given");
  assert.equal(recipes.OIDC_CLIENT_SECRET, "given");
  assert.equal(recipes.OPENID_SESSION_SECRET, "hex32", "made like JWT_SECRET: the head configures no OpenID without it");
  assert.equal(load(base).auth.kind, "email-only");
  assert.equal(load(base).credentials.OPENID_SESSION_SECRET, undefined, "an email installation carries none");
});

test("the provider's own fields reach the tenant: an Entra directory, a generic issuer, a label", () => {
  assert.equal(load({ ...base, auth: { ...oidc, provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" } }).auth.tenantId, "11111111-2222-3333-4444-555555555555");
  assert.equal(load({ ...base, auth: { ...oidc, provider: "generic", issuer: "https://idp.example.test/realms/acme", label: "Sign in with Acme" } }).auth.label, "Sign in with Acme");
});

test("the sign-in answers are checked with the others, each problem naming the answer", () => {
  assert.deepEqual(checkAnswers({ ...base, auth: oidc }), []);
  assert.match(checkAnswers({ ...base, auth: { ...oidc, joinPolicy: "everyone" } }).join(";"), /--join-policy must be roster or domain/);
  assert.deepEqual(checkAnswers({ ...base, auth: { ...oidc, joinPolicy: "domain" } }), []);
  assert.match(checkAnswers({ ...base, auth: { ...oidc, allowedDomains: [] } }).join(";"), /at least one allowed email domain/);
  assert.match(checkAnswers({ ...base, auth: { ...oidc, allowedDomains: ["nodot"] } }).join(";"), /"nodot" is not an email domain/);
  assert.match(checkAnswers({ ...base, auth: { ...oidc, allowedDomains: ["other.example.test"] } }).join(";"), /domain must be one of the allowed domains/);
  assert.throws(() => buildTenant({ ...base, auth: { ...oidc, provider: "generic" } }), /needs the provider's issuer/);
});
