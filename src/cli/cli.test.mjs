import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
  cpSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/args.mjs";
import { resolveTenant, tenantDirFor } from "./lib/tenant-resolve.mjs";
import { runRender, defaultOutDir, composeEnvContent, defaultDataDir, defaultPushStateDir } from "./lib/render.mjs";
import { probeHealthcheck } from "./lib/mcp-probe.mjs";
import { checkServer, planFeatureChecks, checkLocalAccounts, checkMeilisearch, runDoctor, checkNoStaticAwsKey, checkBedrockCredential, checkGws, checkEscalationGates, checkSkills, checkSubscriptionProxy } from "./lib/doctor.mjs";
import { FEATURE_KEYS, loadTenant } from "../tenant/tenant.mjs";
import { checkOpenIdConfig } from "./lib/doctor-openid.mjs";
import { runUp } from "./lib/up.mjs";
// The real watch tools and MCP transport, in process: a fake would pass whatever the healthcheck
// in the fixture says, the real server is what proves `watch_list` exists and answers.
import { serveMcp } from "../services/skills/mcp-http.mjs";
import { createEngine } from "../services/watch/engine.mjs";
import { createWatchStore } from "../services/watch/store.mjs";
import { createTools } from "../services/watch/tools.mjs";
import { createPages } from "../services/pages/pages.mjs";
import { createPageStore } from "../services/pages/store.mjs";
import { createTools as createPagesTools } from "../services/pages/tools.mjs";
import { useBedrock } from "../tenant/tenant-models.fixture.mjs";

// A session token the head would answer a login with: only its expiry is read, so it is built here and not written out.
const FAKE_JWT = `header.${Buffer.from(JSON.stringify({ exp: 9999999999 })).toString("base64url")}.sig`;

// Rendering creates the identity key under the config home: a scratch one, never the real one.
process.env.VERA_CONFIG_HOME ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "cli-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml");

// The exact ref -> filename map in tenant.homebase.fixture.yaml's own `credentials:` block;
// two refs share one file (the Slack app's id and secret both live in the same JSON), so this
// is deduplicated by filename before writing.
const FIXTURE_CREDENTIAL_FILES = [
  "artifacts.token",
  "anthropic-api-key.secret",
  "hindsight.token",
  "dispatch.token",
  "watch.token",
  "linear-homebase.pat",
  "linear-studio.pat",
  "linear-acme.pat",
  "slack-acme-app.json",
  "staffhub-acme.token",
  "librechat-inbox.token",
  "browser-personal.token",
  "browser-studio.token",
];

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A tenant directory holding a fixture copy, ready for `VERA_TENANT_DIR`. `features`
 * overrides a boolean flag in the fixture's own `features:` block (e.g. `{ meilisearch: true }`):
 * the fixture ships every flag at its fixture value, off for the ones no
 * live tenant has turned on yet, so a test that needs one on flips it here rather than keeping
 * a second fixture file in sync with the first. */
function fixtureTenantDir(features = {}) {
  const dir = tempDir("cli-test-tenant-");
  // The fixture's logo avatars name SVG files that live in the tenant repo, not next to the
  // fixture: `render all` draws avatars too, so the copy points every logo at a one-square
  // stand-in written here. The avatar generator has its own tests; this one is about the CLI.
  mkdirSync(join(dir, "brand", "logos"), { recursive: true });
  let yaml = readFileSync(FIXTURE_PATH, "utf8").replace(/logo: brand\/logos\/([a-z-]+)\.svg/g, (m, name) => {
    writeFileSync(join(dir, "brand", "logos", `${name}.svg`), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    return m;
  });
  for (const [flag, value] of Object.entries(features)) {
    const pattern = new RegExp(`^(\\s*${flag}:\\s*)(true|false)$`, "m");
    if (!pattern.test(yaml)) throw new Error(`fixtureTenantDir: no "${flag}:" line in the fixture's features block`);
    yaml = yaml.replace(pattern, `$1${value}`);
  }
  writeFileSync(join(dir, "tenant.yaml"), yaml);
  return dir;
}

/** A clients directory laid out like `<credentials dir>/homebase/`, every
 * credential file holding `value` (default "dummy-value"), ready for `VERA_CLIENTS_DIR`. */
function fixtureClientsDir(value = "dummy-value") {
  const dir = tempDir("cli-test-clients-");
  const tenantDir = join(dir, "homebase");
  mkdirSync(tenantDir, { recursive: true });
  for (const file of FIXTURE_CREDENTIAL_FILES) writeFileSync(join(tenantDir, file), `${value}\n`);
  return dir;
}

/** Runs `fn` with `VERA_TENANT_DIR`/`VERA_CLIENTS_DIR` set, restoring both afterwards
 * regardless of outcome: every render/doctor test below shares these two env-var hooks, and
 * leaking one into a sibling test would make that test see the wrong tenant or credentials. */
async function withEnvOverride(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) previous[key] = process.env[key];
  Object.assign(process.env, overrides);
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function withEnvOverrideSync(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) previous[key] = process.env[key];
  Object.assign(process.env, overrides);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

// --- argv parsing -------------------------------------------------------------------------

test("parseArgs: render defaults to target 'all' and requires --tenant", () => {
  const args = parseArgs(["render", "--tenant", "homebase"]);
  assert.equal(args.command, "render");
  assert.equal(args.target, "all");
  assert.equal(args.tenant, "homebase");
});

test("parseArgs: render accepts a positional target and --out", () => {
  const args = parseArgs(["render", "env", "--tenant", "homebase", "--out", "/tmp/out"]);
  assert.equal(args.target, "env");
  assert.equal(args.out, "/tmp/out");
});

test("parseArgs: rejects an unknown render target", () => {
  assert.throws(() => parseArgs(["render", "bogus", "--tenant", "x"]), /unknown target "bogus"/);
});

test("parseArgs: sync forwards --write and --record", () => {
  const args = parseArgs(["sync", "--write", "--record", "--tenant", "homebase"]);
  assert.equal(args.command, "sync");
  assert.equal(args.write, true);
  assert.equal(args.record, true);
});

test("parseArgs: doctor forwards --json and --compose", () => {
  const args = parseArgs(["doctor", "--tenant", "homebase", "--json", "--compose", "/tmp/compose.yml"]);
  assert.equal(args.json, true);
  assert.equal(args.compose, "/tmp/compose.yml");
});

test("parseArgs: doctor forwards --offline", () => {
  const args = parseArgs(["doctor", "--tenant", "homebase", "--offline"]);
  assert.equal(args.offline, true);
});

test("parseArgs: up forwards --dry-run", () => {
  const args = parseArgs(["up", "--tenant", "homebase", "--dry-run"]);
  assert.equal(args.dryRun, true);
});

test("parseArgs: requires a command", () => {
  assert.throws(() => parseArgs([]), /no command given/);
});

test("parseArgs: rejects an unknown command", () => {
  assert.throws(() => parseArgs(["bogus", "--tenant", "x"]), /unknown command "bogus"/);
});

test("parseArgs: requires --tenant on every command", () => {
  assert.throws(() => parseArgs(["doctor"]), /--tenant is required/);
});

test("parseArgs: rejects an unknown flag", () => {
  assert.throws(() => parseArgs(["doctor", "--tenant", "x", "--bogus"]), /unknown flag "--bogus"/);
});

test("parseArgs: a flag needing a value at the end of argv fails loudly", () => {
  assert.throws(() => parseArgs(["render", "--tenant"]), /--tenant needs a value/);
});

// --- resolveTenant: the absent-tenants-root states (docs/self-host/tenants.md) ------------------------

/** Runs `fn` with `VERA_TENANTS_ROOT` pointing at `root` and no `VERA_TENANT_DIR`
 * override (that one switches the root checks off), restoring both afterwards. */
function withTenantsRoot(root, fn) {
  const previous = { root: process.env.VERA_TENANTS_ROOT, dir: process.env.VERA_TENANT_DIR };
  process.env.VERA_TENANTS_ROOT = root;
  delete process.env.VERA_TENANT_DIR;
  try {
    return fn();
  } finally {
    if (previous.root === undefined) delete process.env.VERA_TENANTS_ROOT;
    else process.env.VERA_TENANTS_ROOT = previous.root;
    if (previous.dir !== undefined) process.env.VERA_TENANT_DIR = previous.dir;
  }
}

test("resolveTenant: an empty or missing tenants root names the fix and exits 2", () => {
  const root = tempDir("cli-test-tenants-");
  try {
    for (const dir of [root, join(root, "not-created")]) {
      assert.throws(() => withTenantsRoot(dir, () => resolveTenant("homebase")), (err) => {
        assert.ok(err.message.includes(dir), "the message names the root it looked in");
        assert.match(err.message, /VERA_TENANTS_ROOT/);
        assert.match(err.message, /veractl install/);
        assert.equal(err.exitCode, 2);
        return true;
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveTenant: a tenants root with no directory for this id lists the ids that do exist", () => {
  const root = tempDir("cli-test-tenants-");
  mkdirSync(join(root, "acme"), { recursive: true });
  try {
    assert.throws(() => withTenantsRoot(root, () => resolveTenant("missing-id")), (err) => {
      assert.match(err.message, /no tenant "missing-id" under /);
      assert.match(err.message, /\(have: acme\)/);
      assert.match(err.message, /missing-id.tenant\.yaml/);
      assert.equal(err.exitCode, 2);
      return true;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveTenant: a tenants root with the tenant's directory resolves it and returns the directory it read", () => {
  const root = tempDir("cli-test-tenants-");
  const dir = fixtureTenantDir();
  try {
    cpSync(dir, join(root, "homebase"), { recursive: true });
    const { tenant, tenantDir } = withTenantsRoot(root, () => resolveTenant("homebase"));
    assert.equal(tenant.id, "homebase");
    assert.equal(tenantDir, join(root, "homebase"));
    assert.equal(withTenantsRoot(root, () => tenantDirFor("homebase")), join(root, "homebase"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTenant: VERA_TENANT_DIR wins over the tenants root and skips its checks", () => {
  const dir = fixtureTenantDir();
  try {
    const emptyRoot = join(tmpdir(), "cli-test-no-such-root");
    const { tenantDir } = withEnvOverrideSync({ VERA_TENANTS_ROOT: emptyRoot, VERA_TENANT_DIR: dir }, () => resolveTenant("homebase"));
    assert.equal(tenantDir, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTenant: a tenant.yaml failing schema validation surfaces the loader's own error, not a crash", () => {
  const root = tempDir("cli-test-tenants-");
  mkdirSync(join(root, "broken"), { recursive: true });
  writeFileSync(join(root, "broken", "tenant.yaml"), "id: broken\n");
  try {
    assert.throws(() => withTenantsRoot(root, () => resolveTenant("broken")), (err) => {
      assert.match(err.message, /tenant\.yaml/);
      assert.equal(err.exitCode, 1);
      return true;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- render: the four artefacts -------------------------------------------------------------

test("render all writes librechat.yaml, librechat.env, secrets.env (0600) and the compose installation's own files", async () => {
  const tenantDir = fixtureTenantDir();
  const clientsDir = fixtureClientsDir();
  const outDir = tempDir("cli-test-out-");
  try {
    await withEnvOverride({ VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: clientsDir, OMP_AUTH_GATEWAY_URL: "http://127.0.0.1:4000" }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "all", out: outDir }, () => {}),
    );

    assert.ok(existsSync(join(outDir, "librechat.yaml")), "librechat.yaml");
    assert.ok(existsSync(join(outDir, "librechat.env")), "librechat.env");
    assert.ok(existsSync(join(outDir, "secrets.env")), "secrets.env");
    assert.ok(existsSync(join(outDir, "compose.env")), "compose.env");
    assert.ok(existsSync(join(outDir, "caddy", "Caddyfile")), "the proxy's Caddyfile");
    assert.match(readFileSync(join(outDir, "compose.env"), "utf8"), new RegExp(`^VERA_TENANT_DIR=\\S*${basename(tenantDir)}$`, "m"), "compose.env carries the directory the tenant was resolved from");

    const mode = statSync(join(outDir, "secrets.env")).mode & 0o777;
    assert.equal(mode, 0o600);

    const secrets = readFileSync(join(outDir, "secrets.env"), "utf8");
    assert.match(secrets, /^HINDSIGHT_API_KEY=dummy-value$/m);
    assert.match(secrets, /^STAFFHUB_ACME_API_TOKEN=dummy-value$/m);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// The render prints the redirect URL a human must paste into the vendor's console
// - for a registered-client server (the homebase fixture's `slack-acme`, the one
// server whose client id the tenant fixture declares), and never for a Dynamic Client
// Registration one (`meetings`, `jira-acme`: nothing to register, the host registers
// itself at first use, and printing a URL there would be an instruction nobody can act on).
test("render librechat prints the redirect URL to register only for registered-client oauth servers", async () => {
  const tenantDir = fixtureTenantDir();
  const clientsDir = fixtureClientsDir();
  const outDir = tempDir("cli-test-out-");
  const lines = [];
  try {
    await withEnvOverride({ VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: clientsDir }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "librechat", out: outDir }, (line) => lines.push(line)),
    );
    const printed = lines.filter((l) => l.startsWith("oauth redirect URL to register for"));
    assert.deepEqual(printed, ["oauth redirect URL to register for slack-acme: https://vera.homebase.example.com/api/mcp/slack-acme/oauth/callback"]);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("composeEnvContent: COMPOSE_PROFILES is absent when meilisearch is off, names it when on", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  const off = { id: "homebase", features: { meilisearch: false } };
  const on = { id: "homebase", features: { meilisearch: true } };
  const offText = composeEnvContent(off, args);
  const onText = composeEnvContent(on, args);
  assert.doesNotMatch(offText, /COMPOSE_PROFILES/);
  assert.match(onText, /^COMPOSE_PROFILES=meilisearch$/m);
  assert.match(offText, /^LIBRECHAT_IMAGE=img:1$/m);
});

// compose mounts the repo's `skills/` at /skills-product unless the tenant turns the head's product skills off.
test("composeEnvContent: VERA_SKILLS_PRODUCT is the repo's skills directory, or the empty one with skillTrees.head: false", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  assert.match(composeEnvContent({ id: "homebase", features: {}, skillTrees: { head: true } }, args), /^VERA_SKILLS_PRODUCT=\/repo\/skills$/m);
  assert.match(composeEnvContent({ id: "homebase", features: {}, skillTrees: { head: false } }, args), /^VERA_SKILLS_PRODUCT=\/out\/skills-none$/m);
});

// The `gws` profile is gated by the server list, not a features flag: any server
// declaring `auth.kind: oauth-user` turns it on, alongside whatever the flags already named.
test("composeEnvContent: the gws profile follows an oauth-user server, not a feature flag", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  const oauthUser = { id: "homebase", features: { meilisearch: false }, servers: [{ name: "gws", auth: { kind: "oauth-user" } }] };
  const headerOnly = { id: "homebase", features: { meilisearch: true }, servers: [{ name: "stripe", auth: { kind: "header", ref: "X" } }] };
  assert.match(composeEnvContent(oauthUser, args), /^COMPOSE_PROFILES=gws$/m);
  assert.match(composeEnvContent(headerOnly, args), /^COMPOSE_PROFILES=meilisearch$/m);
  const both = { id: "homebase", features: { meilisearch: true }, servers: oauthUser.servers };
  assert.match(composeEnvContent(both, args), /^COMPOSE_PROFILES=meilisearch,gws$/m);
});

test("render compose lists the meilisearch profile in compose.env only when the tenant's flag is on", async () => {
  const clientsDir = fixtureClientsDir();
  const offDir = fixtureTenantDir();
  const onDir = fixtureTenantDir({ meilisearch: true });
  const outOff = tempDir("cli-test-out-");
  const outOn = tempDir("cli-test-out-");
  try {
    await withEnvOverride({ VERA_TENANT_DIR: offDir, VERA_CLIENTS_DIR: clientsDir }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outOff }, () => {}),
    );
    await withEnvOverride({ VERA_TENANT_DIR: onDir, VERA_CLIENTS_DIR: clientsDir }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outOn }, () => {}),
    );
    // The installation turns on a profile per service the tenant's features run, so the list is never empty: meilisearch is in it when the flag is on and out when not.
    const profiles = (dir) => (readFileSync(join(dir, "compose.env"), "utf8").match(/^COMPOSE_PROFILES=(.*)$/m)?.[1] ?? "").split(",");
    assert.ok(!profiles(outOff).includes("meilisearch"));
    assert.ok(profiles(outOn).includes("meilisearch"));
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(offDir, { recursive: true, force: true });
    rmSync(onDir, { recursive: true, force: true });
    rmSync(outOff, { recursive: true, force: true });
    rmSync(outOn, { recursive: true, force: true });
  }
});

test("render with features.subscriptionProxy: the profile, the port, the proxy's config (0600, both keys) and its auth directory (0700); nothing without the flag", async () => {
  const clientsDir = fixtureClientsDir();
  const dir = fixtureTenantDir();
  const data = tempDir("cli-test-data-");
  const out = tempDir("cli-test-out-");
  const outOff = tempDir("cli-test-out-");
  const yamlPath = join(dir, "tenant.yaml");
  try {
    await withEnvOverride({ VERA_TENANT_DIR: dir, VERA_CLIENTS_DIR: clientsDir, VERA_DATA: data }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outOff }, () => {}),
    );
    assert.ok(!existsSync(join(outOff, "subscription-proxy.yaml")));
    assert.ok(!existsSync(join(data, "subscription-proxy")));
    writeFileSync(yamlPath, readFileSync(yamlPath, "utf8").replace(/^(\s*)meilisearch:.*$/m, "$1meilisearch: false\n$1subscriptionProxy: true"));
    // What an installation that ran an earlier proxy has: refused requests, conversation included, beside a sign-in.
    const logs = join(data, "subscription-proxy", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "error-v1-messages-x.log"), "=== REQUEST BODY ===\nhello\n");
    writeFileSync(join(data, "subscription-proxy", "claude-ann@example.com.json"), "{}");
    await withEnvOverride({ VERA_TENANT_DIR: dir, VERA_CLIENTS_DIR: clientsDir, VERA_DATA: data, VERA_SUBSCRIPTION_PROXY_PORT: "18333" }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out }, () => {}),
    );
    assert.match(readFileSync(join(out, "compose.env"), "utf8"), /^COMPOSE_PROFILES=(.*,)?subscription-proxy(,.*)?$/m);
    const config = readFileSync(join(out, "subscription-proxy.yaml"), "utf8");
    assert.match(config, /host: "127\.0\.0\.1"/);
    assert.match(config, /port: 18333/);
    assert.match(config, /force-model-prefix: true/);
    assert.ok(!existsSync(logs), "the earlier refused requests are deleted");
    assert.ok(existsSync(join(data, "subscription-proxy", "claude-ann@example.com.json")), "the sign-ins are not");
    assert.equal(statSync(join(out, "subscription-proxy.yaml")).mode & 0o777, 0o600);
    assert.equal(statSync(join(data, "subscription-proxy")).mode & 0o777, 0o700);
    const root = join(clientsDir, "homebase");
    for (const file of ["subscription-proxy-api.key", "subscription-proxy-management.key"]) {
      assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
      assert.ok(config.includes(readFileSync(join(root, file), "utf8").trim()), `${file} is the key the config carries`);
    }
  } finally {
    for (const d of [clientsDir, dir, data, out, outOff]) rmSync(d, { recursive: true, force: true });
  }
});

test("composeEnvContent: features.subscriptionProxy adds its profile", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  const tenant = { id: "homebase", deploy: {}, features: { meilisearch: true, subscriptionProxy: true }, servers: [] };
  assert.match(composeEnvContent(tenant, args), /^COMPOSE_PROFILES=meilisearch,subscription-proxy$/m);
});

// The proxy tells the model the date in the zone it runs in, and its image's own zone is Asia/Shanghai.
test("composeEnvContent: VERA_TIMEZONE is the tenant's locale.timezone, else UTC", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  const tenant = (locale) => ({ id: "homebase", locale, features: { subscriptionProxy: true }, servers: [] });
  assert.match(composeEnvContent(tenant({ default: "it-IT", supported: ["it-IT"], timezone: "Europe/Rome" }), args), /^VERA_TIMEZONE=Europe\/Rome$/m);
  assert.match(composeEnvContent(tenant({ default: "it-IT", supported: ["it-IT"] }), args), /^VERA_TIMEZONE=UTC$/m);
});

test("defaultDataDir and defaultPushStateDir keep a tenant's data in its own state directory", () => {
  const tenant = { id: "homebase" };
  assert.match(defaultDataDir(tenant), /\/\.local\/state\/vera\/homebase\/data$/);
  assert.match(defaultPushStateDir(tenant), /\/\.local\/state\/vera\/homebase\/push$/);
});

test("defaultOutDir is keyed by the requested tenant id, under ~/.local/state/vera", () => {
  assert.match(defaultOutDir("homebase"), /\.local\/state\/vera\/homebase$/);
});

// --- doctor: a fake MCP server standing in for a real header-auth server -------------------

/** Answers `initialize` unconditionally, and `tools/call` with `isError: true` unless the
 * Authorization header is exactly `expectedAuth`: a healthy banner and a real
 * call that only a right credential passes. */
function startFakeMcpServer(expectedAuth) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const msg = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        if (msg.method === "initialize") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }));
        } else if (msg.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
        } else if (msg.method === "tools/call") {
          const authed = req.headers.authorization === expectedAuth;
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: authed
              ? { isError: false, content: [{ type: "text", text: "ok" }] }
              : { isError: true, content: [{ type: "text", text: "unauthorized" }] },
          }));
        } else {
          res.statusCode = 400;
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: "unknown method" } }));
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("probeHealthcheck passes with the right bearer and fails with the wrong one", async () => {
  const server = await startFakeMcpServer("Bearer right-token");
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    const ok = await probeHealthcheck({ url, headers: { Authorization: "Bearer right-token" }, healthcheck: { tool: "get_workspace", args: {} } });
    assert.equal(ok.pass, true);

    const bad = await probeHealthcheck({ url, headers: { Authorization: "Bearer wrong-token" }, healthcheck: { tool: "get_workspace", args: {} } });
    assert.equal(bad.pass, false);
    assert.match(bad.reason, /tools\/call/);
  } finally {
    server.close();
  }
});

test("checkServer: pass when the credential file holds the right value, fail when it holds the wrong one", async () => {
  const server = await startFakeMcpServer("Bearer right-token");
  const { port } = server.address();
  const clientsDir = tempDir("cli-test-clients-");
  mkdirSync(join(clientsDir, "t"), { recursive: true });
  writeFileSync(join(clientsDir, "t", "svc.token"), "right-token\n");

  const tenant = { id: "t", credentials: { SVC_TOKEN: "svc.token" }, servers: [] };
  const fakeServer = {
    name: "svc",
    auth: { kind: "header", header: "Authorization", ref: "SVC_TOKEN", scheme: "Bearer" },
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` },
    healthcheck: { tool: "get_workspace", args: {} },
  };

  try {
    const pass = await checkServer({ server: fakeServer, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(pass.status, "pass");

    writeFileSync(join(clientsDir, "t", "svc.token"), "wrong-token\n");
    const fail = await checkServer({ server: fakeServer, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(fail.status, "fail");
    assert.doesNotMatch(fail.reason, /right-token|wrong-token/);
  } finally {
    server.close();
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkServer: an empty env var in the container fails before ever making the network call", async () => {
  const tenant = { id: "t", credentials: { SVC_TOKEN: "svc.token" }, servers: [] };
  const fakeServer = {
    name: "svc",
    auth: { kind: "header", header: "Authorization", ref: "SVC_TOKEN", scheme: "Bearer" },
    // No listener on this port: a network attempt here would fail slowly, not fast, so a quick
    // "fail" with the env-check's own reason is what proves this short-circuits.
    transport: { kind: "streamable-http", url: "http://127.0.0.1:1/mcp" },
    healthcheck: { tool: "get_workspace", args: {} },
  };
  const result = await checkServer({
    server: fakeServer,
    tenant,
    clientsDir: "/nonexistent",
    compose: "/nonexistent",
    checkEnvVarFn: () => ({ present: false, reason: "SVC_TOKEN is empty or unset in the running container" }),
  });
  assert.equal(result.status, "fail");
  assert.match(result.reason, /SVC_TOKEN is empty or unset/);
});

test("checkServer: oauth and none-auth servers are skipped, not failed", async () => {
  const tenant = { id: "t", credentials: {} };
  const oauthServer = { name: "oauth-svc", auth: { kind: "oauth" }, transport: { kind: "streamable-http", url: "http://x" } };
  const noneServer = { name: "none-svc", auth: { kind: "none" }, transport: { kind: "streamable-http", url: "http://x" } };
  assert.deepEqual(await checkServer({ server: oauthServer, tenant, clientsDir: "/x", compose: "/x" }), { name: "oauth-svc", status: "skipped", reason: "oauth" });
  assert.deepEqual(await checkServer({ server: noneServer, tenant, clientsDir: "/x", compose: "/x" }), { name: "none-svc", status: "skipped", reason: "none" });
});

test("checkServer: a header-auth server with no healthcheck is skipped, not silently passed", async () => {
  const tenant = { id: "t", credentials: { REF: "f.token" } };
  const server = { name: "no-hc", auth: { kind: "header", header: "Authorization", ref: "REF", scheme: "Bearer" }, transport: { kind: "streamable-http", url: "http://x" } };
  const result = await checkServer({ server, tenant, clientsDir: "/x", compose: "/x" });
  assert.deepEqual(result, { name: "no-hc", status: "skipped", reason: "no healthcheck" });
});

/** Every flag the schema declares, off: a flag added there is in these two specs without touching them. */
const allFeaturesOff = () => Object.fromEntries(FEATURE_KEYS.map((flag) => [flag, false]));

test("planFeatureChecks: every feature false reports a skipped line for each, pure, no docker or network", () => {
  const result = planFeatureChecks({ features: allFeaturesOff() });
  assert.ok(result.every((r) => r.status === "skipped" && r.reason === "feature disabled"));
  assert.deepEqual(result.map((r) => r.name).sort(), [...FEATURE_KEYS].sort());
});

test("planFeatureChecks: a feature the file never set has no line", () => {
  const { teams: _never, ...set } = allFeaturesOff();
  assert.equal(planFeatureChecks({ features: set }).some((r) => r.name === "teams"), false);
});

test("planFeatureChecks: an enabled feature produces no line", () => {
  const result = planFeatureChecks({ features: { ...allFeaturesOff(), escalation: true } });
  assert.deepEqual(result.map((r) => r.name).sort(), FEATURE_KEYS.filter((flag) => flag !== "escalation").sort());
});

test("planFeatureChecks: the skills loop needs only the model of its own service (models.services.skills), which doctor checks on the service itself", () => {
  const features = { escalation: true, browser: true, memory: true, inboxPush: true, budgetGuard: true, meilisearch: false, skills: true };
  assert.deepEqual(planFeatureChecks({ features }).filter((r) => r.name === "skills"), []);
});

const skillsTenant = { id: "t", features: { skills: true }, skills: { port: 8323 }, models: { services: { skills: { model: "claude/claude-sonnet-5" } } }, credentials: { SKILLS_API_KEY: "skills.token" }, voices: [{ id: "chat" }, { id: "acme" }] };
const healthyStatus = {
  repo: { dirty: false },
  learner: { model: "m" },
  agents: ["chat", "acme"],
  scope: { updated: [], unchanged: ["chat", "acme"], missing: [], error: null },
  libraries: { people: 1, skills: 2, broken: [] },
};
const statusOf = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => body });

test("checkSkills: passes only when the repo is clean, every voice has an agent and the learner runs", async () => {
  const run = (body, over = {}) => checkSkills(skillsTenant, { tokenFn: () => "tok\n", fetchFn: statusOf(body), ...over });
  assert.equal((await run(healthyStatus)).status, "pass");
  assert.match((await run({ ...healthyStatus, agents: ["chat"] })).reason, /acme/);
  assert.match((await run({ ...healthyStatus, learner: null })).reason, /learner is not running/);
  // A learner with no model (its entry left empty, no listed model able to do it) is not expected to run.
  assert.equal((await checkSkills({ ...skillsTenant, models: { services: { skills: {} } } }, { tokenFn: () => "tok\n", fetchFn: statusOf({ ...healthyStatus, learner: null }) })).status, "pass");
  assert.match((await run({ ...healthyStatus, scope: { ...healthyStatus.scope, missing: ["acme"] } })).reason, /the head holds no record for agent\(s\) acme/);
  assert.match((await run({ ...healthyStatus, scope: { ...healthyStatus.scope, error: "connect ECONNREFUSED" } })).reason, /scope write failed: connect ECONNREFUSED/);
  assert.match((await run({ ...healthyStatus, scope: null })).reason, /not written any agent scope yet/);
  assert.match((await run(healthyStatus, { fetchFn: statusOf({}, false) })).reason, /status answered 500/);
  assert.match((await run(healthyStatus, { fetchFn: async () => { throw new Error("ECONNREFUSED"); } })).reason, /unreachable: ECONNREFUSED/);
  assert.match((await run(healthyStatus, { tokenFn: () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } })).reason, /no SKILLS_API_KEY file/);
});

const oidcTenant = (auth = {}) => ({ id: "acme", domain: "vera.acme.example.com", auth: { kind: "oidc", provider: "google", allowedDomains: ["acme.example.com"], ...auth }, credentials: { OIDC_CLIENT_ID: "id.secret", OIDC_CLIENT_SECRET: "secret.secret", OPENID_SESSION_SECRET: "session.secret" } });
// The three credential files, 0600 plain values, in a clients directory of their own.
function oidcClientsDir(files = { "id.secret": "client-id", "secret.secret": "client-secret", "session.secret": "session-secret" }) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-oidc-"));
  mkdirSync(join(dir, "acme"));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, "acme", name), `${value}\n`, { mode: 0o600 });
  return dir;
}
const discovery = (doc) => async () => ({ ok: true, status: 200, json: async () => doc });

test("checkOpenIdConfig: skipped, not applicable for any auth.kind but oidc", async () => {
  const tenant = { auth: { kind: "email-only" } };
  const result = await checkOpenIdConfig(tenant, () => {
    throw new Error("must not fetch when auth.kind is not oidc");
  });
  assert.deepEqual(result, { name: "openid", status: "skipped", reason: "auth.kind is not oidc" });
});

test("checkOpenIdConfig: pass reports the provider's authorization_endpoint and the redirect address the OAuth client must list", async () => {
  const clientsDir = oidcClientsDir();
  try {
    const fetchFn = async (url) => {
      assert.equal(url, "https://accounts.google.com/.well-known/openid-configuration");
      return { ok: true, status: 200, json: async () => ({ issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth" }) };
    };
    const result = await checkOpenIdConfig(oidcTenant(), fetchFn, { clientsDir });
    assert.deepEqual(result, { name: "openid", status: "pass", reason: "https://accounts.google.com/o/oauth2/v2/auth; the OAuth client must list the redirect address https://vera.acme.example.com/oauth/openid/callback" });
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkOpenIdConfig: asks the issuer of the provider the tenant names, and fails when the provider's document names another", async () => {
  const clientsDir = oidcClientsDir();
  try {
    const tenant = oidcTenant({ provider: "generic", issuer: "https://idp.example.com/realms/acme/" });
    const asked = [];
    const result = await checkOpenIdConfig(tenant, async (url) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ issuer: "https://idp.example.com/realms/other", authorization_endpoint: "https://idp.example.com/auth" }) }; }, { clientsDir });
    assert.deepEqual(asked, ["https://idp.example.com/realms/acme/.well-known/openid-configuration"]);
    assert.equal(result.status, "fail");
    assert.match(result.reason, /names the issuer https:\/\/idp\.example\.com\/realms\/other, not https:\/\/idp\.example\.com\/realms\/acme/);
    const same = await checkOpenIdConfig(tenant, discovery({ issuer: "https://idp.example.com/realms/acme", authorization_endpoint: "https://idp.example.com/auth" }), { clientsDir });
    assert.equal(same.status, "pass", "a trailing slash is not a different issuer");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkOpenIdConfig: a credential that is missing or empty fails before any fetch, naming it, since the head then shows no button", async () => {
  const clientsDir = oidcClientsDir({ "id.secret": "client-id", "secret.secret": "  " });
  try {
    const result = await checkOpenIdConfig(oidcTenant(), () => { throw new Error("must not fetch"); }, { clientsDir });
    assert.equal(result.status, "fail");
    assert.match(result.reason, /OIDC_CLIENT_SECRET is empty/);
    assert.match(result.reason, /OPENID_SESSION_SECRET has no readable file \(ENOENT\)/);
    assert.doesNotMatch(result.reason, /OIDC_CLIENT_ID/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkOpenIdConfig: an OAuth client the installer left for Settings is a state to report, not a failed doctor", async () => {
  const clientsDir = oidcClientsDir({ "id.secret": "unset-add-it-in-settings", "secret.secret": "unset-add-it-in-settings", "session.secret": "session-secret" });
  try {
    const result = await checkOpenIdConfig(oidcTenant(), () => { throw new Error("must not fetch"); }, { clientsDir });
    assert.deepEqual(result, { name: "openid", status: "skipped", reason: "OIDC_CLIENT_ID and OIDC_CLIENT_SECRET not set yet: add them in Settings, where the OAuth client's redirect address is https://vera.acme.example.com/oauth/openid/callback" });
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkOpenIdConfig: offline (fetch throws) skips with one line rather than failing", async () => {
  const clientsDir = oidcClientsDir();
  try {
    const result = await checkOpenIdConfig(oidcTenant(), async () => { throw new Error("getaddrinfo ENOTFOUND accounts.google.com"); }, { clientsDir });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /openid-configuration unreachable/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkOpenIdConfig: a non-200 discovery response skips, naming the status", async () => {
  const clientsDir = oidcClientsDir();
  try {
    const result = await checkOpenIdConfig(oidcTenant(), async () => ({ ok: false, status: 503 }), { clientsDir });
    assert.deepEqual(result, { name: "openid", status: "skipped", reason: "discovery document answered 503" });
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("checkLocalAccounts: a password account left in the head fails the doctor, naming it; the sync account alone passes; an email installation is skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doctor-accounts-"));
  try {
    mkdirSync(join(dir, "acme"));
    writeFileSync(join(dir, "acme", "librechat-login"), "email: vera-sync@vera.acme.example.com\npass: p-sync\n");
    const head = (users) => async (url) => (url.endsWith("/api/auth/login") ? { ok: true, status: 200, json: async () => ({ token: FAKE_JWT }) } : { ok: true, status: 200, json: async () => ({ users, total: users.length }) });
    const sync = { email: "vera-sync@vera.acme.example.com", provider: "local" };
    const left = await checkLocalAccounts(oidcTenant(), { clientsDir: dir, fetchImpl: head([sync, { email: "ada@acme.example.com", provider: "local" }]) });
    assert.equal(left.status, "fail");
    assert.match(left.reason, /1 password account can still sign in to the head, past the provider: ada@acme\.example\.com/);
    assert.deepEqual(await checkLocalAccounts(oidcTenant(), { clientsDir: dir, fetchImpl: head([sync]) }), { name: "openid-accounts", status: "pass", reason: "no password account but the sync account" });
    assert.equal((await checkLocalAccounts({ auth: { kind: "email-only" } })).status, "skipped");
    const down = await checkLocalAccounts(oidcTenant(), { clientsDir: dir, fetchImpl: async () => { throw new Error("fetch failed"); } });
    assert.equal(down.status, "skipped");
    const refused = await checkLocalAccounts(oidcTenant(), { clientsDir: dir, fetchImpl: async () => ({ ok: false, status: 403 }) });
    assert.deepEqual([refused.status, refused.reason], ["fail", "login failed: 403"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- doctor: --offline -------------------------------------------------------------

test("runDoctor --offline: every live check reports skipped (offline), exit 0, even for a tenant on a domain and services that do not resolve on this box", async () => {
  const tenantDir = fixtureTenantDir({ meilisearch: true });
  try {
    const { report, exitCode } = await withEnvOverride({ VERA_TENANT_DIR: tenantDir }, () =>
      runDoctor({ repoRoot: "/nonexistent", tenant: "homebase", compose: "/nonexistent/compose.yml", offline: true }, () => {}),
    );
    assert.equal(exitCode, 0);
    assert.deepEqual(report.door, { name: "vera.homebase.example.com", status: "skipped", reason: "offline" });
    assert.ok(report.services.every((u) => u.status === "skipped" && u.reason === "offline"));
    assert.deepEqual(report.search, [{ name: "meilisearch", status: "skipped", reason: "offline" }]);
    // The gws row is gated by the server list, not a feature flag; this fixture
    // declares no oauth-user server, so offline doctor must carry no gws row at all.
    assert.deepEqual(report.gws, []);
    assert.deepEqual(report.openid, { name: "openid", status: "skipped", reason: "offline" });
    // The open-handoffs row is part of the report, not just an exported function.
    assert.deepEqual(report.handoffs, { name: "open-handoffs", status: "skipped", reason: "offline" });
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

// --- doctor: meilisearch's own real check, no MCP server of its own -

test("checkMeilisearch: pass when the compose healthcheck reports healthy", () => {
  const result = checkMeilisearch("/nonexistent", () => "healthy");
  assert.deepEqual(result, { name: "meilisearch", status: "pass" });
});

test("checkMeilisearch: fail, naming the health value, when compose reports anything else", () => {
  const result = checkMeilisearch("/nonexistent", () => "unhealthy");
  assert.equal(result.status, "fail");
  assert.match(result.reason, /unhealthy/);
});

test("checkMeilisearch: fail, naming that nothing is running, when compose finds no container", () => {
  const result = checkMeilisearch("/nonexistent", () => null);
  assert.deepEqual(result, { name: "meilisearch", status: "fail", reason: "container not running" });
});

// --- doctor: deploy.credentialRoot and the bedrock static-key guard --------------

function loadFixtureTenant() {
  const dir = fixtureTenantDir();
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bedrockFixtureTenant() {
  const tenant = loadFixtureTenant();
  return useBedrock(tenant);
}

test("checkNoStaticAwsKey: skipped for a tenant with no bedrock provider (a tenant with no model on a Bedrock account)", () => {
  const result = checkNoStaticAwsKey(loadFixtureTenant());
  assert.deepEqual(result, { name: "aws-static-key", status: "skipped", reason: "models.providers has no bedrock provider" });
});

test("checkNoStaticAwsKey: pass for a bedrock tenant with no AWS_ACCESS_KEY_ID anywhere", () => {
  const result = checkNoStaticAwsKey(bedrockFixtureTenant());
  assert.deepEqual(result, { name: "aws-static-key", status: "pass" });
});

test("checkNoStaticAwsKey: fail when tenant.credentials names AWS_ACCESS_KEY_ID", () => {
  const tenant = bedrockFixtureTenant();
  tenant.credentials = { ...tenant.credentials, AWS_ACCESS_KEY_ID: "aws-access-key-id.secret" };
  const result = checkNoStaticAwsKey(tenant);
  assert.equal(result.status, "fail");
  assert.match(result.reason, /AWS_ACCESS_KEY_ID/);
});

// --- doctor: the bedrock provider's own credential (LOR-1476) ---------------------------------------------------

/** A bedrock tenant whose provider names an `aws` credential, with its value (invented here) under a scratch clients directory and, when `ends` is given, the broker's credentials file under a scratch services' home. */
function bedrockCredentialSetup({ value, ends } = {}) {
  const tenant = bedrockFixtureTenant();
  tenant.models.providers[0].credential = "BEDROCK_AWS";
  tenant.credentials.BEDROCK_AWS = "bedrock-aws.secret";
  const clientsDir = mkdtempSync(join(tmpdir(), "doctor-bedrock-clients-"));
  mkdirSync(join(clientsDir, tenant.id), { recursive: true });
  const id = `AKIA${randomBytes(8).toString("hex").toUpperCase()}`;
  const secret = randomBytes(30).toString("base64");
  writeFileSync(join(clientsDir, tenant.id, "bedrock-aws.secret"), value ?? `accessKeyId=${id}\nsecretAccessKey=${secret}\nregion=eu-west-1\n`);
  const svcHome = mkdtempSync(join(tmpdir(), "doctor-bedrock-home-"));
  if (ends !== undefined) {
    const dir = join(svcHome, ".local", "state", "vera", tenant.id, "broker", "bedrock");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ Version: 1, AccessKeyId: "ASIAX", SecretAccessKey: "x", SessionToken: "y", Expiration: new Date(ends).toISOString() }));
  }
  return { tenant, clientsDir, svcHome, id, secret, done: () => { rmSync(clientsDir, { recursive: true, force: true }); rmSync(svcHome, { recursive: true, force: true }); } };
}

test("checkBedrockCredential: skipped with no credential on the provider (the instance role), with a reason that says which", () => {
  assert.equal(checkBedrockCredential(bedrockFixtureTenant(), { clientsDir: "/nonexistent" }).status, "skipped");
  assert.match(checkBedrockCredential(bedrockFixtureTenant(), { clientsDir: "/nonexistent" }).reason, /instance role/);
  assert.match(checkBedrockCredential(loadFixtureTenant(), { clientsDir: "/nonexistent" }).reason, /no bedrock provider/);
});

test("checkBedrockCredential: passes while the broker's file for the head has time left, and fails when it is missing, ended or has no Expiration", () => {
  const now = Date.parse("2026-12-20T10:00:00Z");
  const ok = bedrockCredentialSetup({ ends: now + 12 * 60_000 });
  const ended = bedrockCredentialSetup({ ends: now - 3 * 60_000 });
  const none = bedrockCredentialSetup();
  try {
    const pass = checkBedrockCredential(ok.tenant, { clientsDir: ok.clientsDir, svcHome: ok.svcHome, now: () => now });
    assert.equal(pass.status, "pass");
    assert.match(pass.reason, /end in 12 min/);
    assert.ok(!pass.reason.includes(ok.secret) && !pass.reason.includes(ok.id), "neither half of the key is in the row");
    assert.match(checkBedrockCredential(ended.tenant, { clientsDir: ended.clientsDir, svcHome: ended.svcHome, now: () => now }).reason, /ended 3 min ago/);
    mkdirSync(join(none.svcHome, "x"));
    const missing = checkBedrockCredential(none.tenant, { clientsDir: none.clientsDir, svcHome: none.svcHome, now: () => now });
    assert.equal(missing.status, "fail");
    assert.match(missing.reason, /secrets broker/);
    const dir = join(ok.svcHome, ".local", "state", "vera", ok.tenant.id, "broker", "bedrock");
    writeFileSync(join(dir, "credentials.json"), "{}");
    assert.match(checkBedrockCredential(ok.tenant, { clientsDir: ok.clientsDir, svcHome: ok.svcHome, now: () => now }).reason, /Expiration/);
  } finally {
    ok.done();
    ended.done();
    none.done();
  }
});

test("checkBedrockCredential: a value that is not an aws secret fails naming the field, never the value; offline it only checks the value", () => {
  const bad = bedrockCredentialSetup({ value: `accessKeyId=AKIA${randomBytes(8).toString("hex").toUpperCase()}\nsecretAccessKey=short\n` });
  const fine = bedrockCredentialSetup();
  try {
    const failed = checkBedrockCredential(bad.tenant, { clientsDir: bad.clientsDir, svcHome: bad.svcHome });
    assert.equal(failed.status, "fail");
    assert.match(failed.reason, /secretAccessKey is the IAM secret access key/);
    assert.ok(!failed.reason.includes("short"));
    const offline = checkBedrockCredential(fine.tenant, { clientsDir: fine.clientsDir, svcHome: fine.svcHome, offline: true });
    assert.equal(offline.status, "skipped");
    assert.match(offline.reason, /GetSessionToken/);
    assert.equal(checkBedrockCredential(fine.tenant, { clientsDir: fine.clientsDir, svcHome: join(fine.svcHome, "absent") }).status, "skipped", "a services' home that cannot be read from here is not a failure");
  } finally {
    bad.done();
    fine.done();
  }
});

test("checkNoStaticAwsKey: with a credential of its own, the profile is allowed and any key line or name is not", () => {
  const tenant = bedrockFixtureTenant();
  tenant.models.providers[0].credential = "BEDROCK_AWS";
  tenant.credentials.BEDROCK_AWS = "bedrock-aws.secret";
  assert.deepEqual(checkNoStaticAwsKey(tenant), { name: "aws-static-key", status: "pass" });
  for (const name of ["AWS_SESSION_TOKEN", "BEDROCK_AWS_SECRET_ACCESS_KEY", "AWS_PROFILE"]) {
    const named = bedrockFixtureTenant();
    named.credentials[name] = "x.secret";
    const result = checkNoStaticAwsKey(named);
    assert.equal(result.status, "fail", name);
    assert.match(result.reason, new RegExp(name));
  }
});

// --- doctor: the gws authorization server's own real check -------------------------

test("checkGws: pass when the compose healthcheck reports healthy, naming what the pass does not prove", () => {
  const result = checkGws("/nonexistent", () => "healthy");
  assert.equal(result.name, "gws");
  assert.equal(result.status, "pass");
  assert.match(result.reason, /isolation is docs\/develop\/servers\/gws\.md/);
});

test("checkGws: fail, naming the health value, when compose reports anything else", () => {
  const result = checkGws("/nonexistent", () => "starting");
  assert.equal(result.status, "fail");
  assert.match(result.reason, /"starting"/);
});

test("checkGws: fail, naming that nothing is running, when compose finds no container", () => {
  const result = checkGws("/nonexistent", () => null);
  assert.deepEqual(result, { name: "gws", status: "fail", reason: "container not running" });
});

// --- doctor: the subscription proxy (docs/operate/subscription-proxy.md) -------------------------

async function withFakeProxy({ credentials = [], status = 200 }, run) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { files: credentials } : { error: "nope" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(server.address().port, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function proxyKeyRoot(tenant, { key = "k".repeat(64) } = {}) {
  const clientsDir = mkdtempSync(join(tmpdir(), "doctor-proxy-"));
  if (key) {
    mkdirSync(join(clientsDir, tenant.id), { recursive: true });
    writeFileSync(join(clientsDir, tenant.id, "subscription-proxy-management.key"), `${key}\n`);
  }
  return clientsDir;
}

test("checkSubscriptionProxy: pass with zero accounts, reading the list with the management key, when nothing answers on the other interface", async () => {
  const tenant = loadFixtureTenant();
  const clientsDir = proxyKeyRoot(tenant);
  await withFakeProxy({}, async (port, seen) => {
    const probed = [];
    const result = await checkSubscriptionProxy(tenant, { compose: "x", clientsDir, port, psFn: () => ({ state: "running", health: "" }), address: "203.0.113.10", probeFn: async (address, p) => (probed.push([address, p]), false) });
    assert.equal(result.status, "pass");
    assert.match(result.reason, /0 account/);
    assert.deepEqual(probed, [["203.0.113.10", port]]);
    assert.equal(seen[0].auth, `Bearer ${"k".repeat(64)}`);
  });
});

test("checkSubscriptionProxy: fail when it answers on a non-loopback address, when the container is not running or unhealthy, when the key is missing, when the API refuses", async () => {
  const tenant = loadFixtureTenant();
  const clientsDir = proxyKeyRoot(tenant);
  await withFakeProxy({}, async (port) => {
    const base = { compose: "x", clientsDir, port, psFn: () => ({ state: "running", health: "healthy" }), address: "203.0.113.10", probeFn: async () => false };
    const open = await checkSubscriptionProxy(tenant, { ...base, probeFn: async () => true });
    assert.equal(open.status, "fail");
    assert.match(open.reason, new RegExp(`port ${port} answers on 203\\.0\\.113\\.10`));
    assert.match((await checkSubscriptionProxy(tenant, { ...base, psFn: () => null })).reason, /not running/);
    assert.match((await checkSubscriptionProxy(tenant, { ...base, psFn: () => ({ state: "exited", health: "" }) })).reason, /"exited"/);
    assert.match((await checkSubscriptionProxy(tenant, { ...base, psFn: () => ({ state: "running", health: "unhealthy" }) })).reason, /"unhealthy"/);
    assert.match((await checkSubscriptionProxy(tenant, { ...base, clientsDir: proxyKeyRoot(tenant, { key: null }) })).reason, /no management key/);
  });
  await withFakeProxy({ status: 401 }, async (port) => {
    const result = await checkSubscriptionProxy(tenant, { compose: "x", clientsDir, port, psFn: () => ({ state: "running", health: "" }), address: null });
    assert.equal(result.status, "fail");
  });
  const down = await checkSubscriptionProxy(tenant, { compose: "x", clientsDir, port: 1, psFn: () => ({ state: "running", health: "" }), address: null });
  assert.equal(down.status, "fail");
  assert.match(down.reason, /not reachable|unreachable/);
});

// --- up --dry-run: prints the sequence, touches nothing --------------------------------------

test("up --dry-run prints render, compose up -d (project dir and compose.env), the health wait, sync --write, and doctor", async () => {
  const tenantDir = fixtureTenantDir();
  const clientsDir = fixtureClientsDir();
  try {
    const lines = [];
    const { exitCode } = await withEnvOverride({ VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: clientsDir }, () =>
      runUp({ repoRoot: "/nonexistent", tenant: "homebase", compose: "/tmp/compose.yml", dryRun: true }, (line) => lines.push(line)),
    );
    assert.equal(exitCode, 0);
    const joined = lines.join("\n");
    assert.match(joined, /render all --tenant homebase --out .*homebase/);
    assert.match(joined, /docker compose -f \/tmp\/compose\.yml --project-directory .* --env-file .*compose\.env up -d/);
    assert.match(joined, /wait for .*\/health.*poll up to 60s/);
    assert.match(joined, /sync --write --tenant homebase/);
    assert.match(joined, /doctor --tenant homebase --compose \/tmp\/compose\.yml/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

// --- doctor: gates the escalation service cannot deliver to his phone ---

const healthReply = (body, ok = true, status = 200) => async () => ({ ok, status, json: async () => body });

test("checkEscalationGates: pass when the service reports no stuck gate", async () => {
  const result = await checkEscalationGates(loadFixtureTenant(), healthReply({ ok: true, stuckGates: [] }));
  assert.deepEqual(result, { name: "escalation-gates", status: "pass" });
});

test("checkEscalationGates: fail, naming the count and the reason, when a gate cannot be delivered", async () => {
  const stuck = [{ gate: "gate_a", since: "2026-09-29T16:42:39.000Z", error: "no device took the push (no subscriptions recorded)" }, { gate: "gate_b", since: "2026-09-29T16:50:00.000Z", error: "x" }];
  const result = await checkEscalationGates(loadFixtureTenant(), healthReply({ ok: true, stuckGates: stuck }));
  assert.equal(result.status, "fail");
  assert.match(result.reason, /2 gate\(s\) could not be delivered.*2026-09-29T16:42:39.*no subscriptions recorded/);
});

test("checkEscalationGates: fail when the service cannot be reached at all", async () => {
  const result = await checkEscalationGates(loadFixtureTenant(), async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.equal(result.status, "fail");
  assert.match(result.reason, /ECONNREFUSED/);
});

// compose bind-mounts whatever `VERA_SKILLS` names at /skills. A tenant with the
// feature gets its working copy; one without gets an empty directory in its own state dir, so the
// mount source always exists and the head has nothing to load.
test("composeEnvContent: VERA_SKILLS is the working copy with the feature on, an empty state-dir folder without", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push" };
  assert.match(composeEnvContent({ id: "acme", domain: "a.b", features: { skills: false } }, args), /^VERA_SKILLS=\/out\/skills-none$/m);
  assert.match(composeEnvContent({ id: "acme", domain: "a.b", features: { skills: true }, skills: { dir: "/srv/skills" } }, args), /^VERA_SKILLS=\/srv\/skills$/m);
});

test("composeEnvContent: on the compose profile the head mounts the directory the skills service writes, under the services' home", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push", stack: { lines: [], profiles: [], svcHome: "/srv/home" } };
  const tenant = { id: "acme", domain: "a.b", features: { skills: true }, skills: {}, deploy: {} };
  assert.match(composeEnvContent(tenant, args), /^VERA_SKILLS=\/srv\/home\/\.local\/share\/vera\/acme\/skills$/m);
});

test("render compose creates the skills mount source, so docker never creates it root-owned", async () => {
  const clientsDir = fixtureClientsDir();
  const tenantDir = fixtureTenantDir();
  const outDir = tempDir("cli-test-out-");
  try {
    await withEnvOverride({ VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: clientsDir }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outDir }, () => {}),
    );
    assert.ok(existsSync(join(outDir, "skills-none")));
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// compose bind-mounts whatever `VERA_ARTIFACTS` names, read-only, at /artifacts. A tenant
// with the feature gets the box's artifacts directory; one without gets an empty folder in its state dir.
test("composeEnvContent: VERA_ARTIFACTS is the box's artifacts directory with the feature on, an empty state-dir folder without", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push", artifacts: "/srv/artifacts" };
  assert.match(composeEnvContent({ id: "acme", domain: "a.b", features: { artifacts: false } }, args), /^VERA_ARTIFACTS=\/out\/artifacts-none$/m);
  assert.match(composeEnvContent({ id: "acme", domain: "a.b", features: { artifacts: true } }, args), /^VERA_ARTIFACTS=\/srv\/artifacts$/m);
});

// compose bind-mounts whatever `VERA_BEDROCK` names, read-only, at /run/vera/bedrock: the broker's own directory (under the services' home) when the bedrock provider names a credential, an empty state-dir folder otherwise.
test("composeEnvContent: VERA_BEDROCK is the broker's directory of the head's credentials with a bedrock credential, an empty state-dir folder without", () => {
  const args = { outDir: "/out", repoRoot: "/repo", image: "img:1", data: "/data", pushState: "/push", stack: { lines: [], profiles: [], svcHome: "/srv/vera/home" } };
  const bedrock = (credential) => ({ id: "acme", domain: "a.b", features: {}, models: { providers: [{ kind: "bedrock", ...(credential ? { credential } : {}) }] } });
  assert.match(composeEnvContent(bedrock("BEDROCK_AWS"), args), /^VERA_BEDROCK=\/srv\/vera\/home\/\.local\/state\/vera\/acme\/broker\/bedrock$/m);
  assert.match(composeEnvContent(bedrock(null), args), /^VERA_BEDROCK=\/out\/bedrock-none$/m);
  assert.match(composeEnvContent({ id: "acme", domain: "a.b", features: {} }, args), /^VERA_BEDROCK=\/out\/bedrock-none$/m);
});

test("render compose creates the artifacts mount source for a tenant with the feature on, and leaves the box's directory alone without", async () => {
  const clientsDir = fixtureClientsDir();
  const onDir = artifactsTenantDir();
  const offDir = fixtureTenantDir();
  const outOn = tempDir("cli-test-out-");
  const outOff = tempDir("cli-test-out-");
  const scratch = tempDir("cli-test-artifacts-");
  const artifacts = join(scratch, "root");
  try {
    await withEnvOverride({ VERA_TENANT_DIR: onDir, VERA_CLIENTS_DIR: clientsDir, VERA_ARTIFACTS_DIR: artifacts }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outOn }, () => {}),
    );
    assert.ok(existsSync(artifacts));
    assert.ok(readFileSync(join(outOn, "compose.env"), "utf8").split("\n").includes(`VERA_ARTIFACTS=${artifacts}`));
    rmSync(artifacts, { recursive: true });
    await withEnvOverride({ VERA_TENANT_DIR: offDir, VERA_CLIENTS_DIR: clientsDir, VERA_ARTIFACTS_DIR: artifacts }, () =>
      runRender({ repoRoot: "/nonexistent", tenant: "homebase", target: "compose", out: outOff }, () => {}),
    );
    assert.ok(!existsSync(artifacts));
    assert.ok(existsSync(join(outOff, "artifacts-none")));
    assert.ok(readFileSync(join(outOff, "compose.env"), "utf8").split("\n").includes(`VERA_ARTIFACTS=${join(outOff, "artifacts-none")}`));
  } finally {
    for (const dir of [clientsDir, onDir, offDir, outOn, outOff, scratch]) rmSync(dir, { recursive: true, force: true });
  }
});

// --- doctor: the watch server and the notifier and watcher services ------------------------------------

test("checkServer: the fixture's watch entry passes a real watch_list call with the right bearer and fails with another", async () => {
  const stateDir = tempDir("cli-test-watch-");
  const clientsDir = fixtureClientsDir();
  const access = { owns: () => true, stamp: () => ({}) };
  const engine = createEngine({ store: createWatchStore(join(stateDir, "watch.json")), fetchPage: async () => ({ url: "x", text: "x" }), alert: async () => {}, access });
  // The doctor's probe carries the key and no signed identity: the stand-in lets it through as the owner, to test the probe itself.
  const tools = createTools({ engine, authorize: () => ({ ok: true, caller: { userId: "u-owner", email: "owner@example.com", isOwner: true } }) });
  const mcp = serveMcp({ port: 0, token: "right-token", serverName: "watch", tools: tools.definitions, call: tools.call });
  await new Promise((resolve) => (mcp.listening ? resolve() : mcp.once("listening", resolve)));
  const tenant = loadTenant(fixtureTenantDir());
  const entry = tenant.servers.find((srv) => srv.name === "watch");
  const server = { ...entry, transport: { ...entry.transport, url: `http://127.0.0.1:${mcp.address().port}/mcp` } };
  try {
    writeFileSync(join(clientsDir, "homebase", "watch.token"), "right-token\n");
    const pass = await checkServer({ server, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(pass.status, "pass", pass.reason);
    writeFileSync(join(clientsDir, "homebase", "watch.token"), "other-token\n");
    const fail = await checkServer({ server, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(fail.status, "fail");
    // A healthcheck naming a tool the server does not have is a fail too, not a pass on `initialize`.
    writeFileSync(join(clientsDir, "homebase", "watch.token"), "right-token\n");
    const wrongTool = await checkServer({ server: { ...server, healthcheck: { tool: "watch_nope", args: {} } }, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(wrongTool.status, "fail");
  } finally {
    mcp.close();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("runDoctor reports the notifier and watch services for a tenant that enables them, and no notifier service once its flag is off", async () => {
  const names = async (features) => {
    const tenantDir = fixtureTenantDir(features);
    try {
      const { report } = await withEnvOverride({ VERA_TENANT_DIR: tenantDir }, () =>
        runDoctor({ repoRoot: "/nonexistent", tenant: "homebase", compose: "/nonexistent/compose.yml", offline: true }, () => {}),
      );
      return report;
    } finally {
      rmSync(tenantDir, { recursive: true, force: true });
    }
  };
  const on = await names({});
  assert.ok(on.services.some((u) => u.name === "vera-routine-notify"));
  assert.ok(on.services.some((u) => u.name === "vera-watch"));
  assert.ok(!on.features.some((f) => f.name === "routineNotify" || f.name === "watch"));
  assert.ok(on.servers.some((srv) => srv.name === "watch"));
  const off = await names({ routineNotify: false });
  assert.ok(!off.services.some((u) => u.name === "vera-routine-notify"));
  assert.ok(off.features.some((f) => f.name === "routineNotify" && f.status === "skipped"));
  assert.ok(off.services.some((u) => u.name === "vera-watch"));
});

/** The fixture with `features.artifacts` on, the `ARTIFACTS_API_KEY` credential and an `artifacts` server on `port`. */
function artifactsTenantDir(port = 8327) {
  const dir = fixtureTenantDir();
  const file = join(dir, "tenant.yaml");
  const entry = [
    "  - name: artifacts",
    "    transport:",
    "      kind: streamable-http",
    `      url: http://127.0.0.1:${port}/mcp`,
    "    auth:",
    "      kind: header",
    "      header: Authorization",
    "      ref: ARTIFACTS_API_KEY",
    "      scheme: Bearer",
    "    healthcheck:",
    "      tool: list_artifacts",
    "      args: {}",
    "    chatMenu: false",
    "    timeout: 60000",
    "    identity: sam",
    "    writeTools: [close_artifact]",
  ].join("\n");
  const yaml = readFileSync(file, "utf8")
    .replace(/^(\s*)artifacts:\s*false$/m, "$1artifacts: true")
    .replace(/^credentials:$/m, "credentials:\n  ARTIFACTS_API_KEY: artifacts.token")
    .replace(/^servers:$/m, `servers:\n${entry}`);
  writeFileSync(file, yaml);
  return dir;
}

// --- doctor: the pages server and its service ----------------------------------------

/** The fixture with `features.pages` on, the `PAGES_API_KEY` credential and a `pages` server on `port`. */
function pagesTenantDir(port = 8325) {
  const dir = fixtureTenantDir();
  const file = join(dir, "tenant.yaml");
  const entry = [
    "  - name: pages",
    "    transport:",
    "      kind: streamable-http",
    `      url: http://127.0.0.1:${port}/mcp`,
    "    auth:",
    "      kind: header",
    "      header: Authorization",
    "      ref: PAGES_API_KEY",
    "      scheme: Bearer",
    "    healthcheck:",
    "      tool: page_list",
    "      args: {}",
    "    chatMenu: false",
    "    timeout: 60000",
    "    identity: sam",
    "    writeTools: [page_create, page_edit, page_delete, page_restore]",
  ].join("\n");
  const yaml = readFileSync(file, "utf8")
    .replace(/^features:$/m, "features:\n  pages: true")
    .replace(/^credentials:$/m, "credentials:\n  PAGES_API_KEY: pages.token")
    .replace(/^servers:$/m, `servers:\n${entry}`);
  writeFileSync(file, yaml);
  return dir;
}

test("the tenant file refuses a request-only service on a port the activator or a backend uses, and two of them on one port", () => {
  assert.doesNotThrow(() => loadTenant(pagesTenantDir(8325)));
  for (const port of [8340, 8343, 8345]) assert.throws(() => loadTenant(pagesTenantDir(port)), new RegExp(`server "pages" is on port ${port}, which the activator and the request-only services' backends use \\(8340 to 8345\\)`), String(port));
  const dir = pagesTenantDir(8325);
  const file = join(dir, "tenant.yaml");
  const artifacts = ["  - name: artifacts", "    transport:", "      kind: streamable-http", "      url: http://127.0.0.1:8325/mcp", "    auth:", "      kind: header", "      header: Authorization", "      ref: ARTIFACTS_API_KEY", "      scheme: Bearer", "    healthcheck:", "      tool: list_artifacts", "      args: {}", "    chatMenu: false", "    timeout: 60000", "    identity: sam", "    writeTools: [close_artifact]"].join("\n");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^  artifacts: false$/m, "  artifacts: true").replace(/^credentials:$/m, "credentials:\n  ARTIFACTS_API_KEY: artifacts.token").replace(/^servers:$/m, `servers:\n${artifacts}`));
  assert.throws(() => loadTenant(dir), /servers "pages" and "artifacts" are both on port 8325|servers "artifacts" and "pages" are both on port 8325/);
});

test("checkServer: a pages entry passes a real page_list call with the right bearer and fails with another", async () => {
  const stateDir = tempDir("cli-test-pages-");
  const clientsDir = fixtureClientsDir();
  const access = { owns: () => true, stamp: () => ({}) };
  const pages = createPages({ store: createPageStore(join(stateDir, "pages.json")), access });
  const tools = createPagesTools({ pages, authorize: () => ({ ok: true, caller: { userId: "u-owner", email: "owner@example.com", isOwner: true } }) });
  const mcp = serveMcp({ port: 0, token: "right-token", serverName: "pages", tools: tools.definitions, call: tools.call });
  await new Promise((resolve) => (mcp.listening ? resolve() : mcp.once("listening", resolve)));
  const tenantDir = pagesTenantDir(mcp.address().port);
  try {
    const tenant = loadTenant(tenantDir);
    const server = tenant.servers.find((srv) => srv.name === "pages");
    writeFileSync(join(clientsDir, "homebase", "pages.token"), "right-token\n");
    const pass = await checkServer({ server, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(pass.status, "pass", pass.reason);
    writeFileSync(join(clientsDir, "homebase", "pages.token"), "other-token\n");
    const fail = await checkServer({ server, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(fail.status, "fail");
  } finally {
    mcp.close();
    for (const dir of [stateDir, clientsDir, tenantDir]) rmSync(dir, { recursive: true, force: true });
  }
});

test("runDoctor reports the pages service and server row only for a tenant that enables pages, and a skipped feature line otherwise", async () => {
  const run = async (tenantDir) => {
    try {
      const { report } = await withEnvOverride({ VERA_TENANT_DIR: tenantDir }, () =>
        runDoctor({ repoRoot: "/nonexistent", tenant: "homebase", compose: "/nonexistent/compose.yml", offline: true }, () => {}),
      );
      return report;
    } finally {
      rmSync(tenantDir, { recursive: true, force: true });
    }
  };
  const on = await run(pagesTenantDir());
  assert.ok(on.services.some((u) => u.name === "vera-pages"));
  assert.ok(on.servers.some((srv) => srv.name === "pages"));
  assert.ok(!on.features.some((f) => f.name === "pages"));
  const off = await run(fixtureTenantDir());
  assert.ok(!off.services.some((u) => u.name === "vera-pages"));
  assert.ok(!off.servers.some((srv) => srv.name === "pages"));
  assert.ok(off.features.some((f) => f.name === "pages" && f.status === "skipped"));
});

test("checkOpenIdConfig: for Entra, fails when the provider refuses the client secret, and only then", async () => {
  const clientsDir = oidcClientsDir();
  try {
    const tenant = oidcTenant({ provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555" });
    const issuer = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
    const ask = (token) => checkOpenIdConfig(tenant, async (url) => (String(url).endsWith("/token") ? token : { ok: true, status: 200, json: async () => ({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }) }), { clientsDir });
    const refused = await ask({ ok: false, status: 401, json: async () => ({ error: "invalid_client" }) });
    assert.equal(refused.status, "fail");
    assert.match(refused.reason, /refuses the client secret/);
    assert.equal((await ask({ ok: true, status: 200, json: async () => ({}) })).status, "pass");
    assert.equal((await ask({ ok: false, status: 400, json: async () => ({ error: "invalid_scope" }) })).status, "pass");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});
