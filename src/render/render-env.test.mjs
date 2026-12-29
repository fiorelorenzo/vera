import { test } from "node:test";
import assert from "node:assert/strict";
import { keyringFile, readKeyring } from "../secrets/identity-key.mjs";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, statSync } from "node:fs";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { VERA_PROFILE_MARKERS, VERA_RULES_MARKERS } from "./render-prompt.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderEnv, renderSecrets, ensureOidcSessionSecret, memoryBank, groupMemoryBank, hindsightOrigin, DEFAULT_TEMPLATE_PATH } from "./render-env.mjs";
import { useAnthropic, useBedrock, useVertex } from "../tenant/tenant-models.fixture.mjs";

// The identity key is created under the config home: a scratch one, never the real one.
process.env.VERA_CONFIG_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "render-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));

function fixtureTenant() {
  const dir = mkdtempSync(join(tmpdir(), "render-env-test-"));
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The generated keys (browser gate, identity) are not credentials this tenant declared; these tests are about the declared ones. */
const GENERATED_KEYS = ["BROWSER_GATE_KEY=", "VERA_IDENTITY_KEY=", "VERA_IDENTITY_SCHEME=", "VERA_NOTICE_KEYS=", "MEMORY_GATE_KEY="];
const withoutGateKey = (text) => text.split("\n").filter((line) => !GENERATED_KEYS.some((key) => line.startsWith(key))).join("\n");

/** A scratch directory with credential files laid out the way `renderSecrets` expects. */
function scratchClientsDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "render-env-clients-"));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("renderEnv resolves every {{token}} the template declares", () => {
  const text = renderEnv(fixtureTenant());
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
  assert.match(text, /APP_TITLE=Aria\n/);
  assert.match(text, /DOMAIN_CLIENT=https:\/\/vera\.homebase\.example\.com\n/);
  assert.match(text, /ALLOW_EMAIL_LOGIN=true\n/);
  assert.match(text, /ALLOW_SOCIAL_LOGIN=false\n/);
  assert.match(text, /ANTHROPIC_MODELS=claude-sonnet-4-5-20250929,claude-haiku-4-5-20251001/);
});

// The footer reaches LibreChat ONLY through this env var (the fork's
// `interfaceSchema` strips `interface.customFooter` from librechat.yaml), and the Help/FAQ
// line appears only for a tenant that sets `helpUrl`, since the fork's own
// `https://librechat.ai` default answers a whitelabel tenant exactly as badly as no line.
test("CUSTOM_FOOTER carries tenant.footer; HELP_AND_FAQ_URL only when the tenant sets helpUrl", () => {
  const withoutHelp = renderEnv(fixtureTenant());
  assert.match(withoutHelp, /^CUSTOM_FOOTER=Aria · assistant$/m);
  assert.doesNotMatch(withoutHelp, /^HELP_AND_FAQ_URL=/m);
  assert.doesNotMatch(withoutHelp, /\{\{(?!VERA_USER_BANK)/);

  const tenant = fixtureTenant();
  tenant.helpUrl = "https://homebase.example.com/guida";
  const withHelp = renderEnv(tenant);
  assert.match(withHelp, /^HELP_AND_FAQ_URL=https:\/\/homebase\.example\.com\/guida$/m);
});

test("the base of somebody who is only in a team is rendered with teams alone, and holds nothing of the tenant", () => {
  const MARK = "zzmarker";
  const dir = mkdtempSync(join(tmpdir(), "render-env-marked-"));
  try {
    const file = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
    file.owner.name = `${MARK} owner`;
    Object.assign(file.persona, { name: `${MARK} persona`, description: `${MARK} description` });
    Object.assign(file, { welcome: `${MARK} welcome`, footer: `${MARK} footer` });
    for (const voice of file.voices) Object.assign(voice, { label: `${MARK} ${voice.id}`, description: `${MARK} voice description` });
    for (const server of file.servers) server.title = `${MARK} ${server.name}`;
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(file), "utf8");
    mkdirSync(join(dir, "prompts", "voice"), { recursive: true });
    for (const name of ["prompts/memory.md", "prompts/surfaces.md", ...file.voices.map((voice) => voice.prompt)]) writeFileSync(join(dir, name), `${MARK} of ${name}\n`, "utf8");
    const tenant = loadTenant(dir);
    assert.equal(renderEnv(tenant).includes("TENANT_OUTSIDER_BASE="), false);

    tenant.features.teams = true;
    const line = renderEnv(tenant).split("\n").find((l) => l.startsWith("TENANT_OUTSIDER_BASE="));
    const value = line.slice("TENANT_OUTSIDER_BASE=".length);
    assert.match(value, /^'[^'\n]*'$/, "compose reads it literally");
    const base = JSON.parse(value.slice(1, -1));
    assert.doesNotMatch(base, new RegExp(`${MARK}|Aria|Sam\\b|homebase|italiano`, "i"));
    assert.match(base, /the answer is "Vera"/);
    assert.match(base, /correct_memory/, "their own memory, where the installation keeps one");
    assert.doesNotMatch(base, /tool_search/, "their agent loads every tool it has");
    for (const markers of [VERA_RULES_MARKERS, VERA_PROFILE_MARKERS]) assert.ok(base.includes(`${markers.open}\n`) && base.includes(`${markers.close}\n`), "the head can put the person's own rules and profile in");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TENANT_QUICK_PROMPTS is rendered only with the feature on, and names the maximum, the writer and the fixed prompts", () => {
  const off = fixtureTenant();
  assert.equal(renderEnv(off).includes("TENANT_QUICK_PROMPTS="), false);
  const on = fixtureTenant();
  on.features.quickPrompts = true;
  on.quickPrompts = { max: 3, fallback: ["It's the first", "Second"] };
  const line = renderEnv(on).split("\n").find((l) => l.startsWith("TENANT_QUICK_PROMPTS="));
  assert.ok(line, "the line is rendered");
  const json = JSON.parse(line.slice("TENANT_QUICK_PROMPTS=".length).replace(/^'|'$/g, ""));
  assert.deepEqual(json, { max: 3, model: on.models.services.titles.model, fallback: ["It's the first", "Second"] });
  // Compose reads the value literally between single quotes: an apostrophe never ends it.
  assert.ok(!line.slice("TENANT_QUICK_PROMPTS='".length, -1).includes("'"));
});

test("TENANT_FACE carries the root voice's palette entry and words, and is absent with features.face off", () => {
  const on = fixtureTenant();
  on.persona.personality.statusWords = { done: { it: "Fatto, l'ho finito.", en: "Done." } };
  const line = renderEnv(on).split("\n").find((l) => l.startsWith("TENANT_FACE="));
  assert.ok(line, "the face is on by default");
  const json = JSON.parse(line.slice("TENANT_FACE=".length).replace(/^'|'$/g, ""));
  // The fixture's root voice wears a character, which names no hue: the mark's.
  const entry = on.brand.palette[on.brand.mark.hue];
  assert.deepEqual(json.palette, { fg: entry.fg, bg: entry.bg, ring: entry.ring, dark: { fg: entry.dark.fg, bg: entry.dark.bg, ring: entry.dark.ring } });
  assert.deepEqual(json.words, { done: { it: "Fatto, l'ho finito.", en: "Done." } });
  assert.equal(json.style, "flat");
  assert.deepEqual(json.looks, { chat: { character: "rossella" }, studio: { character: "owl" } });
  // Compose reads the value literally between single quotes: an apostrophe never ends it.
  assert.ok(!line.slice("TENANT_FACE='".length, -1).includes("'"));
  const off = fixtureTenant();
  off.features.face = false;
  assert.equal(renderEnv(off).includes("TENANT_FACE="), false);
});

test("SEARCH follows the meilisearch feature flag", () => {
  const tenant = fixtureTenant();
  assert.equal(tenant.features.meilisearch, false);
  assert.match(renderEnv(tenant), /^SEARCH=false$/m);

  tenant.features = { ...tenant.features, meilisearch: true };
  assert.match(renderEnv(tenant), /^SEARCH=true$/m);
});

test("renderEnv writes no assignment line for an MCP credential: those live in the sibling secrets.env", () => {
  const text = renderEnv(fixtureTenant());
  for (const ref of Object.keys(fixtureTenant().credentials)) {
    assert.doesNotMatch(text, new RegExp(`^${ref}=`, "m"), `${ref} should not be assigned in the base env template output`);
  }
});

// anthropic/bedrock/vertex providers and auth.kind oidc.
const anthropicTenant = () => useAnthropic(fixtureTenant());
const bedrockTenant = (extras) => useBedrock(fixtureTenant(), extras);
const vertexTenant = () => useVertex(fixtureTenant());

// The fixture's locale is it-IT, so the default button text is Italian.
function oidcTenant(auth = {}) {
  const tenant = fixtureTenant();
  tenant.auth = { kind: "oidc", provider: "google", allowedDomains: ["acme.example.com"], ...auth };
  return tenant;
}
const envLine = (text, name) => text.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];

test("endpoint anthropic: the key ref lives in secrets.env, not a placeholder line here, and nothing bedrock/vertex-shaped is written", () => {
  const text = renderEnv(anthropicTenant());
  assert.doesNotMatch(text, /^ANTHROPIC_API_KEY=/m);
  assert.doesNotMatch(text, /^ANTHROPIC_REVERSE_PROXY=/m);
  assert.match(text, /^ANTHROPIC_MODELS=claude-sonnet-4-5-20250929/m);
  assert.doesNotMatch(text, /^BEDROCK_AWS_MODELS=/m);
  assert.doesNotMatch(text, /^ANTHROPIC_USE_VERTEX=/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("endpoint bedrock: BEDROCK_AWS_MODELS/BEDROCK_AWS_DEFAULT_REGION from the provider's models/region, no static AWS key anywhere", () => {
  const text = renderEnv(bedrockTenant());
  assert.match(text, /^BEDROCK_AWS_MODELS=eu\.anthropic\.claude-sonnet-5,eu\.anthropic\.claude-haiku-4-5,eu\.anthropic\.claude-opus-5$/m);
  assert.match(text, /^BEDROCK_AWS_DEFAULT_REGION=eu-west-1$/m);
  assert.doesNotMatch(text, /AWS_ACCESS_KEY_ID/);
  assert.doesNotMatch(text, /^ANTHROPIC_API_KEY=/m);
  assert.doesNotMatch(text, /^ANTHROPIC_MODELS=/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

// A bedrock provider that names an `aws` credential (LOR-1476): the head reads Bedrock's credentials from a profile whose `credential_process` prints the broker's short-lived file. The long
// key is in no line of librechat.env and none of secrets.env, whatever the credential is called.
const inventedAwsKey = () => ({ accessKeyId: `AKIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64") });
const bedrockOwnKeyTenant = () => {
  const tenant = bedrockTenant({ credential: "BEDROCK_AWS" });
  tenant.credentials.BEDROCK_AWS = "bedrock-aws.secret";
  return tenant;
};

test("endpoint bedrock with its own credential: the head gets a profile and a config file, never a key", () => {
  const text = renderEnv(bedrockOwnKeyTenant());
  assert.match(text, /^BEDROCK_AWS_PROFILE=vera-bedrock$/m);
  assert.match(text, /^AWS_CONFIG_FILE=\/run\/vera\/bedrock\/config$/m);
  assert.match(text, /^BEDROCK_AWS_MODELS=eu\.anthropic/m);
  assert.doesNotMatch(text, /^(BEDROCK_)?AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)=|^AWS_PROFILE=|BEARER/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
  // Without a credential of its own the instance role is the credential and none of it is rendered.
  const role = renderEnv(bedrockTenant());
  assert.doesNotMatch(role, /BEDROCK_AWS_PROFILE|AWS_CONFIG_FILE/);
});

test("renderSecrets leaves what Vera Code's service alone reads out of the head's secrets.env, a private key included, and keeps one a server also names", () => {
  const tenant = fixtureTenant();
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  tenant.credentials = { ...tenant.credentials, GITHUB_APP_KEY: "github-app.pem", LINEAR_APP_SECRET: "linear-app.secret", SHARED_GITHUB_TOKEN: "github.token", VERA_CODE_GITHUB_APP_KEY: "code-github-app.pem" };
  tenant.servers = [...tenant.servers, { name: "forge", transport: { kind: "stdio", command: "forge", args: [], env: { FORGE_TOKEN: "${SHARED_GITHUB_TOKEN}" } }, auth: { kind: "none" } }];
  tenant.code = {
    ...tenant.code,
    installations: [{ id: "linear", tracker: "linear", app: { clientSecret: "LINEAR_APP_SECRET" }, delegators: [] }],
    projects: [{ id: "app", installation: "linear", credential: "SHARED_GITHUB_TOKEN" }],
    githubApp: { appId: 1, privateKey: "GITHUB_APP_KEY" },
  };
  const clientsDir = scratchClientsDir({
    ...Object.fromEntries(Object.values(tenant.credentials).map((file) => [`homebase/${file}`, "invented-value"])),
    "homebase/github-app.pem": pem,
    // One of Settings' own that no App names any more.
    "homebase/code-github-app.pem": pem,
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const written = readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8");
    assert.doesNotMatch(written, /GITHUB_APP_KEY|BEGIN|LINEAR_APP_SECRET/);
    assert.match(written, /^SHARED_GITHUB_TOKEN=invented-value$/m);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets leaves the bedrock provider's aws credential out of secrets.env, whatever its name and however many lines it has", () => {
  const key = inventedAwsKey();
  const clientsDir = scratchClientsDir({
    "homebase/bedrock-aws.secret": `accessKeyId=${key.accessKeyId}\nsecretAccessKey=${key.secretAccessKey}\nregion=eu-west-1\n`,
    "homebase/hindsight.token": "hs-secret-value\n",
    "homebase/dispatch.token": "dispatch-secret-value",
    "homebase/watch.token": "watch-secret-value",
    "homebase/linear-homebase.pat": "lin-fl",
    "homebase/linear-studio.pat": "lin-rb",
    "homebase/linear-acme.pat": "lin-sc",
    "homebase/slack-acme-app.json": "slack-app-secret",
    "homebase/staffhub-acme.token": "thpt_scratch",
    "homebase/librechat-inbox.token": "inbox-secret-token",
    "homebase/anthropic-api-key.secret": "gw-secret-token",
    "homebase/browser-personal.token": "browser-token-p",
    "homebase/browser-studio.token": "browser-token-s",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const { path, refs } = renderSecrets(bedrockOwnKeyTenant(), { clientsDir, outDir });
    assert.ok(!refs.some((ref) => /BEDROCK|AWS/.test(ref)), "no ref of the credential is written");
    const written = readFileSync(path, "utf8");
    assert.ok(!written.includes(key.accessKeyId) && !written.includes(key.secretAccessKey), "the long key is not in secrets.env");
    assert.doesNotMatch(written, /AWS_|region=/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// guardrail/inferenceProfileArn are `endpoints.bedrock` (librechat.yaml) fields, not
// env vars (initializeBedrock in the fork reads them off `appConfig`, never `process.env`
// beyond the existing BEDROCK_AWS_* names), so a tenant that sets either renders the exact
// same env as one that sets neither; see render-librechat.test.mjs for the yaml assertions.
test("endpoint bedrock: a guardrail and an application inference profile change nothing in the rendered env", () => {
  const tenant = bedrockTenant({
    guardrail: { id: "acme-pii-mask", version: "3", trace: true },
    inferenceProfileArn: "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/acme",
  });
  const text = renderEnv(tenant);
  assert.match(text, /^BEDROCK_AWS_MODELS=eu\.anthropic\.claude-sonnet-5,eu\.anthropic\.claude-haiku-4-5,eu\.anthropic\.claude-opus-5$/m);
  assert.match(text, /^BEDROCK_AWS_DEFAULT_REGION=eu-west-1$/m);
  assert.doesNotMatch(text, /guardrail/i);
  assert.doesNotMatch(text, /inference-profile/i);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("endpoint vertex: ANTHROPIC_VERTEX_REGION from the provider's region, not GOOGLE_LOC (which drives the separate google/Gemini endpoint upstream)", () => {
  const text = renderEnv(vertexTenant());
  assert.match(text, /^ANTHROPIC_USE_VERTEX=true$/m);
  assert.match(text, /^ANTHROPIC_VERTEX_REGION=eu$/m);
  assert.doesNotMatch(text, /^GOOGLE_LOC=/m);
  assert.match(text, /^ANTHROPIC_MODELS=claude-sonnet-4-5-20250929/m);
  assert.doesNotMatch(text, /^ANTHROPIC_API_KEY=/m);
  assert.doesNotMatch(text, /^BEDROCK_AWS_MODELS=/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

// An Anthropic provider with a `baseURL` (a proxy or a test double in front of it) is the head's `ANTHROPIC_REVERSE_PROXY`, trailing slash dropped; without one there is no line.
test("endpoint anthropic with a baseURL: ANTHROPIC_REVERSE_PROXY carries it, and a provider without one writes no line", () => {
  const tenant = anthropicTenant();
  assert.doesNotMatch(renderEnv(tenant), /^ANTHROPIC_REVERSE_PROXY=/m);
  tenant.models.providers[0].baseURL = "http://198.51.100.7:9000/";
  const text = renderEnv(tenant);
  assert.match(text, /^ANTHROPIC_REVERSE_PROXY=http:\/\/198\.51\.100\.7:9000$/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("auth.kind oidc: the issuer, scope, callback and button, social registration on, the email form hidden but its password door left to the accounts that have a password", () => {
  const text = renderEnv(oidcTenant());
  assert.equal(envLine(text, "OPENID_ISSUER"), "https://accounts.google.com");
  assert.equal(envLine(text, "OPENID_SCOPE"), "openid profile email");
  assert.equal(envLine(text, "OPENID_CALLBACK_URL"), "/oauth/openid/callback");
  assert.equal(envLine(text, "OPENID_BUTTON_LABEL"), "Accedi con Google");
  assert.equal(envLine(text, "ALLOW_SOCIAL_LOGIN"), "true");
  assert.equal(envLine(text, "ALLOW_SOCIAL_REGISTRATION"), "true");
  assert.equal(envLine(text, "ALLOW_EMAIL_LOGIN"), "false", "the form stays hidden");
  assert.equal(envLine(text, "ALLOW_EMAIL_LOGIN_OVERRIDE"), "true", "the sync account signs in with a password through the route the form uses");
  assert.equal(envLine(text, "OPENID_EMAIL_CLAIM"), undefined, "unset, the head's own order of claims stands");
  assert.equal(envLine(text, "OPENID_STRICT_EMAIL"), "true", "the head refuses an email the provider says is unverified");
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("documents.sharepoint: the picker on with read-only scopes on that site, and nothing of it without the block", () => {
  const entra = { provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" };
  const tenant = oidcTenant(entra);
  tenant.documents = { sharepoint: { url: "https://acme.sharepoint.com" } };
  const text = renderEnv(tenant);
  assert.equal(envLine(text, "ENABLE_SHAREPOINT_FILEPICKER"), "true");
  assert.equal(envLine(text, "SHAREPOINT_BASE_URL"), "https://acme.sharepoint.com");
  assert.equal(envLine(text, "SHAREPOINT_PICKER_SHAREPOINT_SCOPE"), "https://acme.sharepoint.com/AllSites.Read");
  assert.equal(envLine(text, "SHAREPOINT_PICKER_GRAPH_SCOPE"), "Files.Read.All");
  assert.equal(envLine(text, "OPENID_ON_BEHALF_FLOW_FOR_USERINFO_REQUIRED"), "true");
  assert.doesNotMatch(renderEnv(oidcTenant(entra)), /SHAREPOINT|ON_BEHALF/);
});

test("auth.kind oidc: the issuer of each provider, an email claim only when the tenant names one", () => {
  assert.equal(envLine(renderEnv(oidcTenant({ provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" })), "OPENID_ISSUER"), "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0");
  const generic = renderEnv(oidcTenant({ provider: "generic", issuer: "https://idp.example.com/realms/acme", emailClaim: "mail" }));
  assert.equal(envLine(generic, "OPENID_ISSUER"), "https://idp.example.com/realms/acme");
  assert.equal(envLine(generic, "OPENID_EMAIL_CLAIM"), "mail");
});

test("auth.kind oidc: the button is in the language of the tenant, names the provider, and a label of the tenant's own wins", () => {
  const label = (auth, locale) => {
    const tenant = oidcTenant(auth);
    if (locale) tenant.locale = { ...tenant.locale, default: locale, supported: [locale] };
    return envLine(renderEnv(tenant), "OPENID_BUTTON_LABEL");
  };
  assert.equal(label({}, "en-US"), "Sign in with Google");
  assert.equal(label({ provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" }, "en-US"), "Sign in with Microsoft");
  assert.equal(label({ provider: "generic", issuer: "https://idp.example.com" }, "it-IT"), "Accedi con l'account aziendale");
  assert.equal(label({}, "de-DE"), "Mit Google anmelden");
  assert.equal(label({}, "ja-JP"), "Sign in with Google", "a language with no text falls back to English");
  assert.equal(label({ label: "Entra con il tuo account" }, "en-US"), "Entra con il tuo account");
});

test("auth.kind email-only never renders the OPENID_* block, nor opens the password door of a hidden form", () => {
  const text = renderEnv(fixtureTenant());
  assert.doesNotMatch(text, /^OPENID_/m);
  assert.equal(envLine(text, "ALLOW_EMAIL_LOGIN"), "true");
  assert.equal(envLine(text, "ALLOW_EMAIL_LOGIN_OVERRIDE"), undefined);
  assert.equal(envLine(text, "OPENID_STRICT_EMAIL"), undefined);
});

test("the Entra preset keeps the provider's tokens and durable sessions, reads the email claim, and gates on a group when named", () => {
  const entra = { provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" };
  const text = renderEnv(oidcTenant(entra));
  assert.deepEqual(["OPENID_REUSE_TOKENS", "SESSION_STORE", "OPENID_SCOPE", "OPENID_EMAIL_CLAIM", "OPENID_REQUIRED_ROLE"].map((name) => envLine(text, name)), ["true", "mongo", "openid profile email offline_access", "email", undefined]);
  const gated = renderEnv(oidcTenant({ ...entra, requiredGroup: "99999999-2222-3333-4444-555555555555", emailClaim: "upn" }));
  assert.deepEqual(["OPENID_REQUIRED_ROLE", "OPENID_REQUIRED_ROLE_PARAMETER_PATH", "OPENID_REQUIRED_ROLE_TOKEN_KIND", "OPENID_EMAIL_CLAIM"].map((name) => envLine(gated, name)), ["99999999-2222-3333-4444-555555555555", "groups", "id", "upn"]);
  const other = renderEnv(oidcTenant({}));
  assert.deepEqual(["OPENID_REUSE_TOKENS", "SESSION_STORE", "OPENID_SCOPE"].map((name) => envLine(other, name)), [undefined, undefined, "openid profile email"]);
});

test("auth.passkeys turns passkey sign-in on for an email-only installation, and only there", () => {
  const tenant = fixtureTenant();
  assert.equal(envLine(renderEnv(tenant), "ALLOW_PASSKEY_LOGIN"), "false");
  tenant.auth = { kind: "email-only", passkeys: true };
  assert.equal(envLine(renderEnv(tenant), "ALLOW_PASSKEY_LOGIN"), "true");
  assert.equal(envLine(renderEnv(oidcTenant({})), "ALLOW_PASSKEY_LOGIN"), "false");
});

test("the head gets every variable it needs to configure OpenID: the client, the issuer, the scope and the session secret", () => {
  // The head sets OpenID up only when all five are present (`api/server/socialLogins.js`) and shows its button under the same condition: a render without one is a login page with no button.
  const clientsDir = scratchClientsDir({
    "homebase/oidc-client-id.secret": "acme-client-id.apps.googleusercontent.com",
    "homebase/oidc-client-secret.secret": "acme-client-secret",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = oidcTenant();
  tenant.credentials = { OIDC_CLIENT_ID: "oidc-client-id.secret", OIDC_CLIENT_SECRET: "oidc-client-secret.secret", OPENID_SESSION_SECRET: "openid-session-secret.secret" };
  // Unrelated to this test's own scenario; the fixture's inbox.senders would otherwise reference a tokenRef this narrowed credentials map no longer has.
  tenant.inbox = undefined;
  try {
    assert.equal(ensureOidcSessionSecret(tenant, clientsDir), true, "the render makes the session secret when its file is missing");
    const result = renderSecrets(tenant, { clientsDir, outDir });
    assert.deepEqual(result.refs.sort(), ["OPENID_CLIENT_ID", "OPENID_CLIENT_SECRET", "OPENID_SESSION_SECRET"]);
    const written = readFileSync(result.path, "utf8");
    const env = renderEnv(tenant);
    for (const name of ["OPENID_CLIENT_ID", "OPENID_CLIENT_SECRET", "OPENID_SESSION_SECRET"]) assert.ok(envLine(written, name), `${name} is in secrets.env`);
    for (const name of ["OPENID_ISSUER", "OPENID_SCOPE"]) assert.ok(envLine(env, name), `${name} is in librechat.env`);
    assert.equal(envLine(written, "OPENID_CLIENT_ID"), "acme-client-id.apps.googleusercontent.com");
    assert.equal(envLine(written, "OPENID_CLIENT_SECRET"), "acme-client-secret");
    assert.match(envLine(written, "OPENID_SESSION_SECRET"), /^[0-9a-f]{64}$/);
    assert.doesNotMatch(written, /^OIDC_CLIENT_(ID|SECRET)=/m);
    assert.doesNotMatch(env, /^OPENID_(CLIENT_ID|CLIENT_SECRET|SESSION_SECRET)=/m, "no secret is in librechat.env");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("documents.sharepoint: the sign-in asks for the app's own scope too, over librechat.env's, since Entra's token must be for this app", () => {
  const clientsDir = scratchClientsDir({
    "homebase/oidc-client-id.secret": "33333333-2222-3333-4444-555555555555",
    "homebase/oidc-client-secret.secret": "acme-client-secret",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = oidcTenant({ provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" });
  tenant.credentials = { OIDC_CLIENT_ID: "oidc-client-id.secret", OIDC_CLIENT_SECRET: "oidc-client-secret.secret" };
  tenant.inbox = undefined;
  try {
    assert.equal(envLine(readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8"), "OPENID_SCOPE"), undefined);
    tenant.documents = { sharepoint: { url: "https://acme.sharepoint.com" } };
    const written = readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8");
    assert.equal(envLine(written, "OPENID_SCOPE"), `${envLine(renderEnv(tenant), "OPENID_SCOPE")} api://33333333-2222-3333-4444-555555555555/access_as_user`);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the session secret is made once, 0600, and never for a tenant that does not sign in through a provider", () => {
  const clientsDir = scratchClientsDir({});
  try {
    const tenant = oidcTenant();
    tenant.credentials = { OPENID_SESSION_SECRET: "openid-session-secret.secret" };
    const file = join(clientsDir, tenant.id, "openid-session-secret.secret");
    assert.equal(ensureOidcSessionSecret(tenant, clientsDir), true);
    const first = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(ensureOidcSessionSecret(tenant, clientsDir), false);
    assert.equal(readFileSync(file, "utf8"), first, "a render never rotates it: every signed-in session would end");
    const emailOnly = fixtureTenant();
    emailOnly.credentials = { OPENID_SESSION_SECRET: "never-made.secret" };
    assert.equal(ensureOidcSessionSecret(emailOnly, clientsDir), false);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});


test("renderEnv rejects an unknown template placeholder", () => {
  const template = mkdtempSync(join(tmpdir(), "render-env-tmpl-"));
  const path = join(template, "librechat.env.tmpl");
  writeFileSync(path, "APP_TITLE={{appTitle}}\nNOPE={{typo}}\n", "utf8");
  try {
    assert.throws(() => renderEnv(fixtureTenant(), { template: path }), /no value for placeholder \{\{typo\}\}/);
  } finally {
    rmSync(template, { recursive: true, force: true });
  }
});

test("the checked-in template has no leftover {{ once every declared token is supplied", () => {
  const text = readFileSync(DEFAULT_TEMPLATE_PATH, "utf8");
  const rendered = renderEnv(fixtureTenant());
  assert.ok(text.includes("{{appTitle}}"));
  assert.doesNotMatch(rendered, /\{\{(?!VERA_USER_BANK)/);
});

test("renderSecrets writes the browser-gate key for a tenant with a browser mount, once: a second render keeps it", async () => {
  const { readBrowserGateKey, browserGateKeyFile } = await import("../secrets/browser-gate-key.mjs");
  const { statSync } = await import("node:fs");
  const clientsDir = scratchClientsDir({
    "homebase/hindsight.token": "x", "homebase/dispatch.token": "x", "homebase/watch.token": "x",
    "homebase/linear-homebase.pat": "x", "homebase/linear-studio.pat": "x", "homebase/linear-acme.pat": "x",
    "homebase/slack-acme-app.json": "x", "homebase/staffhub-acme.token": "x", "homebase/librechat-inbox.token": "x",
    "homebase/anthropic-api-key.secret": "x", "homebase/browser-personal.token": "x", "homebase/browser-studio.token": "x",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const first = renderSecrets(fixtureTenant(), { clientsDir, outDir });
    const key = readBrowserGateKey(browserGateKeyFile(outDir));
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.match(readFileSync(first.path, "utf8"), new RegExp(`^BROWSER_GATE_KEY=${key}$`, "m"));
    assert.equal(statSync(browserGateKeyFile(outDir)).mode & 0o777, 0o600);
    renderSecrets(fixtureTenant(), { clientsDir, outDir });
    assert.equal(readBrowserGateKey(browserGateKeyFile(outDir)), key, "a render never rotates it");
    const without = fixtureTenant();
    without.servers = without.servers.filter((s) => !s.name.startsWith("browser"));
    without.features.escalation = false;
    assert.doesNotMatch(readFileSync(renderSecrets(without, { clientsDir, outDir }).path, "utf8"), /BROWSER_GATE_KEY/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("renderSecrets writes one 0600 line per credential ref, reading only its own file", () => {
  const clientsDir = scratchClientsDir({
    "homebase/hindsight.token": "hs-secret-value\n",
    "homebase/dispatch.token": "dispatch-secret-value",
    "homebase/watch.token": "watch-secret-value",
    "homebase/linear-homebase.pat": "lin-fl",
    "homebase/linear-studio.pat": "lin-rb",
    "homebase/linear-acme.pat": "lin-sc",
    "homebase/slack-acme-app.json": "slack-app-secret",
    "homebase/staffhub-acme.token": "thpt_scratch",
    "homebase/librechat-inbox.token": "inbox-secret-token",
    "homebase/anthropic-api-key.secret": "gw-secret-token",
    "homebase/browser-personal.token": "browser-token-p",
    "homebase/browser-studio.token": "browser-token-s",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const result = renderSecrets(fixtureTenant(), { clientsDir, outDir });
    assert.deepEqual(
      result.refs.sort(),
      [
        "ANTHROPIC_API_KEY",
        "BROWSER_TOKEN_PERSONAL",
        "BROWSER_TOKEN_STUDIO",
        "HINDSIGHT_API_KEY",
        "DISPATCH_API_KEY",
        "WATCH_API_KEY",
        "LINEAR_HOMEBASE_API_KEY",
        "LINEAR_STUDIO_API_KEY",
        "LINEAR_ACME_API_KEY",
        "SLACK_ACME_CLIENT_ID",
        "SLACK_ACME_CLIENT_SECRET",
        "STAFFHUB_ACME_API_TOKEN",
        "TENANT_INBOX_TOKENS",
        "TENANT_MEMORY_API_KEY",
      ].sort(),
    );
    const written = readFileSync(result.path, "utf8");
    assert.match(written, /^HINDSIGHT_API_KEY=hs-secret-value$/m);
    assert.match(written, /^TENANT_MEMORY_API_KEY=hs-secret-value$/m);
    assert.match(written, /^DISPATCH_API_KEY=dispatch-secret-value$/m);
    assert.match(written, /^WATCH_API_KEY=watch-secret-value$/m);
    // The inbox tokenRef (DISPATCH_INBOX_TOKEN) never gets its own bare line: it is folded
    // into the map below instead, keyed by the token value, not the ref name.
    assert.doesNotMatch(written, /^DISPATCH_INBOX_TOKEN=/m);
    assert.match(written, /^TENANT_INBOX_TOKENS=\{"inbox-secret-token":"000000000000000000000001"\}$/m);
    const mode = statSync(result.path).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// The search engine and the Google server are third parties' containers: neither is given the head's secrets, only what it reads.
test("a third party's container is given a file with the variables it reads and no other secret of the head", () => {
  const tenant = fixtureTenant();
  tenant.credentials = { ...tenant.credentials, MEILI_MASTER_KEY: "meili.key", GOOGLE_MCP_CLIENT_ID: "google-id", GOOGLE_MCP_CLIENT_SECRET: "google-secret" };
  const clientsDir = scratchClientsDir(Object.fromEntries(Object.entries(tenant.credentials).map(([ref, file]) => [`homebase/${file}`, `value-of-${ref}`])));
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    renderSecrets(tenant, { clientsDir, outDir });
    const read = (file) => readFileSync(join(outDir, file), "utf8");
    assert.equal(read("meilisearch.env"), "MEILI_MASTER_KEY=value-of-MEILI_MASTER_KEY\n");
    assert.equal(read("gws.env"), "GOOGLE_OAUTH_CLIENT_ID=value-of-GOOGLE_MCP_CLIENT_ID\nGOOGLE_OAUTH_CLIENT_SECRET=value-of-GOOGLE_MCP_CLIENT_SECRET\n");
    for (const file of ["meilisearch.env", "gws.env"]) assert.equal(statSync(join(outDir, file)).mode & 0o777, 0o600, file);
    // A tenant with neither still has both files, empty: compose refuses a project whose env file is missing.
    const bare = fixtureTenant();
    renderSecrets(bare, { clientsDir, outDir });
    assert.deepEqual([read("meilisearch.env"), read("gws.env")], ["\n", "\n"]);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets resolves an explicit { path } credential relative to the clients root", () => {
  const clientsDir = scratchClientsDir({
    "personal/dispatch.token": "scattered-layout-value",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.credentials = { DISPATCH_API_KEY: { path: "personal/dispatch.token" } };
  // Unrelated to this test's own scenario (the { path } override, not inbox); the fixture's
  // inbox.senders would otherwise reference a tokenRef this narrowed credentials map no
  // longer has.
  tenant.inbox = undefined;
  try {
    const result = renderSecrets(tenant, { clientsDir, outDir });
    const written = withoutGateKey(readFileSync(result.path, "utf8"));
    assert.equal(written, "DISPATCH_API_KEY=scattered-layout-value\n");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets refuses to write into a git checkout or worktree", () => {
  const outDir = mkdtempSync(join(tmpdir(), "render-env-git-"));
  mkdirSync(join(outDir, ".git"));
  try {
    assert.throws(
      () => renderSecrets(fixtureTenant(), { clientsDir: outDir, outDir }),
      /refusing to write secrets\.env inside a git checkout or worktree/,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets refuses to write into a subdirectory of a git checkout", () => {
  const outDir = mkdtempSync(join(tmpdir(), "render-env-git-"));
  mkdirSync(join(outDir, ".git"));
  const nested = join(outDir, "state", "secrets");
  mkdirSync(nested, { recursive: true });
  try {
    assert.throws(
      () => renderSecrets(fixtureTenant(), { clientsDir: outDir, outDir: nested }),
      /refusing to write secrets\.env inside a git checkout or worktree/,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a credential ref with no file fails, naming the ref", () => {
  const clientsDir = mkdtempSync(join(tmpdir(), "render-env-empty-clients-"));
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    assert.throws(() => renderSecrets(fixtureTenant(), { clientsDir, outDir }), /credential "HINDSIGHT_API_KEY" has no file at/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("two inbox senders resolving to the same token value fail, naming both senders", () => {
  // A JSON map keys on the token, so without the guard one sender would silently vanish from
  // the rendered map. The schema cannot catch it: two refs may share a file legitimately (the
  // Slack app pair does), so only the resolved values can be checked.
  const clientsDir = scratchClientsDir({
    "homebase/dup-a.token": "same-token-value",
    "homebase/dup-b.token": "same-token-value",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.credentials = { DUP_A: "dup-a.token", DUP_B: "dup-b.token" };
  tenant.inbox = {
    senders: [
      { name: "alpha", tokenRef: "DUP_A", userId: "000000000000000000000001" },
      { name: "beta", tokenRef: "DUP_B", userId: "000000000000000000000002" },
    ],
  };
  try {
    assert.throws(
      () => renderSecrets(tenant, { clientsDir, outDir }),
      /inbox senders "alpha" and "beta" resolve to the same token/,
    );
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets requires an outDir", () => {
  assert.throws(() => renderSecrets(fixtureTenant(), {}), /outDir is required/);
});

test("renderSecrets resolves { path } refs relative to clientsDir, and a plain ref under <clientsDir>/<id>", () => {
  const clientsDir = scratchClientsDir({ "personal/dispatch.token": "scattered-layout-value" });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.inbox = undefined;
  tenant.credentials = { DISPATCH_API_KEY: { path: "personal/dispatch.token" } };
  try {
    const result = renderSecrets(tenant, { clientsDir, outDir });
    assert.equal(withoutGateKey(readFileSync(result.path, "utf8")), "DISPATCH_API_KEY=scattered-layout-value\n");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("renderSecrets reads a plain ref under <clientsDir>/<id>", () => {
  const clientsDir = scratchClientsDir({ "homebase/hindsight.token": "tunnel-value\n" });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.inbox = undefined;
  tenant.credentials = { HINDSIGHT_API_KEY: "hindsight.token" };
  try {
    const result = renderSecrets(tenant, { clientsDir, outDir });
    assert.equal(withoutGateKey(readFileSync(result.path, "utf8")), "HINDSIGHT_API_KEY=tunnel-value\nTENANT_MEMORY_API_KEY=tunnel-value\n");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// The lines that make the head read its skill directories and hot-reload them. The product's
// own trees come first (a name there wins), then the team's skills; each person's own skills are served from their library, so the
// working copy's top level is no directory the head reads. With no trees at all, the fork's one-load-at-startup behaviour stands.
test("DEPLOYMENT_SKILLS_DIR lists the product's trees, then the team's skills, and is absent with neither", () => {
  const base = fixtureTenant();
  const productOnly = renderEnv(base);
  assert.match(productOnly, /^DEPLOYMENT_SKILLS_DIR=\/skills-product\/shared:\/skills-product\/head:\/skills-product\/admin$/m);
  assert.match(productOnly, /^DEPLOYMENT_SKILLS_OWNER_DIRS=\/skills-product\/admin$/m, "the guide to running the installation is for who runs it");
  assert.match(productOnly, /^DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS=5000$/m);
  assert.doesNotMatch(productOnly, /DEPLOYMENT_SKILLS_OPTIONAL_DIRS|TENANT_SKILLS_URL/);
  const tenant = fixtureTenant();
  tenant.features = { ...tenant.features, skills: true };
  const both = renderEnv(tenant);
  assert.match(both, /^DEPLOYMENT_SKILLS_DIR=\/skills-product\/shared:\/skills-product\/head:\/skills-product\/admin:\/skills\/team$/m);
  assert.match(both, /^DEPLOYMENT_SKILLS_OWNER_DIRS=\/skills-product\/admin$/m, "the working copy adds no directory of its own to the administrators' ones");
  assert.match(both, /^DEPLOYMENT_SKILLS_OPTIONAL_DIRS=\/skills\/team$/m, "the head starts before the service has made the team directory");
  assert.match(both, /^TENANT_SKILLS_URL=http:\/\/127\.0\.0\.1:\d+$/m);
  assert.doesNotMatch(both, /\{\{(?!VERA_USER_BANK)/);
  const teamOnly = fixtureTenant();
  teamOnly.features = { ...teamOnly.features, skills: true };
  teamOnly.skillTrees = { ...teamOnly.skillTrees, head: false };
  const teamOnlyText = renderEnv(teamOnly);
  assert.match(teamOnlyText, /^DEPLOYMENT_SKILLS_DIR=\/skills\/team$/m);
  assert.doesNotMatch(teamOnlyText, /DEPLOYMENT_SKILLS_OWNER_DIRS/);
  const neither = fixtureTenant();
  neither.skillTrees = { ...neither.skillTrees, head: false };
  assert.doesNotMatch(renderEnv(neither), /DEPLOYMENT_SKILLS/);
});

// The head reads each person's library only with the skills feature, and tells each agent which voice it is.
test("the people directory and the voice map are rendered only with the skills feature", () => {
  const without = fixtureTenant();
  const off = renderEnv(without, { agentIds: { [without.voices[0].id]: "agent_x" } });
  assert.doesNotMatch(off, /DEPLOYMENT_SKILLS_PEOPLE_DIR|TENANT_VOICE_AGENTS/);

  const tenant = fixtureTenant();
  tenant.features = { ...tenant.features, skills: true };
  const [first, second] = tenant.voices;
  const text = renderEnv(tenant, {
    agentIds: { [first.id]: "agent_first", [second.id]: "agent_second", "voice-that-is-gone": "agent_gone" },
  });
  assert.match(text, /^DEPLOYMENT_SKILLS_PEOPLE_DIR=\/skills\/people$/m);
  const line = text.split("\n").find((l) => l.startsWith("TENANT_VOICE_AGENTS="));
  assert.deepEqual(JSON.parse(line.slice("TENANT_VOICE_AGENTS='".length, -1)), { agent_first: first.id, agent_second: second.id });
  // a first render, before the agent sync ran: an empty map, still valid JSON
  assert.match(renderEnv(tenant), /^TENANT_VOICE_AGENTS='\{\}'$/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

// The head lists an agent as a person's own old one only where it was told every id the sync keeps, whatever features are on.
test("every synced agent id is rendered with none of the features that need the voice map", () => {
  const without = fixtureTenant();
  const text = renderEnv(without, { agentIds: { [without.voices[0].id]: "agent_x", gone: "agent_gone" } });
  assert.match(text, /^VERA_OWN_AGENTS=true$/m, "people make their own agents on every installation");
  // ... except where a rollback would go back to a release that switches their schedules off.
  const state = mkdtempSync(join(tmpdir(), "own-agents-"));
  const before = process.env.VERA_STATE;
  process.env.VERA_STATE = state;
  try {
    mkdirSync(join(state, "update", "previous"), { recursive: true });
    writeFileSync(join(state, "update", "previous", "release.json"), JSON.stringify({ version: "1.0.0-rc.109" }));
    assert.doesNotMatch(renderEnv(without), /VERA_OWN_AGENTS/);
  } finally {
    if (before === undefined) delete process.env.VERA_STATE;
    else process.env.VERA_STATE = before;
    rmSync(state, { recursive: true, force: true });
  }
  const line = text.split("\n").find((l) => l.startsWith("TENANT_SYNCED_AGENTS="));
  assert.deepEqual(JSON.parse(line.slice("TENANT_SYNCED_AGENTS='".length, -1)), ["agent_x", "agent_gone"]);
});

// The workspace: the head reads a voice's file at the service's own address for a `fileRefs` argument, and needs the voice map to sign it for the right voice
// even where the skills feature is off.
test("the workspace address and the voice map are rendered with features.workspace, and not without it", () => {
  const without = fixtureTenant();
  assert.doesNotMatch(renderEnv(without, { agentIds: { [without.voices[0].id]: "agent_x" } }), /TENANT_WORKSPACE_URL|TENANT_VOICE_AGENTS/);
  const tenant = fixtureTenant();
  tenant.features = { ...tenant.features, workspace: true };
  tenant.servers = [...tenant.servers, { ...tenant.servers[0], name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" } }];
  const text = renderEnv(tenant, { agentIds: { [tenant.voices[0].id]: "agent_first" } });
  assert.match(text, /^TENANT_WORKSPACE_URL=http:\/\/127\.0\.0\.1:8330$/m);
  assert.deepEqual(JSON.parse(text.split("\n").find((l) => l.startsWith("TENANT_VOICE_AGENTS=")).slice("TENANT_VOICE_AGENTS='".length, -1)), { agent_first: tenant.voices[0].id });
  assert.doesNotMatch(text, /DEPLOYMENT_SKILLS_PEOPLE_DIR/, "the people directory still needs the skills feature");
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("the head is told which voice is the first agent, whatever the file calls it", () => {
  const tenant = fixtureTenant();
  tenant.features = { ...tenant.features, projects: true };
  tenant.voices = [{ ...tenant.voices[1], softDefault: false }, { ...tenant.voices[0], id: "main", softDefault: true }];
  const text = renderEnv(tenant);
  assert.match(text, /^TENANT_FIRST_VOICE=main$/m);
  assert.match(text, /^TENANT_PROJECTS_VOICE=main$/m);
  tenant.voices = [{ ...tenant.voices[0] }, { ...tenant.voices[1], client: "acme" }];
  assert.match(renderEnv({ ...tenant, voices: [tenant.voices[1]] }), /^TENANT_PROJECTS_VOICE=$/m);
});

// The dispatch service is gone: the head is never told to ask for runs.
test("TENANT_DISPATCH_ENABLED is rendered for no tenant", () => {
  const tenant = fixtureTenant();
  const text = renderEnv(tenant);
  assert.doesNotMatch(text, /TENANT_DISPATCH_ENABLED|DISPATCH_HEAD_URL/);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

// The head's question cards exist only for a tenant that has the escalation service.
test("TENANT_ESCALATION_ENABLED is rendered for a tenant with features.escalation and for no other", () => {
  const tenant = fixtureTenant();
  assert.equal(tenant.features.escalation, true);
  const on = renderEnv(tenant);
  assert.match(on, /^TENANT_ESCALATION_ENABLED=true$/m);
  assert.doesNotMatch(on, /\{\{(?!VERA_USER_BANK)/);

  tenant.features.escalation = false;
  assert.doesNotMatch(renderEnv(tenant), /TENANT_ESCALATION_ENABLED/);
});

// The Artifacts page's directory inside the container. Absent for a tenant with the feature off,
// where the route answers 404 and the nav has no entry.
test("TENANT_ARTIFACTS_DIR appears only when features.artifacts is on", () => {
  const tenant = fixtureTenant();
  tenant.features.artifacts = true;
  const on = renderEnv(tenant);
  assert.match(on, /^TENANT_ARTIFACTS_DIR=\/artifacts$/m);
  assert.match(on, /^TENANT_ARTIFACTS_RETENTION_DAYS=14$/m);
  assert.match(on, /^TENANT_ARTIFACTS_NOTICE_DAYS=10$/m);
  assert.match(on, /^TENANT_ARTIFACTS_URL=http:\/\/127\.0\.0\.1:8327$/m, "the default port when the tenant has no artifacts server entry");
  tenant.artifacts = { retentionDays: 30, noticeDays: 21 };
  assert.match(renderEnv(tenant), /^TENANT_ARTIFACTS_RETENTION_DAYS=30$/m);
  assert.doesNotMatch(on, /\{\{(?!VERA_USER_BANK)/);
  tenant.features.artifacts = false;
  assert.doesNotMatch(renderEnv(tenant), /TENANT_ARTIFACTS_DIR/);
});

// The browser panel's two variables reach the head only for a tenant that turns it on.
test("TENANT_BROWSER_PANEL and the live service's address appear only when features.browserPanel is on", () => {
  const on = renderEnv(fixtureTenant());
  assert.match(on, /^TENANT_BROWSER_PANEL=true$/m);
  assert.match(on, /^TENANT_BROWSER_LIVE_URL=http:\/\/127\.0\.0\.1:8326$/m);
  assert.doesNotMatch(on, /\{\{(?!VERA_USER_BANK)/);
  const tenant = fixtureTenant();
  tenant.features.browserPanel = false;
  assert.doesNotMatch(renderEnv(tenant), /TENANT_BROWSER_(PANEL|LIVE_URL)/);
});

// The head tells the broker when a turn is over, panel or no panel.
test("TENANT_BROWSER_BROKER_URL appears whenever features.browser is on, and only then", () => {
  const tenant = fixtureTenant();
  tenant.features.browserPanel = false;
  assert.match(renderEnv(tenant), /^TENANT_BROWSER_BROKER_URL=http:\/\/127\.0\.0\.1:8322$/m);
  tenant.features.browser = false;
  assert.doesNotMatch(renderEnv(tenant), /TENANT_BROWSER/);
});

test("TENANT_ARTIFACTS_URL follows the port of the tenant's artifacts server entry", () => {
  const tenant = fixtureTenant();
  tenant.features.artifacts = true;
  tenant.servers.push({ name: "artifacts", transport: { kind: "streamable-http", url: "http://127.0.0.1:8391/mcp" } });
  assert.match(renderEnv(tenant), /^TENANT_ARTIFACTS_URL=http:\/\/127\.0\.0\.1:8391$/m);
});

test("the head's key is rendered for escalation even with no browser mount, and not without either", async () => {
  const clientsDir = scratchClientsDir({ "homebase/dispatch.token": "x" });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const tenant = fixtureTenant();
    tenant.servers = tenant.servers.filter((s) => !s.name.startsWith("browser"));
    tenant.credentials = { DISPATCH_API_KEY: "dispatch.token" };
    tenant.inbox = undefined;
    tenant.voices = tenant.voices.map((v) => ({ ...v, servers: v.servers.filter((n) => n === "dispatch") }));
    tenant.features.escalation = true;
    assert.match(readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8"), /^BROWSER_GATE_KEY=[0-9a-f]{64}$/m);
    tenant.features.escalation = false;
    assert.doesNotMatch(readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8"), /BROWSER_GATE_KEY/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// The head opens in the tenant's language for a person with no choice of their own, and
// the value is the head's own resource code, not the tag as the tenant wrote it.
test("TENANT_DEFAULT_LOCALE is the head's resource code for tenant.locale.default", () => {
  const tenant = fixtureTenant();
  assert.equal(tenant.locale.default, "it-IT");
  const text = renderEnv(tenant);
  assert.match(text, /^TENANT_DEFAULT_LOCALE=it$/m);

  tenant.locale = { default: "pt", supported: ["pt", "en"] };
  assert.match(renderEnv(tenant), /^TENANT_DEFAULT_LOCALE=pt-PT$/m);
});

// A tenant that names a time zone tells the head, and one that does not renders no line at all.
test("TENANT_TIMEZONE is rendered only when tenant.locale.timezone is set", () => {
  const tenant = fixtureTenant();
  assert.doesNotMatch(renderEnv(tenant), /^TENANT_TIMEZONE=/m);
  tenant.locale = { ...tenant.locale, timezone: "Europe/Rome" };
  assert.match(renderEnv(tenant), /^TENANT_TIMEZONE=Europe\/Rome$/m);
});

// The read-only memory page is bound to one bank by what the deployment renders. The URL
// is the bank's own, taken from the tenant's memory server (its origin plus its `identity`), never
// anything a browser sends; the key is the credential that server already uses.
test("the memory page's bank is the signed-in person's, at the personal memory server's own origin", () => {
  const tenant = fixtureTenant();
  assert.deepEqual(memoryBank(tenant), {
    url: "http://172.30.6.10:8888/v1/default/banks/{{VERA_USER_BANK}}",
    ref: "HINDSIGHT_API_KEY",
  });
  const text = renderEnv(tenant);
  assert.match(text, /^TENANT_MEMORY_URL=http:\/\/172\.30\.6\.10:8888\/v1\/default\/banks\/\{\{VERA_USER_BANK\}\}$/m);
  assert.doesNotMatch(text, /^TENANT_MEMORY_API_KEY=/m);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
});

test("a tenant without memory renders no bank, no URL and no key", () => {
  const tenant = fixtureTenant();
  tenant.features.memory = false;
  tenant.voices = tenant.voices.map((voice) => ({ ...voice, servers: voice.servers.filter((name) => name !== "memory") }));
  assert.equal(memoryBank(tenant), null);
  assert.doesNotMatch(renderEnv(tenant), /TENANT_MEMORY_URL/);

  const clientsDir = scratchClientsDir(
    Object.fromEntries(
      Object.values(tenant.credentials).map((value) => [typeof value === "string" ? `homebase/${value}` : value.path, "x"]),
    ),
  );
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  try {
    const result = renderSecrets(tenant, { clientsDir, outDir });
    assert.ok(!result.refs.includes("TENANT_MEMORY_API_KEY"));
    assert.doesNotMatch(readFileSync(result.path, "utf8"), /TENANT_MEMORY_API_KEY/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the bank is the placeholder the head fills, not a path the server URL carries", () => {
  const tenant = fixtureTenant();
  tenant.servers = tenant.servers.map((server) =>
    server.name === "memory"
      ? { ...server, identity: "a bank/with ../odd chars", transport: { kind: "streamable-http", url: "http://127.0.0.1:8333/mcp/bank-path/" } }
      : server,
  );
  assert.equal(memoryBank(tenant).url, "http://172.30.6.10:8888/v1/default/banks/{{VERA_USER_BANK}}");
});

test("a memory server that is not an HTTP header-authenticated one gives no bank", () => {
  const tenant = fixtureTenant();
  tenant.servers = tenant.servers.map((server) =>
    server.name === "memory" ? { ...server, auth: { kind: "oauth" } } : server,
  );
  assert.equal(memoryBank(tenant), null);
});

test("a memory server the route cannot authenticate to gives no bank", () => {
  const tenant = fixtureTenant();
  tenant.servers = tenant.servers.map((server) =>
    server.name === "memory" ? { ...server, auth: { ...server.auth, header: "X-API-Key" } } : server,
  );
  assert.equal(memoryBank(tenant), null);
});

// The identity key every install gets, and the access object only an installation with several users renders.
test("the identity key is rendered for every tenant, 64 hex characters, and a second render keeps it", () => {
  const clientsDir = scratchClientsDir({ "homebase/hindsight.token": "v\n" });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.inbox = undefined;
  tenant.credentials = { HINDSIGHT_API_KEY: "hindsight.token" };
  try {
    const first = readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8");
    const key = /^VERA_IDENTITY_KEY=([0-9a-f]{64})$/m.exec(first)?.[1];
    assert.ok(key, "the key line is there");
    assert.notEqual(key, /^BROWSER_GATE_KEY=(.*)$/m.exec(first)?.[1], "it is not the browser gate's key");
    assert.match(readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8"), new RegExp(`^VERA_IDENTITY_KEY=${key}$`, "m"));
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a render over a secrets.env of before the key pairs accepts the shared secret for that release; a fresh one never does", () => {
  const clientsDir = scratchClientsDir({ "homebase/hindsight.token": "v\n" });
  const outDir = mkdtempSync(join(tmpdir(), "render-env-out-"));
  const tenant = fixtureTenant();
  tenant.inbox = undefined;
  tenant.credentials = { HINDSIGHT_API_KEY: "hindsight.token" };
  const accepted = () => readKeyring(keyringFile(tenant.id)).shared !== null;
  rmSync(keyringFile(tenant.id), { force: true });
  try {
    renderSecrets(tenant, { clientsDir, outDir });
    assert.equal(accepted(), false, "a fresh installation");
    writeFileSync(join(outDir, "secrets.env"), `HINDSIGHT_API_KEY=v\nVERA_IDENTITY_KEY=${"a".repeat(64)}\n`);
    renderSecrets(tenant, { clientsDir, outDir });
    assert.equal(accepted(), true, "the update to them");
    renderSecrets(tenant, { clientsDir, outDir });
    assert.equal(accepted(), true, "rendered again by the same release");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("TENANT_OUTSIDE is rendered only with features.outside, with the levels and no connector of a person or service of the installation", () => {
  assert.doesNotMatch(renderEnv(fixtureTenant()), /^TENANT_OUTSIDE=/m);
  const tenant = fixtureTenant();
  tenant.features.outside = true;
  tenant.outside = { maxDays: 30, memory: "read" };
  tenant.servers.find((server) => server.name === "linear-acme").outside = "write";
  tenant.voices.find((voice) => voice.id === "acme").outside = "open";
  const outside = JSON.parse(/^TENANT_OUTSIDE='(.*)'$/m.exec(renderEnv(tenant))[1]);
  assert.equal(outside.maxDays, 30);
  assert.deepEqual(outside.functions, { memory: "read" });
  assert.equal(outside.connectors.find((connector) => connector.name === "linear-acme").max, "write");
  assert.equal(outside.voices.find((voice) => voice.id === "acme").max, "open");
  const listed = outside.connectors.map((connector) => connector.name);
  for (const server of tenant.servers) {
    if (server.owner !== undefined || ["memory", "dispatch", "watch", "browser"].includes(server.name)) assert.ok(!listed.includes(server.name), server.name);
  }
  // A person's browser is theirs, and still no connector an app is offered.
  for (const name of ["memory", "dispatch", "watch", "browser", "browser-studio"]) assert.ok(outside.never.includes(name), name);
});

test("TENANT_ACCESS is rendered for every tenant, carrying no secret, and TENANT_MULTI_USER is not rendered at all", () => {
  const base = renderEnv(fixtureTenant());
  assert.doesNotMatch(base, /^TENANT_MULTI_USER=/m);
  assert.ok(JSON.parse(/^TENANT_ACCESS='(.*)'$/m.exec(base)?.[1]).owner, "the head reads who may open Settings");
  const tenant = fixtureTenant();
  tenant.access = { owner: "owner@example.com", member: { grants: ["browser.use"], voices: ["*"], connectors: ["*"] } };
  tenant.roles = [{ name: "sales", capabilities: {}, system: [], members: ["Sam@Example.com"], admin: false, grants: ["dispatch.use"], voices: ["*"], connectors: ["*"] }];
  const team = renderEnv(tenant);
  assert.doesNotMatch(team, /^TENANT_MULTI_USER=/m);
  const access = JSON.parse(/^TENANT_ACCESS='(.*)'$/m.exec(team)?.[1]);
  assert.equal(access.owner, "owner@example.com");
  assert.deepEqual(access.roles[0].members, ["sam@example.com"]);
  assert.deepEqual(access.member.grants, ["browser.use", "browsers.add", "accounts.machine", "accounts.plan", "accounts.github"], "what the list implies, and what an installation from before keeps everybody's, is resolved for the head");
});

// With `servers[].scope: user` the memory page's bank is the signed-in user's: the URL carries the placeholder
// the head fills, and a shared company sign-in may show it (each user sees their own bank).
test("a per-user memory server renders the page URL with the bank placeholder, company sign-in included", () => {
  const tenant = oidcTenant();
  assert.equal(memoryBank(tenant).url, "http://172.30.6.10:8888/v1/default/banks/{{VERA_USER_BANK}}");
});

test("the rendered env of a per-user memory tenant carries TENANT_MEMORY_URL with the placeholder intact", () => {
  const tenant = fixtureTenant();
  assert.match(renderEnv(tenant), /^TENANT_MEMORY_URL=http:\/\/172\.30\.6\.10:8888\/v1\/default\/banks\/\{\{VERA_USER_BANK\}\}$/m);
});

// The page reads Hindsight itself (not the gate the memory servers point at), personal and group. Its one write, the cleanup, is the gate's.
// The gate's origin is what the page asks for the rest.
test("the memory page reads on Hindsight's origin, cleans up and asks the gate for the rest, and the group's bank is fixed", () => {
  const tenant = fixtureTenant();
  const text = renderEnv(tenant);
  assert.match(text, /^TENANT_GROUP_MEMORY_URL=http:\/\/172\.30\.6\.10:8888\/v1\/default\/banks\/team-homebase$/m);
  // `TENANT_ERASURE` names every service's own door, the gate's among them: it is no setting of the page.
  assert.deepEqual(text.match(/^(?!TENANT_(?:ERASURE|EXPORT)=)[A-Z_]+=.*:8333.*$/gm), ["TENANT_MEMORY_CLEANUP_URL=http://127.0.0.1:8333/cleanup/{{VERA_USER_BANK}}", "TENANT_MEMORY_GATE_URL=http://127.0.0.1:8333"], "the cleanup and the gate's origin are what the page asks the gate");
  assert.deepEqual(groupMemoryBank(tenant), { url: "http://172.30.6.10:8888/v1/default/banks/team-homebase", ref: "HINDSIGHT_API_KEY" });
});

test("Hindsight's origin follows MEMORY_GATE_HINDSIGHT_URL, the address the gate forwards to", () => {
  const env = { MEMORY_GATE_HINDSIGHT_URL: "http://10.0.0.5:9000/some/path" };
  assert.equal(hindsightOrigin(env), "http://10.0.0.5:9000");
  assert.equal(memoryBank(fixtureTenant(), env).url, "http://10.0.0.5:9000/v1/default/banks/{{VERA_USER_BANK}}");
  // An install's own Hindsight is at its fixed address on the memory bridge.
  assert.equal(hindsightOrigin({}), "http://172.30.6.10:8888");
});

test("TENANT_GROUP_MEMORY_URL is written only when a group memory server exists", () => {
  const tenant = fixtureTenant();
  tenant.servers = tenant.servers.filter((s) => s.name !== "team-memory");
  tenant.voices = tenant.voices.map((voice) => ({ ...voice, servers: voice.servers.filter((n) => n !== "team-memory") }));
  assert.equal(groupMemoryBank(tenant), null);
  const text = renderEnv(tenant);
  assert.doesNotMatch(text, /TENANT_GROUP_MEMORY_URL/);
  assert.match(text, /^TENANT_MEMORY_URL=/m);
});

// How long a person stays signed in is the head's refresh token lifetime (LOR-1465): an installation setting, 90 days when unset, in milliseconds.
test("access.sessionDays sets the refresh token lifetime; unset it is 90 days", () => {
  const tenant = fixtureTenant();
  assert.equal(envLine(renderEnv(tenant), "REFRESH_TOKEN_EXPIRY"), String(90 * 24 * 60 * 60 * 1000));
  const week = { ...tenant, access: { ...tenant.access, sessionDays: 7 } };
  assert.equal(envLine(renderEnv(week), "REFRESH_TOKEN_EXPIRY"), String(7 * 24 * 60 * 60 * 1000));
});

test("access.sessionDays is a whole number of days from 1 to 365", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-env-session-"));
  try {
    const text = readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8");
    for (const [days, ok] of [[1, true], [365, true], [0, false], [366, false], [1.5, false]]) {
      writeFileSync(join(dir, "tenant.yaml"), text.replace("access:\n  owner: sam@example.com\n", `access:\n  owner: sam@example.com\n  sessionDays: ${days}\n`));
      if (ok) assert.equal(loadTenant(dir).access.sessionDays, days);
      else assert.throws(() => loadTenant(dir), /sessionDays/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
