// The parts of `lib/ci-boot.mjs` that decide whether the boot job means anything,
// testable without a daemon. What the file as a whole proves end to end (a real render, a real
// overlay build, a real container answering seven surfaces) is in the job's own log, not here;
// what earns its place in the unit suite is the assertion logic the job gates on: the surface
// checks that fire on the stale artifact they exist to catch, the compose merge expressed with
// the exact tags compose needs (`!reset`/`!override` are load-bearing, and a future compose
// that stops honouring them has to fail HERE, not in someone's PR), the substitution set, and
// the negative-control template edit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadTenant } from "../src/tenant/tenant.mjs";
import { HEAD_PORT } from "../src/install/update/head-switch.mjs";
import { composeProfileLines } from "../src/install/render-compose.mjs";
import { serviceValues } from "../src/install/service-spec.mjs";
import { composeEnvContent } from "../src/cli/lib/render.mjs";
import {
  BOOTED_SERVICES,
  BootFailure,
  REPO_ROOT,
  assertBaseMatchesSource,
  assertOverlayApplied,
  assertProfilesResolve,
  composeProfilesOf,
  composeWhere,
  writeStandInCredentialFiles,
  readForkSourceTree,
  assertServedArtifact,
  composeOverlayYaml,
  findFreePort,
  materializeTenantDir,
  parseArgs,
  patchEnv,
  patchLibrechatYaml,
  renderTemplateWithoutLine,
  surfacePlan,
} from "./ci-boot.mjs";

// A double with only the fields `surfacePlan` reads: the plan's shape must not depend on a
// full tenant loading, and this is the same object-literal style the other render tests here
// use.
const tenantDouble = {
  brand: { pwa: { name: "Ivy" } },
  locale: { default: "it", supported: ["it"] },
  legal: { privacy: "legal/privacy.md", terms: "legal/terms.md" },
};

function runSurface(tenant, path, body) {
  const surface = surfacePlan(tenant).find((entry) => entry.path === path);
  assert.ok(surface, `no surface planned for ${path}`);
  surface.expect({ status: 200, body });
}

// --- the surface plan ---------------------------------------------------------------------

test("every surface the issue names is planned, with the legal URLs derived the same way the interface derives them", () => {
  const paths = surfacePlan(tenantDouble).map((s) => s.path);
  assert.deepEqual(paths, [
    "/health",
    "/",
    "/login",
    "/manifest.webmanifest",
    "/legal/privacy.html",
    "/legal/terms.html",
    "/api/config",
  ]);
  // The `.md` -> `.html` swap is `render-legal.mjs`'s `legalPage`, the one `render-librechat.mjs`
  // takes the interface's URLs from; a URL pointing at the markdown source would 404 or fall
  // through to the shell.
});

test("a policy given in two languages plans the page the link names and each language's page", () => {
  const bilingual = {
    ...tenantDouble,
    locale: { default: "it", supported: ["it", "en"] },
    legal: {
      privacy: { it: "legal/it/privacy.md", en: "legal/en/privacy.md" },
      terms: { it: "legal/it/terms.md", en: "legal/en/terms.md" },
    },
  };
  assert.deepEqual(surfacePlan(bilingual).map((s) => s.path), [
    "/health",
    "/",
    "/login",
    "/manifest.webmanifest",
    "/legal/privacy.html",
    "/legal/it/privacy.html",
    "/legal/en/privacy.html",
    "/legal/terms.html",
    "/legal/it/terms.html",
    "/legal/en/terms.html",
    "/api/config",
  ]);
});

test("a 200 whose body still says LibreChat fails every stamped surface, which is what makes the SPA fallback prove anything", () => {
  // The fork's built index.html ships <title>LibreChat</title> (measured in the base image),
  // the overlay's patch-index step rewrites it to the tenant's name, and the SPA fallback
  // answers 200 with the shell for ANY unknown path. So the title is the assertion that the
  // stamp reached the bytes the client received, not just the bytes on disk.
  assert.throws(() => runSurface(tenantDouble, "/login", "<!doctype html><title>LibreChat</title>"), BootFailure);
  assert.throws(
    () => runSurface(tenantDouble, "/", "<!doctype html><title>LibreChat</title>"),
    /the index.html stamp never reached this response/,
  );
  // A response with the right title but no doctype is not the stamped shell either.
  assert.throws(() => runSurface(tenantDouble, "/login", "<title>Ivy</title>"), /not an HTML document/);
  runSurface(tenantDouble, "/login", "<!doctype html><title>Ivy</title>");
});

test("the manifest must parse and carry the tenant's name; a legal page must be a rendered document, not the shell", () => {
  assert.throws(() => runSurface(tenantDouble, "/manifest.webmanifest", '{"name":"LibreChat"}'), /manifest name is "LibreChat"/);
  assert.throws(() => runSurface(tenantDouble, "/manifest.webmanifest", "not json"), /is not JSON/);
  runSurface(tenantDouble, "/manifest.webmanifest", '{"name":"Ivy"}');
  // The index.html shell has a <title> and no <h1>: a legal path falling through to the SPA
  // (the COPY never shipped build/legal/) answers 200 and must not read as a legal page.
  assert.throws(() => runSurface(tenantDouble, "/legal/privacy.html", "<!doctype html><title>Ivy</title>"), /no <h1>/);
  runSurface(tenantDouble, "/legal/privacy.html", "<!doctype html><h1>Privacy</h1>");
  assert.throws(() => runSurface(tenantDouble, "/api/config", '{"appTitle":"LibreChat"}'), /appTitle is "LibreChat"/);
  runSurface(tenantDouble, "/api/config", '{"appTitle":"Ivy"}');
});

// --- the base image is built from the fork source this checkout holds -----------------------------

const SOURCE = "9696c24b849b021c3b1db07e008f4a53f5b0ff51";

test("a base built from an older apps/librechat tree than the checkout's fails the boot", () => {
  assert.throws(
    () => assertBaseMatchesSource({ base: "vera-librechat:src-aaaaaaaaaaaa", revision: "aaaaaaaaaaaa".padEnd(40, "0"), source: SOURCE }),
    /built from the apps\/librechat tree aaaaaaaaaaaa but this checkout holds 9696c24b849b/,
  );
});

test("a base with no revision label fails instead of being trusted", () => {
  assert.throws(() => assertBaseMatchesSource({ base: "vera-librechat:tenant", revision: "", source: SOURCE }), /no org\.opencontainers\.image\.revision label/);
});

test("a base built from exactly this tree passes", () => {
  assert.deepEqual(assertBaseMatchesSource({ base: "b", revision: SOURCE, source: SOURCE }), { revision: SOURCE });
});

test("the source is the tree hash of apps/librechat at HEAD, read from git, not from a build", () => {
  assert.match(readForkSourceTree(), /^[0-9a-f]{40}$/);
});

// --- the served-version comparison ----------------------------------------------------------

const build = { localTag: "vera-librechat:ci-boot-x-1", imageId: "sha256:aaa", builtAt: Date.parse("2026-09-22T00:00:00Z") };

test("a container whose image is not the one this run built fails the stale-artifact check", () => {
  // The recycled-image case: the tag exists, the container runs different bytes.
  assert.throws(
    () => assertServedArtifact({ containerRef: "vera-librechat:tenant", containerImageId: "sha256:zzz", containerStartedAt: "2026-09-22T00:01:00Z", build }),
    /a stale artifact is being served/,
  );
});

test("a container running the right image but started before the build finished fails it too", () => {
  // The recycled-CONTAINER case, which the image check alone cannot see: the image is correct
  // because this run built it, but what answers the surfaces started yesterday and never got
  // the new bytes. (compose's `--wait` cannot catch this: a healthy old container is healthy.)
  assert.throws(
    () => assertServedArtifact({ containerRef: build.localTag, containerImageId: build.imageId, containerStartedAt: "2026-09-21T23:59:00Z", build }),
    /before this run's build finished/,
  );
  const ok = assertServedArtifact({ containerRef: build.localTag, containerImageId: build.imageId, containerStartedAt: "2026-09-22T00:00:05Z", build });
  assert.equal(ok.containerRef, build.localTag);
});

// --- the compose overlay --------------------------------------------------------------------

test("the overlay is written in the tags compose's merge actually honours, not in YAML that parses quietly into a no-op", () => {
  // `network_mode: null` does NOT clear the base's `host`, and a bare second `ports:` list
  // MERGES instead of replacing (both measured with `docker compose config`, 2026-09-22); the
  // tags below are the difference between a working substitution and a green lie.
  const text = composeOverlayYaml({
    project: "ci416-acme-abc",
    apiPort: 3091,
    stamp: { commit: "vera-librechat:t.1", branch: "ci-boot-abc", date: "2026-09-22T00:00:00Z", mongoUri: "mongodb://mongodb:27017/LibreChat", meiliUrl: "http://meilisearch:7700" },
  });
  // The container side of the mapping is the port the installation puts the head on (3081, behind
  // the head-switch that owns 3080), not the devbox's 3080.
  assert.match(text, /^ {4}network_mode: !reset null$/m);
  assert.match(text, /^ {4}ports: !override \[\]$/m);
  assert.match(text, /^ {4}networks: !override$/m);
  assert.match(text, /^ {4}container_name: ci416-acme-abc-api$/m);
  assert.match(text, new RegExp(`"127\\.0\\.0\\.1:3091:${HEAD_PORT}"`));
  assert.match(text, /^ {6}- BUILD_COMMIT=vera-librechat:t\.1$/m);
});

// A trimmed model of `docker compose config`'s resolved output: just the keys
// `assertOverlayApplied` reads, merged one service level deeper than the fixture so a test
// overriding `api.environment` keeps the rest of `api` intact (same shape as compose itself).
function resolvedFixture(overrides = {}) {
  const services = {
    api: {
      ports: [{ host_ip: "127.0.0.1", published: "3091", target: HEAD_PORT }],
      environment: {
        PORT: String(HEAD_PORT),
        MONGO_URI: "mongodb://mongodb:27017/LibreChat",
        MEILI_HOST: "http://meilisearch:7700",
        BUILD_COMMIT: "vera-librechat:t.1",
      },
    },
    mongodb: { ports: [] },
    meilisearch: { networks: { default: {} }, profiles: ["meilisearch"] },
  };
  for (const [service, patch] of Object.entries(overrides.services ?? {})) {
    services[service] = { ...services[service], ...patch };
  }
  return { name: "ci416-acme-abc", services };
}

const overlayCheck = { apiPort: 3091, project: "ci416-acme-abc", mongoUri: "mongodb://mongodb:27017/LibreChat", meiliUrl: "http://meilisearch:7700" };

test("assertOverlayApplied catches each substitution silently failing", () => {
  assertOverlayApplied(resolvedFixture(), overlayCheck);
  // network_mode surviving a dead !reset, in either shape compose can report it.
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { api: { network_mode: "host" } } }), overlayCheck), /did not clear api.network_mode/);
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { api: { network_mode: "null" } } }), overlayCheck), /did not clear api.network_mode/);
  // The published port missing: with host networking retained, compose publishes nothing useful.
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { api: { ports: [] } } }), overlayCheck), new RegExp(`publishes no 127\\.0\\.0\\.1:3091->${HEAD_PORT}`));
  // The head's port variable not reaching compose.yml: api would listen on 3080 while the overlay
  // publishes the installation's port, and the boot would only say "no answer" after three minutes.
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { api: { environment: { PORT: "3080", MONGO_URI: overlayCheck.mongoUri, MEILI_HOST: overlayCheck.meiliUrl, BUILD_COMMIT: "x" } } } }), overlayCheck), /listens on PORT "3080"/);
  // Mongo's live port coming back because `!override []` stopped being honoured: the live-stack
  // collision this exists to prevent.
  assert.throws(
    () => assertOverlayApplied(resolvedFixture({ services: { mongodb: { ports: [{ published: "27018" }] } } }), overlayCheck),
    /mongodb still publishes 27018/,
  );
  // Meilisearch still only on the internal network: the default attachment is what makes it
  // resolvable from api by service name at all.
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { meilisearch: { networks: { "search-internal": {} } } } }), overlayCheck), /not on the project's default network/);
  assert.throws(() => assertOverlayApplied(resolvedFixture({ services: { meilisearch: { profiles: [] } } }), overlayCheck), /lost its profile/);
  // A merge that dropped one environment entry: the addresses are checked first, so the
  // BUILD_COMMIT case carries the other two and loses only its own.
  assert.throws(
    () => assertOverlayApplied(resolvedFixture({ services: { api: { environment: { MONGO_URI: "mongodb://127.0.0.1:27018/LibreChat", MEILI_HOST: overlayCheck.meiliUrl, BUILD_COMMIT: "vera-librechat:t.1" } } } }), overlayCheck),
    /MONGO_URI is/,
  );
  assert.throws(
    () => assertOverlayApplied(resolvedFixture({ services: { api: { environment: { MONGO_URI: overlayCheck.mongoUri, MEILI_HOST: overlayCheck.meiliUrl } } } }), overlayCheck),
    /BUILD_COMMIT did not survive/,
  );
});

// --- the env substitution set -----------------------------------------------------------------

const baseEnvText = [
  "HOST=127.0.0.1",
  "PORT=3080",
  "DOMAIN_CLIENT=https://vera.acme.example.com",
  "DOMAIN_SERVER=https://vera.acme.example.com",
  "APP_TITLE=Ivy",
  "ALLOW_EMAIL_LOGIN=false",
  "SEARCH=false",
  "MEILI_NO_ANALYTICS=true",
  "",
].join("\n");

test("patchEnv rewrites every address the real deployment cannot keep in CI", () => {
  const out = patchEnv(baseEnvText, { origin: "http://127.0.0.1:3091", mongoUri: "mongodb://mongodb:27017/LibreChat", meiliUrl: "http://meilisearch:7700" });
  assert.match(out, /^HOST=0\.0\.0\.0$/m);
  assert.match(out, /^DOMAIN_CLIENT=http:\/\/127\.0\.0\.1:3091$/m);
  assert.match(out, /^DOMAIN_SERVER=http:\/\/127\.0\.0\.1:3091$/m);
  assert.match(out, /^ALLOW_EMAIL_LOGIN=true$/m);
  assert.match(out, /^SEARCH=true$/m);
  assert.match(out, /^MONGO_URI=mongodb:\/\/mongodb:27017\/LibreChat$/m);
  assert.match(out, /^MEILI_HOST=http:\/\/meilisearch:7700$/m);
  // Substitutions only: the tenant's own values survive untouched, which is the difference
  // between this function and a second env template.
  assert.match(out, /^APP_TITLE=Ivy$/m);
  assert.match(out, /^PORT=3080$/m);
});

test("patchEnv leaves the tenant's own sign-in alone when the run is about it", () => {
  const out = patchEnv(baseEnvText, { origin: "http://127.0.0.1:3091", mongoUri: "mongodb://mongodb:27017/LibreChat", meiliUrl: "http://meilisearch:7700", keepAuth: true });
  assert.match(out, /^ALLOW_EMAIL_LOGIN=false$/m);
  assert.match(out, /^HOST=0\.0\.0\.0$/m, "the addresses are still the run's");
});

test("patchLibrechatYaml drops the servers a throwaway cannot run and repoints the legal URLs", () => {
  const rendered = [
    "mcpServers:",
    "  hindsight:",
    "    url: http://127.0.0.1:8888/mcp/",
    "  browser:",
    "    command: node",
    "interface:",
    "  privacyPolicy:",
    "    externalUrl: https://vera.acme.example.com/legal/privacy.html",
    "  termsOfService:",
    "    externalUrl: https://vera.acme.example.com/legal/terms.html",
    "",
  ].join("\n");
  const parsed = parseYaml(patchLibrechatYaml(rendered, { origin: "http://127.0.0.1:3091" }));
  assert.deepEqual(parsed.mcpServers, {});
  // The same-origin rewrite swaps scheme+host only; the path the tenant decided stays.
  assert.equal(parsed.interface.privacyPolicy.externalUrl, "http://127.0.0.1:3091/legal/privacy.html");
  assert.equal(parsed.interface.termsOfService.externalUrl, "http://127.0.0.1:3091/legal/terms.html");
});

test("patchLibrechatYaml keeps the mounted servers when the eval tier asks, and still repoints the legal URLs", () => {
  const rendered = ["mcpServers:", "  double:", "    url: http://127.0.0.1:4410/mcp", "interface:", "  privacyPolicy:", "    externalUrl: https://double.invalid/legal/privacy.html", ""].join("\n");
  const parsed = parseYaml(patchLibrechatYaml(rendered, { origin: "http://127.0.0.1:3093", keepServers: true }));
  assert.deepEqual(parsed.mcpServers, { double: { url: "http://127.0.0.1:4410/mcp" } });
  assert.equal(parsed.interface.privacyPolicy.externalUrl, "http://127.0.0.1:3093/legal/privacy.html");
});

// --- the negative control -----------------------------------------------------------------------

test("renderTemplateWithoutLine removes exactly the APP_TITLE line from the shipped template", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-boot-template-"));
  try {
    const templatePath = join(REPO_ROOT, "deploy", "compose", "librechat.env.tmpl");
    const original = readFileSync(templatePath, "utf8").split("\n");
    const broken = join(dir, "broken.tmpl");
    const line = renderTemplateWithoutLine({ templatePath, outPath: broken, prefix: "APP_TITLE=" });
    const after = readFileSync(broken, "utf8").split("\n");
    assert.equal(after.length, original.length - 1);
    assert.ok(!after.some((text) => text.startsWith("APP_TITLE=")), "the line came back");
    assert.equal(original[line - 1].split("=")[0], "APP_TITLE");
    // A second pass finds nothing: the control cannot silently succeed against already-broken
    // input.
    assert.throws(() => renderTemplateWithoutLine({ templatePath: broken, outPath: join(dir, "x.tmpl"), prefix: "APP_TITLE=" }), /has no line starting with/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the fixture, materialised ---------------------------------------------------------------------

test("materializeTenantDir turns each fixture into a compose tenant that loads, with only the meilisearch substitution", () => {
  for (const id of ["acme", "homebase"]) {
    const dir = mkdtempSync(join(tmpdir(), `ci-boot-tenant-${id}-`));
    const tenantDir = join(dir, "tenant");
    try {
      const shape = materializeTenantDir({ fixturePath: join(REPO_ROOT, "src", "tenant", `tenant.${id}.fixture.yaml`), tenantDir });
      // The features are the fixture's own: a leg boots the shape the installation runs.
      assert.equal(shape.features.meilisearch, true);
      // loadTenant re-reads what was written: the throwaway directory is a real tenant the same
      // loader the CLI uses accepts.
      const tenant = loadTenant(tenantDir);
      assert.equal(tenant.id, id);
      // Every file the renderers read relative to the tenant directory exists now. A missing one
      // is a boot that dies in `renderLegal`, and this is the cheap proof it will not.
      for (const rel of ["tenant.yaml", "legal/privacy.md", "legal/terms.md", "prompts/memory.md", "prompts/surfaces.md"]) {
        assert.ok(existsSync(join(tenantDir, rel)), rel);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the homebase materialisation keeps its logo avatars working by placing a placeholder svg at each named relative path", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-boot-homebase-"));
  try {
    const shape = materializeTenantDir({
      fixturePath: join(REPO_ROOT, "src", "tenant", "tenant.homebase.fixture.yaml"),
      tenantDir: dir,
    });
    const logoVoices = shape.voices.filter((voice) => voice.avatar?.kind === "logo");
    assert.ok(logoVoices.length >= 1, "the fixture is expected to carry at least one logo avatar");
    for (const voice of logoVoices) {
      // `render-avatars.mjs`'s `parseViewBox` reads exactly this attribute off exactly this
      // path; the placeholder satisfying it is what keeps the `logo` branch of the generator
      // running in CI without a tenant's real marks.
      assert.match(readFileSync(join(dir, voice.avatar.logo), "utf8"), /viewBox="0 0 24 24"/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the compose installation's render ---------------------------------------------------------------

test("composeProfilesOf reads the profiles the render turned on, and says none when it turned none on", () => {
  assert.deepEqual(composeProfilesOf("A=1\nCOMPOSE_PROFILES=meilisearch,dispatch,proxy\nB=2\n"), ["meilisearch", "dispatch", "proxy"]);
  assert.deepEqual(composeProfilesOf("A=1\n"), []);
});

test("assertProfilesResolve names a profile the render turned on that no service of compose.yml carries", () => {
  const resolved = { services: { api: {}, dispatch: { profiles: ["dispatch"] }, proxy: { profiles: ["proxy"] } } };
  assertProfilesResolve(resolved, ["dispatch", "proxy"]);
  assertProfilesResolve(resolved, []);
  assert.throws(() => assertProfilesResolve(resolved, ["dispatch", "memory-gate", "watch"]), /memory-gate, watch, which no service/);
});

test("the services a boot starts are the three the overlay substitutes for, so no other service of the project is ever started", () => {
  assert.deepEqual([...BOOTED_SERVICES].sort(), ["api", "meilisearch", "mongodb"]);
});

test("the boot's own render turns on every profile the fixture's services need, and every one of them is a profile of the real compose.yml", () => {
  // The same chain `runBootCheckInner` runs, minus docker: stand-in credentials, the installation's
  // `compose.env` lines, and the profiles in it, checked against the profiles `deploy/compose/compose.yml`
  // declares (the file's own text, so a profile a service lost fails here before it fails a boot).
  const declared = new Set([...readFileSync(join(REPO_ROOT, "deploy", "compose", "compose.yml"), "utf8").matchAll(/^ {4}profiles:\s*\[([^\]]*)\]/gm)].flatMap((m) => m[1].split(",").map((name) => name.trim())));
  for (const match of readFileSync(join(REPO_ROOT, "deploy", "compose", "compose.yml"), "utf8").matchAll(/^ {4}profiles:\n((?: {6}- .+\n)+)/gm)) {
    for (const line of match[1].trim().split("\n")) declared.add(line.replace(/^\s*- /, "").trim());
  }
  const expectations = { homebase: ["escalation", "browser-broker", "memory-gate", "hindsight", "proxy", "head-switch"], acme: ["proxy", "head-switch", "websearch"] };
  for (const [id, expected] of Object.entries(expectations)) {
    const dir = mkdtempSync(join(tmpdir(), `ci-boot-compose-${id}-`));
    try {
      const tenantDir = join(dir, "tenant");
      materializeTenantDir({ fixturePath: join(REPO_ROOT, "src", "tenant", `tenant.${id}.fixture.yaml`), tenantDir });
      const tenant = loadTenant(tenantDir);
      const { env, ...where } = composeWhere({ runDir: dir, tenantDir });
      writeStandInCredentialFiles(where.clientsDir, tenant);
      const stack = composeProfileLines(tenant, { ...where, env, values: serviceValues(tenant, where), outDir: join(dir, "state"), data: join(dir, "data") });
      const text = composeEnvContent(tenant, { outDir: join(dir, "state"), repoRoot: REPO_ROOT, image: "x:y", data: join(dir, "data"), pushState: join(dir, "data", "push"), stack });
      const profiles = composeProfilesOf(text);
      for (const profile of expected) assert.ok(profiles.includes(profile), `${id}: ${profile} is not turned on (${profiles.join(", ")})`);
      assert.ok(text.includes(`VERA_HEAD_PORT=${HEAD_PORT}`), `${id}: the head's port is not in compose.env`);
      for (const profile of profiles) assert.ok(declared.has(profile), `${id}: compose.env turns on ${profile}, which deploy/compose/compose.yml does not declare`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("stand-in credentials are written where the installation's render resolves each one, as private files, and nothing is read from the process's own environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-boot-creds-"));
  try {
    const tenantDir = join(dir, "tenant");
    materializeTenantDir({ fixturePath: join(REPO_ROOT, "src", "tenant", "tenant.homebase.fixture.yaml"), tenantDir });
    const tenant = loadTenant(tenantDir);
    const { env, ...where } = composeWhere({ runDir: dir, tenantDir });
    assert.deepEqual(Object.keys(env), ["VERA_ROOT"]);
    assert.ok(env.VERA_ROOT.startsWith(dir), "the installation root is inside the run directory");
    assert.equal(where.home, join(env.VERA_ROOT, "admin"));
    writeStandInCredentialFiles(where.clientsDir, tenant);
    const file = join(where.clientsDir, tenant.id, tenant.credentials.HINDSIGHT_API_KEY);
    assert.ok(readFileSync(file, "utf8").trim().length >= 16);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- arguments and defaults ------------------------------------------------------------------------

test("parseArgs knows the boot's flags and rejects the rest", () => {
  assert.deepEqual(parseArgs(["--tenant", "acme"]), { tenant: "acme", base: undefined, apiPort: undefined, break: undefined, keep: false });
  assert.equal(parseArgs(["--tenant", "acme", "--api-port", "3091"]).apiPort, 3091);
  assert.equal(parseArgs(["--tenant", "acme", "--break", "render"]).break, "render");
  assert.equal(parseArgs(["--tenant", "acme", "--keep"]).keep, true);
  assert.throws(() => parseArgs([]), /--tenant is required/);
  assert.throws(() => parseArgs(["--tenant", "acme", "--break", "image"]), /--break accepts "render"/);
  // The host profiles are gone from the schema, and from the flags with them.
  assert.throws(() => parseArgs(["--tenant", "acme", "--profile", "compose"]), /unknown argument "--profile"/);
  assert.throws(() => parseArgs(["--tenant", "acme", "--api-port", "http"]), /must be a port number/);
  assert.throws(() => parseArgs(["--tenant", "acme", "--push"]), /unknown argument/);
});

test("findFreePort hands out a loopback port nothing holds, a different one each time it is asked while the first is held", async () => {
  // Legs boot on ports the kernel picks, so none can land on a port the box's own live stack
  // serves; `assertPortIsFree` still guards a pinned `--api-port`.
  const { createServer } = await import("node:net");
  const first = await findFreePort();
  assert.ok(Number.isInteger(first) && first >= 1024 && first <= 65535);
  const holder = createServer();
  await new Promise((resolve) => holder.listen(first, "127.0.0.1", resolve));
  try {
    assert.notEqual(await findFreePort(), first);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});
