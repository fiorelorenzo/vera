// LOR-408: the acme fixture (`tenant.acme.fixture.yaml`, an invented client-shape tenant) loads and renders end to end through every renderer a tenant goes through:
// env, librechat.yaml, legal, systemd, prompt, and the brand generator (LOR-409). What makes
// this tenant worth its own test file rather than another row in tenant.test.mjs: no agents and no browser, a
// `bedrock` endpoint with EU inference profile ids, and `auth.kind: google-sso` all landing
// on one tenant at once; and (LOR-412) the three vendor connector
// blocks: per-user OAuth (crm, slack) and the shared-key read-only one (campaigns).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { loadTenant, TenantSchema } from "./tenant.mjs";
import { renderEnv } from "../render/render-env.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { renderLegal } from "../render/render-legal.mjs";
import { SERVICE_FEATURE, mergeValues } from "./service-values.mjs";
import { renderPrompt } from "../render/render-prompt.mjs";
import { renderAvatars } from "../render/brand/render-avatars.mjs";
import { renderBrand } from "../render/brand/render-brand.mjs";

// The identity key is created under the config home (LOR-637): a scratch one, never the real one.
process.env.ASSISTANT_CONFIG_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "render-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(HERE, "tenant.acme.fixture.yaml");

test("tenant.acme.fixture.yaml validates", () => {
  const raw = readFileSync(FIXTURE_PATH, "utf8");
  const result = TenantSchema.safeParse(parseYaml(raw));
  assert.ok(result.success, result.success ? "" : result.error.issues.map((i) => i.message).join("; "));
  assert.equal(result.data.id, "acme");
  assert.equal(result.data.features.dispatch, false);
  // LOR-412: the three vendor connectors, each in its own auth shape (per-user OAuth for
  // crm/slack, one shared header key for campaigns). LOR-411 adds the per-user Google
  // Workspace connector (`oauth-user`), live in this fixture even though a deployed tenant
  // may keep it commented out pending the isolation runbook: the
  // renderers must be proven against the shape the gate eventually turns on. The render
  // test below is what proves those shapes render into the right `librechat.yaml` blocks.
  assert.deepEqual(result.data.servers.map((s) => s.name), ["crm-acme", "slack-acme", "campaigns-acme", "gws"]);
  assert.deepEqual(result.data.voices[0].servers, ["crm-acme", "slack-acme", "campaigns-acme", "gws"]);
});

const MEMORY_TEXT = "Nessuna memoria a lungo termine su questo tenant.\n";
const SURFACES_TEXT = "Nessun server montato ancora.\n";
const VOICE_TEXT = "Rispondi in italiano, in una o due frasi.\n";

// A five-stroke logo mark reduced to one path:
// the viewBox and the fill are the logo's own values, so the avatar generator's
// fit-to-safe-zone transform runs over the same geometry a deployed render does.
const STANDIN_LOGO_SVG =
  '<svg width="45" height="32" viewBox="0 0 45 32" fill="none" xmlns="http://www.w3.org/2000/svg">\n' +
  '  <path d="M21.0697 18.5054L20.5732 4.80615H23.9066L23.4102 18.5054H21.0697Z" fill="#2C1D71"/>\n' +
  "</svg>\n";

/**
 * Writes a fresh tenant dir from `tenant.acme.fixture.yaml`, plus real `legal/{privacy,terms}.md`,
 * `prompts/{memory,surfaces,voice/acme}.md` and `brand/logos/acme.svg` files: `renderLegal`/`renderPrompt` read the first two groups
 * relative to the tenant directory, `renderAvatars` reads the logo the fixture's `brand.mark`
 * and voice avatar name (LOR-409) - all three live in the tenant directory.
 */
function fixtureTenantDir() {
  const dir = mkdtempSync(join(tmpdir(), "tenant-acme-tenant-"));
  const tenant = parseYaml(readFileSync(FIXTURE_PATH, "utf8"));
  writeFileSync(join(dir, "tenant.yaml"), JSON.stringify(tenant), "utf8");
  mkdirSync(join(dir, "prompts", "voice"), { recursive: true });
  mkdirSync(join(dir, "legal"), { recursive: true });
  writeFileSync(join(dir, "prompts", "memory.md"), MEMORY_TEXT, "utf8");
  writeFileSync(join(dir, "prompts", "surfaces.md"), SURFACES_TEXT, "utf8");
  writeFileSync(join(dir, "prompts", "voice", "acme.md"), VOICE_TEXT, "utf8");
  writeFileSync(join(dir, "legal", "privacy.md"), "# Privacy\n\nFixture text.\n", "utf8");
  writeFileSync(join(dir, "legal", "terms.md"), "# Termini\n\nFixture text.\n", "utf8");
  // A stand-in for the client's real logo (which lives in the tenant directory and never in
  // CI): same viewBox and fill as the real `brand/logos/acme.svg`, so an assertion that the
  // generator embedded it is an assertion about the embed path, not about the artwork.
  mkdirSync(join(dir, "brand", "logos"), { recursive: true });
  writeFileSync(join(dir, "brand", "logos", "acme.svg"), STANDIN_LOGO_SVG, "utf8");
  return dir;
}

// --- env (F1) ---------------------------------------------------------------------------

test("renderEnv: bedrock + google-sso render together, no static AWS key, ALLOW_EMAIL_LOGIN stays false", () => {
  const dir = fixtureTenantDirForSchemaOnly();
  try {
    const tenant = loadTenant(dir);
    const text = renderEnv(tenant);
    assert.doesNotMatch(text, /\{\{/);
    assert.match(text, /^BEDROCK_AWS_MODELS=eu\.anthropic\.claude-sonnet-5,eu\.anthropic\.claude-haiku-4-5,eu\.anthropic\.claude-opus-5$/m);
    assert.match(text, /^BEDROCK_AWS_DEFAULT_REGION=eu-west-1$/m);
    assert.doesNotMatch(text, /BEDROCK_AWS_ACCESS_KEY|BEDROCK_AWS_SECRET/);
    assert.match(text, /^ALLOW_EMAIL_LOGIN=false$/m);
    assert.match(text, /^ALLOW_SOCIAL_LOGIN=true$/m);
    assert.match(text, /^ALLOW_SOCIAL_REGISTRATION=true$/m);
    assert.match(text, /^ALLOW_REGISTRATION=false$/m);
    assert.match(text, /^OPENID_ISSUER=https:\/\/accounts\.google\.com$/m);
    assert.match(text, /^SEARCH=true$/m);
    // LOR-409: the whitelabel trio on the runtime level. The footer is the env var the fork
    // actually reads, and `helpUrl: "/"` renders as given (the value the client hides the
    // Help/FAQ menu entry for) instead of leaving the fork's librechat.ai default standing.
    assert.match(text, /^CUSTOM_FOOTER=Ivy · uso interno$/m);
    assert.match(text, /^HELP_AND_FAQ_URL=\/$/m);
    // GOOGLE_OIDC_CLIENT_ID/SECRET are aliased to OPENID_CLIENT_ID/SECRET in secrets.env
    // (render-env.mjs's CREDENTIAL_ENV_ALIASES), never assigned in the base template output.
    assert.doesNotMatch(text, /^GOOGLE_OIDC_CLIENT_ID=/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderLibrechat: endpoints.bedrock, registration.allowedDomains, memory.agent from routing.memoryAgent, the four connector blocks (LOR-412's three plus LOR-411's per-user gws), spend cap from LOR-419", () => {
  const dir = fixtureTenantDirForSchemaOnly();
  try {
    const tenant = loadTenant(dir);
    const rendered = parseYaml(renderLibrechat(tenant));
    assert.ok(!("anthropic" in rendered.endpoints));
    assert.equal(rendered.endpoints.bedrock.titleConvo, true);
    assert.equal(rendered.endpoints.bedrock.titleModel, "eu.anthropic.claude-haiku-4-5");
    assert.deepEqual(rendered.registration.allowedDomains, ["acme.example.com"]);
    assert.equal(rendered.memory.agent.provider, "bedrock");
    assert.equal(rendered.memory.agent.model, "eu.anthropic.claude-haiku-4-5");

    // LOR-412, the issue's own acceptance line ("rendered yaml reviewed for the three
    // blocks"): each connector renders in the auth shape its vendor forces.
    const hs = rendered.mcpServers["crm-acme"];
    assert.equal(hs.type, "streamable-http");
    assert.equal(hs.url, "https://mcp.hubspot.com/");
    assert.equal(hs.requiresOAuth, true);
    // HubSpot's own authorization-server metadata (probed 2026-09-22) advertises exactly
    // `client_secret_post`, so the rendered config must not ask for the basic header.
    assert.equal(hs.oauth.token_exchange_method, "default_post");
    assert.equal(hs.oauth.client_id, "${CRM_ACME_CLIENT_ID}");
    assert.deepEqual(Object.keys(hs.oauth).sort(), ["authorization_url", "client_id", "client_secret", "redirect_uri", "token_exchange_method", "token_url"]);
    // HubSpot scopes are decided by the user at connector-install time, not by this file.
    assert.ok(!("scope" in hs.oauth));

    const slack = rendered.mcpServers["slack-acme"];
    assert.equal(slack.requiresOAuth, true);
    // The v2_user pair (the doc's whole point, docs/servers/per-user-server.md): the endpoint
    // whose `scope` param IS the user-scope list.
    assert.equal(slack.oauth.authorization_url, "https://slack.com/oauth/v2_user/authorize");
    assert.equal(slack.oauth.token_url, "https://slack.com/api/oauth.v2.user.access");
    assert.equal(slack.oauth.token_exchange_method, "basic_auth_header");
    assert.ok(slack.oauth.scope.startsWith("canvases:read,"));
    assert.ok(!/write/.test(slack.oauth.scope), "a write scope would arm a write tool");

    const brevo = rendered.mcpServers["campaigns-acme"];
    assert.equal(brevo.requiresOAuth, false);
    assert.deepEqual(brevo.headers, { Authorization: "Bearer ${CAMPAIGNS_ACME_MCP_TOKEN}" });
    // The shared-key limit, as the user-facing text the `limit` field is for.
    assert.match(brevo.description, /account marketing condiviso/);

    // LOR-411: the rendered `mcpServers.gws` block. The acceptance line "the per-user server
    // never carries a static credential reference" is these three assertions: no `headers`
    // (that is `auth.kind: header`'s shape), and no `client_id`/`client_secret` anywhere in the
    // entry - LibreChat registers its own client with the AS through DCR at runtime, so a
    // pinned pair here would mean the tenant shipped one by accident.
    const gws = rendered.mcpServers.gws;
    assert.deepEqual(Object.keys(rendered.mcpServers).sort(), ["campaigns-acme", "crm-acme", "gws", "slack-acme"]);
    assert.equal(gws.type, "streamable-http");
    assert.equal(gws.url, "http://127.0.0.1:8780/mcp");
    assert.equal(gws.requiresOAuth, true);
    assert.equal(gws.chatMenu, true);
    assert.ok(!("headers" in gws));
    assert.ok(!("client_id" in (gws.oauth ?? {})));
    assert.ok(!("client_secret" in (gws.oauth ?? {})));
    // No `scope` either: the fixture leaves it unset, so the DCR request asks for the AS's own
    // advertised set (docs/servers/gws.md).
    assert.ok(!("oauth" in gws));

    // The `limit` -> `description` mapping applies to the three connectors that set it, and is
    // the only field LibreChat's per-server schema carries for a human to read
    // (client/src/components/MCP/MCPServerMenuItem.tsx:87-88 in the fork). gws sets none.
    for (const [name, server] of Object.entries(rendered.mcpServers)) {
      const source = tenant.servers.find((s) => s.name === name);
      if (source.limit) assert.equal(server.description, source.limit);
    }

    // Runtime read-only half: the write-family globs (leading `*`: the hosted server's
    // wire-name prefix is unverifiable from this box, see the tenant file's own comment)
    // denied with the `_mcp_` suffix the renderer appends; the hubspot writeTools land in
    // `ask` (LOR-422's click), never deny. gws's own voice mount adds two more `ask` entries
    // and no `deny` (LOR-411's own fixture comment).
    const approval = rendered.endpoints.agents.toolApproval;
    assert.ok(approval.deny.includes("*upsert_*_mcp_campaigns-acme"));
    assert.equal(approval.deny.filter((p) => p.endsWith("_mcp_campaigns-acme")).length, 8);
    assert.ok(!approval.deny.some((p) => p.endsWith("_mcp_crm-acme")));
    assert.ok(!approval.deny.some((p) => p.endsWith("_mcp_slack-acme")));
    assert.ok(!approval.deny.some((p) => p.endsWith("_mcp_gws")));
    assert.deepEqual(
      approval.ask.filter((p) => p.endsWith("_mcp_crm-acme")),
      ["manage_*_mcp_crm-acme"],
    );
    assert.deepEqual(
      approval.ask.filter((p) => p.endsWith("_mcp_gws")),
      ["send_gmail_message_mcp_gws", "manage_event_mcp_gws"],
    );

    assert.equal(rendered.interface.customWelcome, tenant.welcome);
    // LOR-409: the footer is an env var, not an `interface` key (the fork's interfaceSchema
    // has no `customFooter` and strips one this file would carry); see the env test above.
    assert.ok(!("customFooter" in rendered.interface));
    // LOR-419: Acme is the multi-user tenant the cap exists for (absorbs SEN-34), so the
    // fixture carries `spend` and the render must carry the whole balance block it maps to.
    assert.deepEqual(rendered.balance, {
      enabled: true,
      startBalance: 50000,
      autoRefillEnabled: true,
      refillAmount: 20000,
      refillIntervalValue: 1,
      refillIntervalUnit: "weeks",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- legal (F3 in the issue's own enumeration) --------------------------------------------

test("renderLegal: writes both pages, titled with persona.name", () => {
  const tenantDir = fixtureTenantDir();
  const outDir = mkdtempSync(join(tmpdir(), "tenant-acme-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    const { privacy, terms } = renderLegal(tenant, tenantDir, outDir);
    assert.ok(existsSync(privacy));
    assert.ok(existsSync(terms));
    const privacyHtml = readFileSync(privacy, "utf8");
    // The title separator is an em dash (render-legal.mjs's own `renderLegal`); matched as
    // two substrings so this file's own em-dash lint stays meaningful for prose we write.
    assert.match(privacyHtml, /<title>Privacy /);
    assert.match(privacyHtml, /Ivy<\/title>/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// --- services (F4): zero delegation services; websearch has no tenant flag at all ------------------------

test("the services an acme-shaped tenant runs: websearch (no flag), never dispatch/escalation/browser-broker/budget-guard", () => {
  const dir = fixtureTenantDirForSchemaOnly();
  try {
    const { features } = mergeValues({}, loadTenant(dir));
    const running = Object.entries(SERVICE_FEATURE).filter(([, flag]) => flag === null || features[flag] !== false).map(([name]) => name);
    assert.deepEqual(running, ["websearch"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- prompt (F5) ---------------------------------------------------------------------------

test("renderPrompt: assembles without throwing, carries this tenant's own memory/surfaces/voice text", () => {
  const tenantDir = fixtureTenantDir();
  try {
    const tenant = loadTenant(tenantDir);
    const rendered = renderPrompt(tenant, "acme", { tenantDir });
    assert.match(rendered, /Rispondi in italiano/);
    assert.match(rendered, /Nessuna memoria a lungo termine/);
    assert.match(rendered, /Nessun server montato ancora/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("renderPrompt: an acme render (no agents) carries its own persona and nothing about Sam", () => {
  // The leak LOR-436 fixes: the old renderer put a hardcoded "You are Sam's personal assistant" header and an owner's profile into
  // every tenant's prompt. The fixture (`tenant.acme.fixture.yaml`) must render a prompt built only from its own `persona` (name and
  // description), the neutral rules, its voice prompt and its own prompts/*.md.
  const tenantDir = fixtureTenantDir();
  try {
    const tenant = loadTenant(tenantDir);
    assert.equal(tenant.features.dispatch, false);
    const rendered = renderPrompt(tenant, "acme", { tenantDir });
    // Nothing about Sam, his profile or his engagements.
    assert.doesNotMatch(rendered, /Sam/i);
    assert.doesNotMatch(rendered, /personal assistant/i);
    assert.doesNotMatch(rendered, /Studio|Rivers/i);
    // Built from its own persona instead: name and description open the prompt, and the description is BLOCK 2's body.
    assert.match(rendered, /^You are Ivy: L'assistente interno di Acme/m);
    assert.match(rendered, /=== BLOCK 2: WHO YOU ARE WORKING FOR ===\n\n<!-- assistant:profile -->\nL'assistente interno di Acme/);
    // The tenant-neutral rules block is BLOCK 1's body, and the tenant's locale reaches the header ("italiano", the fixture's `it`).
    assert.match(rendered, /=== BLOCK 1: THE RULES THAT HOLD REGARDLESS ===\n\n<!-- assistant:rules -->\nEach line is a prohibition/);
    assert.match(rendered, /Never print a credential: not a token/);
    assert.match(rendered, /Answer in italiano/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

// --- brand (LOR-409): the supplied logo, not a drawn initial --------------------------

test("renderAvatars: the tenant mark and the voice avatar embed the supplied logo SVG", async () => {
  const tenantDir = fixtureTenantDir();
  const outDir = join(tenantDir, "build");
  try {
    const tenant = loadTenant(tenantDir);
    assert.equal(tenant.brand.mark.kind, "logo");
    const { avatars } = await renderAvatars(tenant, { tenantDir, outDir });
    assert.deepEqual(avatars, ["acme"]);

    // Construction B: the tile is the tinted acme square (the palette's own bg/ring), and
    // the content is the client's logo markup re-scaled into the safe zone, not a `<text>`
    // initial. The mark.svg (the login-page logo, copied to assets/logo.svg by renderBrand)
    // and the disc avatar (what the picker uploads) both carry it.
    const mark = readFileSync(join(outDir, "mark.svg"), "utf8");
    assert.match(mark, /fill="#EAE5FF"/);
    assert.match(mark, /fill="#2C1D71"\/>/);
    assert.doesNotMatch(mark, /<text/);
    const avatar = readFileSync(join(outDir, "avatars", "acme.svg"), "utf8");
    assert.match(avatar, /fill="#2C1D71"\/>/);
    assert.doesNotMatch(avatar, /<text/);

    // The PWA set renderBrand renames from renderAvatars's own brand/ output exists.
    const brandOut = join(tenantDir, "overlay");
    renderBrand(tenant, { buildDir: outDir, outDir: brandOut });
    const manifest = JSON.parse(readFileSync(join(brandOut, "manifest.webmanifest"), "utf8"));
    assert.equal(manifest.name, "Ivy");
    assert.equal(manifest.short_name, "Assistente");
    assert.equal(manifest.theme_color, "#2C1D71");
    assert.ok(existsSync(join(brandOut, "assets", "logo.svg")));
    for (const icon of ["favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon-180x180.png", "icon-192x192.png", "maskable-icon.png"]) {
      assert.ok(existsSync(join(brandOut, "assets", icon)), icon);
    }
    // The index patch the overlay applies to the built index.html: Acme's title, never
    // LibreChat's own.
    const patchIndex = JSON.parse(readFileSync(join(brandOut, "patch-index.json"), "utf8"));
    assert.equal(patchIndex.title, "Ivy");
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

// --- shared helper: env/librechat/systemd need no legal or prompt files on disk -----------

/**
 * A throwaway tenant dir carrying only `tenant.yaml` (the fixture, verbatim), for the three
 * renderers above that never read `legal/` or `prompts/` from disk (`renderEnv`,
 * `renderLibrechat` all take a loaded `Tenant` object, not a directory).
 */
function fixtureTenantDirForSchemaOnly() {
  const dir = mkdtempSync(join(tmpdir(), "tenant-acme-schema-"));
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(FIXTURE_PATH, "utf8"));
  return dir;
}
