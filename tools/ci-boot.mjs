#!/usr/bin/env node
// `node tools/ci-boot.mjs --tenant <id> [--base <image>] [--api-port <n>]
// [--break render] [--keep]`: the body of the CI job
// `production image boots and serves`, on the one way Vera runs, the compose installation.
// The problem the job answers is real even though its citation was not: the request credited an
// "AGENTS.md CI rule" about a second job booting the artifact, and no such sentence existed
// in AGENTS.md before this change (the file names the job now). What does exist is the
// incident `docs/develop/overlay.md` records: `index.html.gz` inside the image running on the live
// box still decoded to the upstream `<title>LibreChat</title>` after the overlay stamp had
// rewritten the plain file beside it (measured 2026-09-18 by decoding both out of the running
// container). That is exactly a stale build being served behind a green health check, and no
// unit test can see it. So the cheap gate (`.github/workflows/ci.yml`'s `check` job) stays
// what it is, and this boots the artifact that ships and requests every real surface: the
// same renderers `veractl render all` runs against the tenant fixture (the head's files and
// the compose installation's own: its `compose.env`, the services' credential copies, the
// Caddyfile), the overlay brand stamp onto a real base image, a throwaway compose project with
// an ephemeral Mongo and Meilisearch, `/health`, then `/`, `/login`, `/manifest.webmanifest`,
// the two legal pages and `/api/config` for real, each body asserted, and the container that
// answered compared against the image this run just built.
//
// Why a script here and not YAML steps: the same body has to run in CI and on a dev box, in a
// throwaway project, torn down afterwards, and the interesting half of the work (the surface
// list, the per-surface body assertions, the served-artifact comparison) is control flow and
// assertions, which heredocs in a workflow express badly. `packages/cli/lib/` rather than a
// top-level `ci/` is a load-bearing choice, not a habit: a bare `yaml` import only resolves
// where a package's dependencies put it, and a file at the root fails with
// ERR_MODULE_NOT_FOUND before reaching a single docker command (measured, 2026-09-22).
// `ci-boot.test.mjs` covers the pure logic without a daemon; `runBootCheck` is the part no
// unit test can reach.
//
// Isolation from the live stack, which is the whole risk of running this on a self-hosted runner that also serves a live stack:
// the run directory is a fresh `~/.cache/tmp/vera-ci-<tenant>-<runid>` (never `/tmp`,
// which is a RAM-backed tmpfs on this box and was measured at 94% full from unrelated
// sessions' own scratch, 2026-09-22: `mongod`'s own disk-space guard failed inside the
// throwaway container with "available disk space ... is less than required minimum of
// 524288000" while the host's real filesystem had 67G free, because the bind-mounted
// `/data/db` sat on tmpfs, not disk; never `~/.local/state/vera/`, never
// an installation's own root), the compose project is named for the run so the
// named volume and networks take the project's identity rather than the live `vera` one,
// every `container_name` of a service that starts is overridden (the live ones are
// `vera-librechat` and `vera-mongo`, and docker names are global), and the only
// published ports are per-run loopback ones far from 3080/27018/8771/8772. Teardown (`down -v --remove-orphans`, an `rmi`
// of the tag built here, an `rm -rf` of the run directory) is in a `finally`, so a red
// assertion leaves no stack behind.
//
// The substitutions that make a boot possible in CI at all, each an overlay file layered on
// `deploy/compose/compose.yml` rather than a copy of it, so the real file stays the thing under
// test. The compose merge semantics were each measured with `docker compose config` before this
// was written and are pinned by `ci-boot.test.mjs`: a mapping merges key by key, a list
// `environment` merges entry by entry with the LATER file winning a repeated name,
// `ports: !override []` replaces a list wholesale, and clearing a scalar like
// `network_mode: host` needs the tag `!reset null` (a plain `null` leaves the base value in
// place, measured 2026-09-22, which would have made this overlay a silent no-op).
//
//   1. The network. The live `api` runs `network_mode: host` and binds `HOST=127.0.0.1` on the
//      head's own port (`HEAD_PORT`, behind the `head-switch` that owns 3080), because the
//      installation's proxy is the only door onto it. Two matrix legs booting at once would both
//      try to own that port, and a host-networked container publishes nothing. So the overlay
//      resets `network_mode` and `patchEnv` sets `HOST=0.0.0.0` inside the container, whose head
//      port compose then publishes to a loopback port. This is a substitution, not a bypass: the
//      firewall posture the installation depends on is `doctor`'s public-ports check on a live
//      box, not something a throwaway bridge network can prove, and the bridge is reachable from
//      nothing else.
//   2. Mongo and Meilisearch. The base publishes Mongo on `127.0.0.1:27018`, which the LIVE
//      `vera-mongo` container holds, so the overlay `!override`s that list to empty and
//      api reaches Mongo as `mongodb://mongodb:27017/LibreChat` by service name on the project
//      bridge. Meilisearch keeps its profile and container and loses the fixed
//      `search-internal` attachment: two projects cannot create the same `172.30.4.0/24`, and
//      that network's `internal: true` would leave the default-network api unable to resolve
//      `meilisearch` by name. With nothing left referencing it, compose stops creating
//      `search-internal` at all (measured).
//   3. The data directories. The bind mounts under `${VERA_DATA}` (`images`, `uploads`,
//      `logs`, `mongo`, `meilisearch`) are created inside the run directory, and the run
//      directory is created fresh per boot rather than reused: `${VERA_DATA}/images` is
//      mounted OVER `/app/client/public/images`, so a stale directory from an earlier run would
//      shadow the freshly stamped brand exactly as well as a stale image would, which is the
//      failure this job exists to catch.
//
// What is booted and what is only resolved, stated plainly because it is a real difference from
// a live installation. The tenant is rendered the way `veractl render compose` renders it
// (`composeProfileLines` and `renderComposeProfile` from `src/install`, against stand-in
// credential files), so `compose.env` names every Compose profile the tenant's services turn
// on, and `docker compose config` resolves the WHOLE project with them: a service that lost
// its profile, or a variable its block needs that the render no longer writes, fails here and
// not on the first `veractl up` of a box. Only `api`, `mongodb` and `meilisearch` are then
// started: the other services run from the services image a release publishes, and
// the nightly's `install` lane boots those from a published release. The proxy is not booted
// either: the issue's surface list is the application's, and TLS termination is the
// deployment's own acceptance (`docs/self-host/install.md`), not a CI container's; its Caddyfile is
// rendered and printed.
//
// The base image (`--base`, the overlay build's `FROM`) defaults to the local image built from
// `apps/librechat` at HEAD, `vera-librechat:src-<tree12>` (`deploy/fork/base-image.mjs`,
// `docs/develop/fork.md`, "Building the image"). It is not built here (the fork's `npm ci` plus `npm run
// frontend` measured 7m12s, the note above `deploy/compose/compose.yml`'s `image:`): the step
// before this one in the `image` lane of `.github/workflows/nightly.yml` builds it, and
// it must carry the tree it was built from (`assertBaseMatchesSource`). What this job proves is
// everything past that `FROM`, which is exactly what this repo owns: the render, the brand
// stamp, the compose file, and the served surfaces.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { createServer } from "node:net";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OIDC_SESSION_SECRET_REF, loadTenant } from "../src/tenant/tenant.mjs";
import { renderLibrechat } from "../src/render/render-librechat.mjs";
import { renderEnv, DEFAULT_TEMPLATE_PATH, CREDENTIAL_ENV_ALIASES, resolveCredentialPath, writeThirdPartyEnv } from "../src/render/render-env.mjs";
import { renderLegal, legalPage } from "../src/render/render-legal.mjs";
import { textIn } from "../src/render/tenant-text.mjs";
import { renderAvatars } from "../src/render/brand/render-avatars.mjs";
import { renderBrand } from "../src/render/brand/render-brand.mjs";
import { composeEnvContent } from "../src/cli/lib/render.mjs";
import { composeProfileLines, renderComposeProfile } from "../src/install/render-compose.mjs";
import { HEAD_PORT } from "../src/install/update/head-switch.mjs";
import { serviceValues } from "../src/install/service-spec.mjs";
import { ensureIdentityKeys, keyringFile, signingKeyFile } from "../src/secrets/identity-key.mjs";
import { configHome } from "../src/tenant/install.mjs";
import { REVISION_LABEL, defaultBaseImage } from "../deploy/fork/base-image.mjs";
import { forkTree } from "../deploy/fork/base-tag.mjs";
import { stageBrowserGuard, stageConnect, stageGuide, stageMcpPackages, stageStdioPackages } from "../deploy/overlay/stage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// `packages/cli/lib` -> the repo root, three levels up, the same derivation
// `src/cli/bin/veractl.mjs` uses.
export const REPO_ROOT = resolve(HERE, "..");
const OVERLAY_DIR = join(REPO_ROOT, "deploy", "overlay");
// The overlay Dockerfile's own inputs besides the rendered `build/` directory, staged beside it
// so one boot's build context is its own (see `buildOverlay`).
const OVERLAY_SOURCES = ["Dockerfile", "compressed-siblings.mjs", "patch-index.mjs", "patch-css.mjs"];

const HEALTH_TIMEOUT_MS = 180_000;

// The loopback port a leg publishes on, unless `--api-port` pins one: a free ephemeral port the
// kernel hands out, so two legs (or two runs) never collide and none can land on a port the box
// itself serves (a live api, a live mongo). `assertPortIsFree` still refuses a pinned port
// something answers on.
export function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

export class BootFailure extends Error {}

function fail(message) {
  throw new BootFailure(message);
}

function snippet(body) {
  return body.slice(0, 140).replace(/\s+/g, " ").trim();
}

/** The surfaces the issue names, each with the assertion that makes its 200 mean something.
 * The fork's SPA fallback (`api/server/index.js:458` at `product`: "serve index.html for all
 * unmatched routes") answers 200 with the shell for ANY unknown path, so a bare 200 proves
 * nothing: `/` and `/login` must carry the title the overlay's `patch-index.mjs` stamps (that
 * is the surface the stamp writes, and the fork's unbuilt `index.html` says `LibreChat`),
 * `/manifest.webmanifest` must parse as JSON with this tenant's name, the legal pages must be
 * rendered HTML documents with an `<h1>` (the overlay COPYs `build/legal/`; a render that
 * shipped the `.md` source path would fall through to the shell instead), and `/api/config`
 * must answer with this tenant's `APP_TITLE`. `/` is requested too, unasked by the issue,
 * because it is the path a browser actually opens first. */
export function surfacePlan(tenant) {
  const title = textIn(tenant, tenant.brand.pwa.name);
  return [
    { path: "/health", expect: (res) => expectText(res, "OK") },
    { path: "/", expect: (res) => expectStampedTitle(res, title) },
    { path: "/login", expect: (res) => expectStampedTitle(res, title) },
    { path: "/manifest.webmanifest", expect: (res) => expectManifestName(res, title) },
    ...legalSurfaces(tenant),
    { path: "/api/config", expect: (res) => expectAppTitle(res, title) },
  ];
}

/** The pages behind the two policy links, each a rendered HTML document. A policy given in one
 * language is one page at the path the interface names; given in several, the page the link names
 * and one page per language, all of which the overlay copies (`render-legal.mjs`'s `legalPage`). */
function legalSurfaces(tenant) {
  const paths = ["privacy", "terms"].flatMap((kind) => {
    const page = legalPage(tenant, kind);
    return [page.url, ...page.variants.map((variant) => variant.out)];
  });
  return [...new Set(paths)].map((path) => ({ path: `/${path}`, expect: expectHtmlDocument }));
}

function expectText(res, needle) {
  if (!res.body.includes(needle)) fail(`body does not contain "${needle}": ${snippet(res.body)}`);
}

/** What the overlay's `patch-index.mjs` step actually rewrote in `client/dist/index.html`: the
 * doctype, and this tenant's name between <title> tags. An unstamped base answers
 * <title>LibreChat</title>, so this is the brand stamp proven at the HTTP level. */
function expectStampedTitle(res, title) {
  if (!/^<!doctype html>/i.test(res.body.trimStart())) fail(`not an HTML document: ${snippet(res.body)}`);
  const served = /<title>([\s\S]*?)<\/title>/i.exec(res.body)?.[1];
  if (served !== title) {
    fail(`served <title> is ${JSON.stringify(served)}, expected ${JSON.stringify(title)}: the index.html stamp never reached this response`);
  }
}

function expectHtmlDocument(res) {
  if (!/^<!doctype html>/i.test(res.body.trimStart())) fail(`not a rendered HTML document: ${snippet(res.body)}`);
  if (!/<h1>/i.test(res.body)) fail("no <h1>: the markdown never reached the page");
}

function expectManifestName(res, name) {
  let manifest;
  try {
    manifest = JSON.parse(res.body);
  } catch (err) {
    fail(`is not JSON (${err.message}): ${snippet(res.body)}`);
  }
  if (manifest.name !== name) fail(`manifest name is ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(name)}`);
}

function expectAppTitle(res, name) {
  let config;
  try {
    config = JSON.parse(res.body);
  } catch (err) {
    fail(`is not JSON (${err.message}): ${snippet(res.body)}`);
  }
  if (config.appTitle !== name) fail(`appTitle is ${JSON.stringify(config.appTitle)}, expected ${JSON.stringify(name)}`);
}

export function parseArgs(argv) {
  const flags = { tenant: undefined, base: undefined, apiPort: undefined, break: undefined, keep: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--tenant":
        flags.tenant = argv[++i];
        break;
      case "--base":
        flags.base = argv[++i];
        break;
      case "--api-port":
        flags.apiPort = Number(argv[++i]);
        break;
      case "--break":
        flags.break = argv[++i];
        break;
      case "--keep":
        flags.keep = true;
        break;
      default:
        throw new Error(`unknown argument "${argv[i]}"\nusage: node tools/ci-boot.mjs --tenant <id> [--base <image>] [--api-port <n>] [--break render] [--keep]`);
    }
  }
  if (!flags.tenant) {
    throw new Error(`--tenant is required\nusage: node tools/ci-boot.mjs --tenant <id> [--base <image>] [--api-port <n>] [--break render] [--keep]`);
  }
  if (flags.break !== undefined && flags.break !== "render") {
    throw new Error(`--break accepts "render" (the negative control the issue's acceptance names), got "${flags.break}"`);
  }
  if (flags.apiPort !== undefined && (!Number.isInteger(flags.apiPort) || flags.apiPort < 1024 || flags.apiPort > 65535)) {
    throw new Error(`--api-port must be a port number, got "${flags.apiPort}"`);
  }
  return flags;
}

/** `docker` by argv, never through a shell. No command here carries a credential value: the
 * stand-in secrets go into a file at mode 0600, and nothing logs them. */
export function sh(cmd, args, { allowFail = false, capture = false } = {}) {
  const result = spawnSync(cmd, args, { encoding: capture ? "utf8" : undefined, stdio: capture ? "pipe" : "inherit" });
  if (result.error) throw new BootFailure(`${cmd} failed to start: ${result.error.message}`);
  if (!allowFail && result.status !== 0) {
    const detail = capture && (result.stderr || result.stdout) ? `: ${String(result.stderr || result.stdout).trim()}` : "";
    throw new BootFailure(`${cmd} ${args.join(" ")} exited ${result.status}${detail}`);
  }
  return result;
}

export function log(line) {
  console.log(`[boot] ${line}`);
}

/** The tenant fixture this repo keeps for its own unit tests, materialised into a real tenant
 * directory: `tenant.yaml` plus the files a tenant directory carries that a fixture does not.
 *
 * Why a fixture and not a tenant from the tenants root: the real tenants are private to their
 * owner and live in their own repository, which a CI job neither has nor should read. The
 * package fixtures are invented tenants in the shapes the product supports (`tenant.<id>.fixture.yaml`).
 *
 * What is edited on the way in, and only this:
 *   - `features.meilisearch: true`, every tenant: the issue asks the job to start Mongo AND
 *     Meilisearch as services, and a fixture may leave the flag off, which would boot a
 *     two-service project on one leg. `patchEnv`'s `SEARCH` line is the same substitution seen
 *     from the env side.
 *   - the files every renderer reads relative to the tenant directory. `legal/*.md` are
 *     fixtures in their own words and are what the two legal surfaces serve, so they are the
 *     least fake thing here. A `brand/*.svg` a voice's avatar or the tenant's mark names gets a
 *     placeholder at that exact relative path, which keeps the `logo` branch of the avatar
 *     generator running: this job proves the pipeline renders and serves whatever the generator
 *     produces, and the real marks are the screenshot acceptance's, not this one's. */
export function materializeTenantDir({ fixturePath, tenantDir }) {
  const tenant = parseYaml(readFileSync(fixturePath, "utf8"));
  tenant.features = { ...tenant.features, meilisearch: true };
  mkdirSync(join(tenantDir, "prompts", "voice"), { recursive: true });
  mkdirSync(join(tenantDir, "legal"), { recursive: true });
  writeFileSync(join(tenantDir, "tenant.yaml"), stringifyYaml(tenant));
  // `render-prompt.mjs` reads these; nothing in a boot renders a prompt (its only reader is
  // `sync-agents.mjs`, which needs a live instance and real agent ids), so an empty file is
  // the honest shape for a directory this job does not otherwise use.
  writeFileSync(join(tenantDir, "prompts", "memory.md"), "\n");
  writeFileSync(join(tenantDir, "prompts", "surfaces.md"), "\n");
  for (const voice of tenant.voices ?? []) {
    writeFileSync(join(tenantDir, voice.prompt), `Fixture prompt for the ${voice.id} voice.\n`);
  }
  // The <title> `renderLegal` builds is "Privacy"/"Termini" plus the persona name; the `<h1>`
  // text below is what the served legal pages are asserted to contain.
  for (const [kind, heading] of [["privacy", "# Privacy"], ["terms", "# Termini"]]) {
    const files = tenant.legal[kind];
    for (const file of typeof files === "string" ? [files] : Object.values(files)) {
      mkdirSync(dirname(join(tenantDir, file)), { recursive: true });
      writeFileSync(join(tenantDir, file), `${heading}\n\nFixture ${kind} notice for the CI boot check.\n`);
    }
  }
  const svgPaths = new Set();
  for (const voice of tenant.voices ?? []) {
    if (voice.avatar?.kind === "logo") svgPaths.add(voice.avatar.logo);
  }
  if (tenant.brand?.mark?.kind === "logo") svgPaths.add(tenant.brand.mark.logo);
  for (const rel of svgPaths) {
    const file = join(tenantDir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, PLACEHOLDER_LOGO_SVG);
  }
  return tenant;
}

// The smallest SVG `render-avatars.mjs`'s `parseViewBox` accepts: a viewBox attribute it can
// read, and markup between the `<svg>` tags it can lift.
const PLACEHOLDER_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>
`;

/** A copy of `deploy/compose/librechat.env.tmpl` with the first line starting `prefix`
 * removed: the negative control needs a broken render without editing the shipped template.
 * `APP_TITLE` is the line whose absence changes a served surface rather than only a string in
 * a file, which is the shape the acceptance names: `/api/config` then answers
 * `appTitle: "LibreChat"`, the fork's own fallback (`api/server/routes/config.js:74` at
 * `product`), which `expectAppTitle` catches. */
export function renderTemplateWithoutLine({ templatePath, outPath, prefix }) {
  const lines = readFileSync(templatePath, "utf8").split("\n");
  const index = lines.findIndex((text) => text.startsWith(prefix));
  if (index === -1) throw new BootFailure(`template ${templatePath} has no line starting with "${prefix}"`);
  lines.splice(index, 1);
  writeFileSync(outPath, lines.join("\n"));
  return index + 1;
}

/** The env file's CI substitutions. `renderEnv` itself is unchanged: every line below is a
 * fact about where this container runs, not about the tenant, the same division `render.mjs`
 * draws when it decides `outDir` and `clientsDir` rather than editing the module. */
export function patchEnv(text, { origin, mongoUri, meiliUrl, keepAuth = false }) {
  // The template's `HOST=127.0.0.1` is the live deployment's firewall decision, and it is
  // wrong for a bridge container whose port compose publishes to loopback (header,
  // substitution 1).
  text = text.replace(/^HOST=.*$/m, "HOST=0.0.0.0");
  // Both `DOMAIN_*` are the tenant's public origin in a real render, and they leak into
  // what this container serves: the fork reads DOMAIN_CLIENT and rewrites the shell's
  // `<base href>` from it (`api/server/index.js:275-286` at `product`), so every relative
  // reference in the served page resolves against the tenant's production domain inside a
  // test run, and `render-librechat.mjs` builds the legal `externalUrl` from the same
  // origin. Pointing both at the boot's own loopback origin keeps every URL inside the
  // project (`patchLibrechatYaml` does the same for the two legal URLs).
  text = text.replace(/^(DOMAIN_CLIENT|DOMAIN_SERVER)=.*$/gm, (_m, key) => `${key}=${origin}`);
  // The boot's fixtures reach `/login` with the email form, so unless `keepAuth` says the run is about the tenant's own sign-in (`tools/oidc-stack.mjs`), the flag is true. An oidc tenant's
  // honest render says false (it has no password form), and with the flag false the fork's login page renders the SSO button and no local form; the OpenID strategy needs a
  // provider, and `writeStandInSecrets` leaves `OPENID_SESSION_SECRET` out, which keeps the head from configuring OpenID (`api/server/socialLogins.js`) and so from asking the
  // provider's discovery document at boot. What this job asserts about `/api/config` is `appTitle` and `buildInfo`, neither of which this touches; a real sign-in through a
  // provider is the company sign-in proof's job (`tools/oidc-proof.mjs`, docs/administer/sign-in.md, "Proving it"), which boots the honest render.
  if (!keepAuth) text = text.replace(/^ALLOW_EMAIL_LOGIN=.*$/m, "ALLOW_EMAIL_LOGIN=true");
  text = text.replace(/^SEARCH=.*$/m, "SEARCH=true");
  // The two fixtures' `features.meilisearch` differ (one may say false) and this project
  // does start the container, so api is told to use it: a live Meilisearch behind
  // `SEARCH=false` is a container up and unexercised, which is not what "both profiles
  // boot" means.
  // The two addresses the compose overlay rewrites, restated here so a human reading the
  // rendered artifact sees the address the container really uses. The container's effective
  // values come from the overlay's `environment:` (which outranks `env_file:`); these lines
  // document the same facts.
  return `${text.replace(/\n+$/, "\n")}\n# CI boot substitutions (tools/ci-boot.mjs). The container's effective values come from the compose overlay's environment:, which outranks env_file; these lines restate them.\nMONGO_URI=${mongoUri}\nMEILI_HOST=${meiliUrl}\n`;
}

/** What a boot cannot use from the rendered `librechat.yaml`, dropped rather than stubbed.
 * The MCP servers are the one substitution here that is judgement rather than necessity:
 * measured 2026-09-22 against a container of the real base image, a `stdio` server whose
 * script is absent logs repeated `[MCP] Connection failed` at startup and the server keeps
 * listening fine, so leaving every server in would NOT break the boot. It would, however,
 * put an error stack in every CI run's log for connections that cannot exist on a throwaway
 * bridge (`@upstash/context7-mcp` resolves under `/app/data/mcp/node_modules/`, which a
 * fresh named volume never has; the loopback `auth: none` URLs are services of the host in
 * the old single-box layout; the TLS ones need credentials CI does not hold), and "the boot is
 * green" would then be measured against an app tolerating its own client's failures. This
 * job checks surfaces; proving servers answer is `veractl doctor`'s fourth check, which
 * needs a live tenant. The deterministic eval tier (`tools/det-stack.mjs`) passes
 * `keepServers` because its one MCP server is a scripted double that runs beside the head, and `withoutMemory`, because the head's own memory agent would ask the model double
 * a question no scenario scripts. */
export function patchLibrechatYaml(text, { origin, keepServers = false, withoutMemory = false }) {
  const config = parseYaml(text);
  if (withoutMemory) config.memory = { disabled: true };
  const servers = Object.keys(config.mcpServers ?? {});
  if (servers.length && !keepServers) {
    log(`dropping ${servers.length} MCP server(s) from the CI render: ${servers.join(", ")}`);
    config.mcpServers = {};
  }
  for (const key of ["privacyPolicy", "termsOfService"]) {
    const entry = config.interface?.[key];
    if (entry?.externalUrl) entry.externalUrl = entry.externalUrl.replace(/^(https?:\/\/[^/]+)/, origin);
  }
  return stringifyYaml(config);
}

/** The compose overlay, as literal YAML text because the merge tags (`!reset`, `!override`)
 * are the mechanism and `stringifyYaml` cannot emit them. The boot test pins the tag lines,
 * and `assertOverlayApplied` checks the SEMANTICS against compose's own resolved output,
 * which is what actually catches a tag that silently stops working on a future compose.
 *
 * `stamp` is written into the container's environment because the fork's build-info resolver
 * reads `BUILD_COMMIT`/`BUILD_BRANCH`/`BUILD_DATE` before it tries local git
 * (`packages/api/src/app/build.ts:44-48` at `product`), and the base image has neither: its
 * Dockerfile declares all three as empty `ARG`s (`Dockerfile:68-73`) that `docs/develop/fork.md`'s
 * documented build command never passes, and `/app/.git` and `git` are both absent inside it
 * (measured in `vera-librechat:tenant`, 2026-09-22). So the version the container answers
 * with is the one this run gives it; `assertServedArtifact` supplies the half an env var
 * cannot: that the running container is the image just built, started after the build. */
export function composeOverlayYaml({ project, apiPort, stamp }) {
  return `# Written by tools/ci-boot.mjs for one boot of the ENG-416 CI job. Not a
# template: this file is layered on deploy/compose/compose.yml with two -f flags, which keeps
# the real compose file the thing under test. See ci-boot.mjs's header for what each line
# substitutes and why.
services:
  api:
    container_name: ${project}-api
    network_mode: !reset null
    ports:
      - "127.0.0.1:${apiPort}:${HEAD_PORT}"
    environment:
      - MONGO_URI=${stamp.mongoUri}
      - MEILI_HOST=${stamp.meiliUrl}
      - BUILD_COMMIT=${stamp.commit}
      - BUILD_BRANCH=${stamp.branch}
      - BUILD_DATE=${stamp.date}
  mongodb:
    container_name: ${project}-mongo
    ports: !override []
  meilisearch:
    container_name: ${project}-meili
    networks: !override
      default: {}
`;
}

/** Deletes a run directory. The containers write into it as uid 1000 (Mongo's and Meilisearch's data), so a process of another uid (a hosted runner's is 1001) cannot empty it:
 * what it cannot remove itself a throwaway root container of `image` removes, with the directory mounted. */
export function removeRunDir(runDir, image) {
  try {
    rmSync(runDir, { recursive: true, force: true });
    return;
  } catch (err) {
    if (err.code !== "EACCES" && err.code !== "EPERM") throw err;
  }
  sh("docker", ["run", "--rm", "--user", "0", "--entrypoint", "find", "-v", `${runDir}:/run-dir`, image, "/run-dir", "-mindepth", "1", "-delete"], { allowFail: true, capture: true });
  rmSync(runDir, { recursive: true, force: true });
}

/** What this job starts, of the installation's services. */
export const BOOTED_SERVICES = ["api", "mongodb", "meilisearch"];

export const BIND_DIRS = ["images", "uploads", "logs", "mongo", "meilisearch", "push"];

/** The bind-mount directories, created before compose starts: docker creates a missing bind
 * source root-owned, and every container here runs `user: "1000:1000"`, which is not always the
 * uid of this process (a hosted runner's user is 1001). The directories are throwaway and under a
 * run directory of this process's own, so they are open to any uid rather than owned by one. */
export function prepareBindMounts(dataDir) {
  for (const rel of BIND_DIRS) {
    const dir = join(dataDir, rel);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
  }
}

/**
 * The identity keys of a throwaway stack, where compose mounts them into the head from (without them Docker would make directories where the files should
 * be). The head runs as uid 1000, which is not always who runs this (a CI runner is 1001): what it mounts is made readable to it, which only keys that live
 * for one run may be.
 */
export function standInIdentityKeys(tenantId, home) {
  ensureIdentityKeys(tenantId, { home });
  chmodSync(signingKeyFile(tenantId, "head", home), 0o644);
  chmodSync(dirname(keyringFile(tenantId, home)), 0o755);
  chmodSync(keyringFile(tenantId, home), 0o644);
}

/** Stand-in instance secrets: one line per credential ref the fixture names, plus the four
 * LibreChat validates at boot and the one Meilisearch reads from the same file. `renderSecrets`
 * is the one place this repo reads a real credential and CI has none, so this file is composed
 * rather than rendered. These are not credentials: `packages/api/src/credentials.ts:5-10` at
 * `product` names the four whose shape `bootstrapCredentials` checks (it refuses a retired
 * default and generates anything absent, so a wrong value here is a startup failure, not a
 * weakness). Fixture refs go through `CREDENTIAL_ENV_ALIASES` because that is the file
 * `librechat.yaml`'s `${REF}` interpolations resolve against: `renderSecrets` writes an aliased
 * ref under its LibreChat-side name, not the tenant's (`OIDC_CLIENT_ID` becomes
 * `OPENID_CLIENT_ID`), and an unaliased line here would ship an unused value. Never logged,
 * never on an argv, mode 0600 like the rendered file it stands in for. */
export function writeStandInSecrets(stateDir, tenant) {
  const lines = [];
  for (const ref of Object.keys(tenant.credentials ?? {})) {
    if (ref === OIDC_SESSION_SECRET_REF) continue;
    lines.push(`${CREDENTIAL_ENV_ALIASES[ref] ?? ref}=${randomUUID().replaceAll("-", "")}`);
  }
  lines.push(
    `CREDS_KEY=${hex(32)}`,
    `CREDS_IV=${hex(16)}`,
    `JWT_SECRET=${hex(32)}`,
    `JWT_REFRESH_SECRET=${hex(32)}`,
    `MEILI_MASTER_KEY=${hex(32)}`,
  );
  const path = join(stateDir, "secrets.env");
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  writeThirdPartyEnv(stateDir, lines);
}

function hex(bytes) {
  return randomBytes(bytes).toString("hex");
}

/** The credential files the compose installation's render reads from the administrator's clients
 * directory (`renderComposeProfile` copies each service's own, Hindsight's two keys are read), one
 * stand-in file at the path each `tenant.credentials` entry resolves to. A value in a file is a
 * random string: nothing in a boot dials a service that would check it, and no real credential
 * has any business in a CI job. */
export function writeStandInCredentialFiles(clientsDir, tenant) {
  for (const value of Object.values(tenant.credentials ?? {})) {
    const file = resolveCredentialPath(clientsDir, tenant, value);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${hex(16)}\n`, { mode: 0o600 });
  }
}

/** The compose installation's directories and settings for one throwaway run: the administrator's
 * home and the installation root it lives in (`<root>/admin`), the clients directory, and the
 * variables `composeProfileLines` reads from the environment, which are only the ones that name a
 * path. Nothing is taken from the process's own environment: a developer's `VERA_ROOT` or
 * `VERA_SVC_HOME` must never decide where a CI boot writes. */
export function composeWhere({ runDir, tenantDir }) {
  const root = join(runDir, "root");
  const home = join(root, "admin");
  const clientsDir = join(runDir, "clients");
  mkdirSync(home, { recursive: true });
  return { home, tenantDir, clientsDir, installEnv: join(runDir, "install.env"), env: { VERA_ROOT: root } };
}

/** Refuse to publish onto a port something already answers on: on this box that is the whole
 * point (the live tenant answers for the tailnet on 3080, and a boot that assumed loopback
 * would be poking it). `--api-port` exists for the day a default collides. */
export function assertPortIsFree(port) {
  const listening = spawnSync("ss", ["-ltnH", `sport = :${port}`], { encoding: "utf8" });
  if (listening.error) throw new BootFailure(`cannot check port ${port}: ${listening.error.message}`);
  const row = (listening.stdout ?? "").trim().split("\n").find(Boolean);
  if (row) throw new BootFailure(`port ${port} is already in use (${row.split(/\s+/)[4] ?? row}); pass --api-port`);
}

/** Stamp one tenant's brand onto the base, through the repo's own overlay Dockerfile: its COPY
 * list and two `RUN node` patch steps are the artifact `veractl up` runs and the Images
 * workflow publishes, so what boots here is what ships.
 *
 * Why not call `deploy/overlay/build.mjs` itself: that file renders into
 * `deploy/overlay/build/`, a single shared directory inside the checkout that two matrix legs
 * would overwrite concurrently, and its `--state-dir` default writes the tag into the tenant's
 * REAL `~/.local/state/vera/<tenant>/image` (the live state this job must never touch),
 * while its `nextTag` counts the tags belonging to the box. So the build context is staged
 * inside the run directory instead: the repo's Dockerfile and its three patch scripts copied
 * verbatim, the rendered `build/` tree beside them. Same instructions, same content, isolated
 * context.
 *
 * The three render calls are build.mjs's own, in its own order, into the staged `build/`
 * directory, and `--base` becomes the `BASE=` build arg exactly as its `buildCommand` passes
 * it. */
async function buildOverlay({ tenant, tenantDir, stageDir, base, runId }) {
  const buildRoot = join(stageDir, "build");
  mkdirSync(buildRoot, { recursive: true });
  await renderAvatars(tenant, { tenantDir, outDir: buildRoot });
  renderBrand(tenant, { buildDir: buildRoot, outDir: buildRoot });
  // build.mjs renders legal into the same build root and the Dockerfile COPYs `build/legal/`;
  // `renderLegal` writes at `<outDir>/<source>`, and the tenant's `legal/` prefix is what makes
  // that land at `build/legal/`.
  renderLegal(tenant, tenantDir, buildRoot);
  for (const file of OVERLAY_SOURCES) cpSync(join(OVERLAY_DIR, file), join(stageDir, file));
  // The browser guard and the pinned MCP packages the Dockerfile COPYs, staged the way build.mjs stages them.
  stageBrowserGuard(buildRoot, REPO_ROOT);
  stageConnect(buildRoot, REPO_ROOT);
  stageGuide(buildRoot, REPO_ROOT);
  stageMcpPackages(stageDir, OVERLAY_DIR);
  stageStdioPackages(buildRoot, tenant);

  const localTag = `vera-librechat:ci-boot-${tenant.id}-${runId}`;
  const builtAt = Date.now();
  sh("docker", ["build", "-t", localTag, "-f", join(stageDir, "Dockerfile"), "--build-arg", `BASE=${base}`, stageDir]);
  const inspect = sh("docker", ["image", "inspect", "-f", "{{.Id}}", localTag], { capture: true });
  return { localTag, imageId: inspect.stdout.trim(), builtAt };
}

async function fetchSurface(url) {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  return { status: res.status, body: await res.text() };
}

export async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
      if (res.status === 200) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err.message;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  fail(`${url} never answered 200 within ${timeoutMs / 1000}s (last: ${last})`);
}

export { REVISION_LABEL };

/** The git tree hash of `apps/librechat` at HEAD: the source a base image must have been built
 * from. Read from the tree object, so it needs no working copy and no build tool. */
export function readForkSourceTree(repoRoot = REPO_ROOT) {
  try {
    return forkTree(repoRoot);
  } catch (err) {
    return fail(`cannot read the tree of apps/librechat at HEAD: ${String(err.message).split("\n")[0]}`);
  }
}

/** The base image the boot builds on must have been built from the `apps/librechat` this
 * checkout holds. The base is built by the `base` job (7m12s) or by hand, not here, so nothing
 * else stops a run from booting on last week's fork while the tree says otherwise. */
export function assertBaseMatchesSource({ base, revision, source }) {
  if (!revision) {
    fail(`base image ${base} has no ${REVISION_LABEL} label, so it cannot be tied to apps/librechat (tree ${source.slice(0, 12)}): rebuild it with node deploy/fork/base-image.mjs`);
  }
  if (revision !== source) {
    fail(`base image ${base} was built from the apps/librechat tree ${revision.slice(0, 12)} but this checkout holds ${source.slice(0, 12)}: rebuild the base with node deploy/fork/base-image.mjs`);
  }
  return { revision };
}

/** The half of "compare the served version against the one just built" that a stamped env var
 * cannot do on its own (that would only prove a container read its own environment). Both
 * facts `docker inspect` reports about the running container: its image is the one this run
 * built, and it started after the build finished. A recycled container passes the first and
 * fails the second; an image assembled from stale pieces fails both. */
export function assertServedArtifact({ containerRef, containerImageId, containerStartedAt, build }) {
  if (!containerImageId) fail(`cannot read the api container's image (${JSON.stringify(containerRef)})`);
  if (containerImageId !== build.imageId) {
    fail(`the api container runs ${containerRef} (${containerImageId}), not the ${build.localTag} (${build.imageId}) this run built: a stale artifact is being served`);
  }
  const startedAt = new Date(containerStartedAt).getTime();
  if (!Number.isFinite(startedAt)) fail(`cannot read the api container's start time (${JSON.stringify(containerStartedAt)})`);
  if (startedAt < build.builtAt) {
    fail(`the api container started at ${new Date(startedAt).toISOString()}, before this run's build finished at ${new Date(build.builtAt).toISOString()}`);
  }
  return { containerRef, startedAt: new Date(startedAt).toISOString() };
}

/** The Compose profiles a `compose.env` turns on: the `COMPOSE_PROFILES` line, split. */
export function composeProfilesOf(envText) {
  const line = envText.split("\n").find((text) => text.startsWith("COMPOSE_PROFILES="));
  return line ? line.slice("COMPOSE_PROFILES=".length).split(",").filter(Boolean) : [];
}

/** Every Compose profile the render turned on belongs to at least one service of the resolved
 * project. A profile no service names is a service the installation renders for and compose.yml
 * no longer has (renamed, deleted, or its profile edited), which `docker compose up` accepts in
 * silence: the box would simply never run it. */
export function assertProfilesResolve(resolved, profiles) {
  const named = new Set(Object.values(resolved.services ?? {}).flatMap((service) => service.profiles ?? []));
  const orphans = profiles.filter((profile) => !named.has(profile));
  if (orphans.length) fail(`compose.env turns on ${orphans.join(", ")}, which no service of deploy/compose/compose.yml carries as a profile`);
}

/** The overlay's substitutions, verified against compose's own resolved output rather than
 * against this file's intent. Each assertion is a thing a merge tag can silently stop doing:
 * a `network_mode` that kept `host` would publish an unreachable mapping, a leftover `27018`
 * would collide with the live container, and a `meilisearch` still only on `search-internal`
 * would be unreachable while the stack still read as "up". */
export function assertOverlayApplied(resolved, { apiPort, project, mongoUri, meiliUrl }) {
  if (resolved.name !== project) fail(`resolved project name is ${JSON.stringify(resolved.name)}, expected ${project}`);
  const api = resolved.services?.api ?? {};
  if (api.network_mode) fail(`overlay did not clear api.network_mode (still ${JSON.stringify(api.network_mode)})`);
  const published = (api.ports ?? []).map((p) => `${p.host_ip ?? ""}:${p.published}:${p.target}`);
  if (!published.some((p) => p === `127.0.0.1:${apiPort}:${HEAD_PORT}`)) {
    fail(`api publishes no 127.0.0.1:${apiPort}->${HEAD_PORT}: ${published.join(", ") || "nothing"}`);
  }
  const env = api.environment ?? {};
  if (env.MONGO_URI !== mongoUri) fail(`api MONGO_URI is ${JSON.stringify(env.MONGO_URI)}, expected ${mongoUri}`);
  if (env.MEILI_HOST !== meiliUrl) fail(`api MEILI_HOST is ${JSON.stringify(env.MEILI_HOST)}, expected ${meiliUrl}`);
  if (!env.BUILD_COMMIT) fail("BUILD_COMMIT did not survive the merge: the served-version check would have nothing to compare against");
  if (String(env.PORT) !== String(HEAD_PORT)) fail(`api listens on PORT ${JSON.stringify(env.PORT)}, not the head's port ${HEAD_PORT}: the installation's VERA_HEAD_PORT did not reach compose.yml`);
  const mongo = resolved.services?.mongodb ?? {};
  if ((mongo.ports ?? []).length) fail(`mongodb still publishes ${mongo.ports.map((p) => p.published ?? p).join(", ")}: the live stack owns 27018`);
  const meiliNetworks = Object.keys(resolved.services?.meilisearch?.networks ?? {});
  if (!meiliNetworks.includes("default")) fail(`meilisearch is not on the project's default network: ${meiliNetworks.join(", ") || "none"}`);
  if (!resolved.services?.meilisearch?.profiles?.includes("meilisearch")) fail("meilisearch lost its profile (COMPOSE_PROFILES is what activates it)");
}

async function runBootCheckInner({ tenant: tenantId, base, break: breakWhat }, build, state) {
  const { project, runId, runDir, tenantDir, stateDir, dataDir, stageDir, port, origin } = state;
  const mongoUri = "mongodb://mongodb:27017/LibreChat";
  const meiliUrl = "http://meilisearch:7700";
  // 1. The render. A failure here is the broken-render case itself.
  const fixturePath = join(REPO_ROOT, "src", "tenant", `tenant.${tenantId}.fixture.yaml`);
  const shape = materializeTenantDir({ fixturePath, tenantDir });
  const tenant = loadTenant(tenantDir);
  if (tenant.id !== shape.id) throw new BootFailure(`fixture id "${shape.id}" and loaded tenant id "${tenant.id}" disagree`);
  mkdirSync(stateDir, { recursive: true });

  let envText;
  if (breakWhat === "render") {
    // The negative control: `--break render` must fail the JOB, not merely print something
    // odd, and the failure the acceptance names is a missing `APP_TITLE`.
    const brokenTemplate = join(runDir, "librechat.env.tmpl");
    const line = renderTemplateWithoutLine({ templatePath: DEFAULT_TEMPLATE_PATH, outPath: brokenTemplate, prefix: "APP_TITLE=" });
    log(`--break render: line ${line} of ${DEFAULT_TEMPLATE_PATH.replace(`${REPO_ROOT}/`, "")} removed for this run only`);
    envText = renderEnv(tenant, { template: brokenTemplate });
  } else {
    envText = renderEnv(tenant);
  }
  writeFileSync(join(stateDir, "librechat.env"), patchEnv(envText, { origin, mongoUri, meiliUrl }));
  writeFileSync(join(stateDir, "librechat.yaml"), patchLibrechatYaml(renderLibrechat(tenant), { origin }));
  writeStandInSecrets(stateDir, tenant);
  // The key the host asks the head to take a new configuration with (step 7), whether or not the fixture has the Settings area.
  const reloadKey = randomUUID();
  appendFileSync(join(stateDir, "secrets.env"), `TENANT_SETTINGS_API_KEY=${reloadKey}\n`);

  // The compose installation's own render, the half `veractl render compose` adds to the head's
  // files: the variables compose.yml interpolates and the Compose profiles the tenant's services
  // turn on (`composeProfileLines`), each service's copy of its credentials, Hindsight's keys and
  // the proxy's Caddyfile (`renderComposeProfile`). The credentials it reads are stand-in files
  // in a throwaway clients directory (`writeStandInCredentialFiles`).
  const { env: installEnv, ...where } = composeWhere({ runDir, tenantDir });
  standInIdentityKeys(tenant.id, configHome(installEnv, where.home));
  writeStandInCredentialFiles(where.clientsDir, tenant);
  const stack = composeProfileLines(tenant, { ...where, env: installEnv, values: serviceValues(tenant, where), outDir: stateDir, data: dataDir });
  const rendered = renderComposeProfile(tenant, { outDir: stateDir, home: where.home, root: installEnv.VERA_ROOT, svcHome: stack.svcHome, data: dataDir, pushState: join(dataDir, "push"), clientsDir: where.clientsDir, services: stack.services });
  const caddyfile = rendered.find((path) => path.endsWith("Caddyfile")) ?? null;

  // 2. The overlay image: the artifact that ships, built now.
  const built = await buildOverlay({ tenant, tenantDir, stageDir, base, runId });
  Object.assign(build, built);
  // The tag build.mjs records in `<state>/image` is what `render` reads into `LIBRECHAT_IMAGE`.
  // Same contract here (this state dir is under /tmp, so writing it touches nothing live):
  // write the image file, then let the production `composeEnvContent` derive compose.env from
  // it, so the installation's own lines (the gated `COMPOSE_PROFILES`, the head's port, the
  // images) are the real thing and only the paths are the throwaway ones.
  writeFileSync(join(stateDir, "image"), `${build.localTag}\n`);
  writeFileSync(
    join(stateDir, "compose.env"),
    composeEnvContent(tenant, { outDir: stateDir, repoRoot: REPO_ROOT, image: build.localTag, data: dataDir, pushState: join(dataDir, "push"), stack }),
  );
  prepareBindMounts(dataDir);
  writeFileSync(
    join(runDir, "compose.ci.yml"),
    composeOverlayYaml({
      project,
      apiPort: port,
      stamp: {
        commit: build.localTag,
        branch: `ci-boot-${runId}`,
        date: new Date(build.builtAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
        mongoUri,
        meiliUrl,
      },
    }),
  );

  // 3. The resolved project is checked before anything starts: a merge tag that silently does
  // nothing is a broken job definition, and it should read that way rather than as a port
  // collision or a mystery 502 later.
  const composeArgs = [
    "compose",
    "-p", project,
    "--project-directory", stateDir,
    "-f", join(REPO_ROOT, "deploy", "compose", "compose.yml"),
    "-f", join(runDir, "compose.ci.yml"),
    "--env-file", join(stateDir, "compose.env"),
  ];
  state.composeArgs = composeArgs;
  // `config` resolves the whole project with every profile compose.env turns on: all of the
  // installation's services, not the three this job starts.
  const resolved = sh("docker", [...composeArgs, "config"], { capture: true });
  const resolvedProject = parseYaml(resolved.stdout.replace(/^#.*\n/gm, ""));
  assertOverlayApplied(resolvedProject, { apiPort: port, project, mongoUri, meiliUrl });
  assertProfilesResolve(resolvedProject, composeProfilesOf(readFileSync(join(stateDir, "compose.env"), "utf8")));
  log(`compose project ${project} resolves with the boot overlay applied and ${Object.keys(resolvedProject.services).length} services`);

  // 4. Up the three services this job proves, then health. `up -d <services>` starts those and
  // what they depend on, whatever profiles compose.env turned on: the others need the services
  // image and, several of them, the host's ports (header, what is booted).
  sh("docker", [...composeArgs, "up", "-d", ...BOOTED_SERVICES]);
  state.started = true;
  try {
    await waitForHealth(`${origin}/health`, HEALTH_TIMEOUT_MS);
  } catch (err) {
    // A dead container's own words are the difference between "the render is broken" and "the
    // stamp is broken", and the teardown below deletes both.
    sh("docker", [...composeArgs, "ps", "-a"], { allowFail: true });
    sh("docker", [...composeArgs, "logs", "--tail", "80", "api"], { allowFail: true });
    throw err;
  }
  const running = sh("docker", [...composeArgs, "ps", "--services", "--status", "running"], { capture: true });
  const services = running.stdout.trim().split("\n").filter(Boolean).sort();
  if (JSON.stringify(services) !== JSON.stringify([...BOOTED_SERVICES].sort())) {
    fail(`expected api, meilisearch and mongodb running, compose reports: ${services.join(", ") || "nothing"}`);
  }

  // 5. Every surface.
  const report = [];
  for (const surface of surfacePlan(tenant)) {
    const res = await fetchSurface(`${origin}${surface.path}`);
    if (res.status !== 200) fail(`${surface.path} answered ${res.status}`);
    try {
      surface.expect(res);
    } catch (err) {
      fail(`${surface.path}: ${err.message}`);
    }
    report.push({ path: surface.path, status: res.status, bytes: Buffer.byteLength(res.body) });
  }

  // 6. The served artifact against the one this run built.
  const config = JSON.parse((await fetchSurface(`${origin}/api/config`)).body);
  const expectedTitle = textIn(tenant, tenant.brand.pwa.name);
  if (config.appTitle !== expectedTitle) {
    fail(`served appTitle ${JSON.stringify(config.appTitle)} is not ${JSON.stringify(expectedTitle)}`);
  }
  if (config.buildInfo?.commit !== build.localTag) {
    fail(`served buildInfo.commit is ${JSON.stringify(config.buildInfo?.commit)}, expected the tag just built (${build.localTag})`);
  }
  const info = sh("docker", ["inspect", "-f", "{{.Config.Image}}|{{.Image}}|{{.State.StartedAt}}", `${project}-api`], { capture: true });
  const [containerRef, containerImageId, containerStartedAt] = info.stdout.trim().split("|");
  const artifact = assertServedArtifact({ containerRef, containerImageId, containerStartedAt, build });
  log(`served artifact verified: ${build.localTag} started ${artifact.startedAt}`);

  // 7. A voice and a connector taken by the head as it runs.
  await proveLiveConfig({ file: join(stateDir, "librechat.yaml"), origin, key: reloadKey });
  const after = sh("docker", ["inspect", "-f", "{{.State.StartedAt}}", `${project}-api`], { capture: true }).stdout.trim();
  if (after !== containerStartedAt) fail(`the head restarted while taking a configuration (${containerStartedAt}, then ${after})`);

  console.log(
    `\n${JSON.stringify(
      {
        tenant: tenantId,
        "compose profiles": composeProfilesOf(readFileSync(join(stateDir, "compose.env"), "utf8")),
        project,
        base,
        built: build.localTag,
        image: build.imageId,
        "served appTitle": config.appTitle,
        "served buildInfo": config.buildInfo,
        surfaces: report,
        caddyfile: caddyfile ?? "not rendered (ingress kind has no proxy)",
      },
      null,
      2,
    )}`,
  );
  return { project, runDir, localTag: build.localTag, imageId: build.imageId, surfaces: report, config, artifact, tenant };
}

/**
 * On the head that is running: a connector and a voice added are taken with no restart, one taken away is refused, a file that
 * does not load is refused as invalid and leaves the head as it was (`api/server/services/tenantConfigReload.js`). The connector
 * answers nothing, which keeps it as a stub, as at a start.
 */
export async function proveLiveConfig({ file, origin, key }, fetchFn = fetch) {
  const started = readFileSync(file, "utf8");
  const ask = async (label, text) => {
    writeFileSync(file, text);
    const res = await fetchFn(`${origin}/api/tenant/config/reload`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-vera-config-sha256": createHash("sha256").update(text).digest("hex") }, signal: AbortSignal.timeout(120_000) });
    if (res.status !== 200) fail(`the head answered ${res.status} to ${label}`);
    const answer = await res.json();
    log(`${label}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const config = parseYaml(started);
  const url = "http://127.0.0.1:9/mcp";
  config.mcpServers = { ...config.mcpServers, "boot-extra": { type: "streamable-http", url, timeout: 5000 } };
  config.mcpSettings = { ...config.mcpSettings, allowedAddresses: [...(config.mcpSettings?.allowedAddresses ?? []), "127.0.0.1:9"] };
  const spec = config.modelSpecs.list[0];
  config.modelSpecs.list.push({ ...spec, name: "boot-voice", label: "Boot voice", default: false, softDefault: false });
  const added = stringifyYaml(config);

  const taken = await ask("a voice and a connector added", added);
  if (!taken.applied || !taken.added.includes("boot-extra")) fail("the head did not take a voice and a connector added");
  const removed = await ask("the connector taken away again", started);
  if (removed.applied || removed.invalid) fail("the head took a connector away while running");
  const broken = await ask("a file that does not load", "mcpServers: [");
  if (broken.applied || !broken.invalid) fail("the head did not call a broken file invalid");
  const invalid = await ask("a file that is not a configuration", `${added}\nnoSuchKey: true\n`);
  if (invalid.applied) fail("the head took a file that is not a configuration");
  const still = await ask("the file it runs on again", added);
  if (!still.applied) fail("the head no longer holds the configuration it took");
  const health = await fetchFn(`${origin}/health`);
  if (health.status !== 200) fail(`/health answered ${health.status} after the reloads`);
}

export async function runBootCheck({ tenant: tenantId, base = defaultBaseImage(), apiPort, break: breakWhat, keep = false }) {
  const port = apiPort ?? (await findFreePort());
  assertPortIsFree(port);
  const fixturePath = join(REPO_ROOT, "src", "tenant", `tenant.${tenantId}.fixture.yaml`);
  if (!existsSync(fixturePath)) {
    throw new BootFailure(`no fixture ${fixturePath.replace(`${REPO_ROOT}/`, "")} to boot`);
  }
  const probe = sh("docker", ["image", "inspect", "-f", "{{.Id}}", base], { capture: true, allowFail: true });
  if (probe.status !== 0) {
    throw new BootFailure(`base image ${base} is not in this daemon: build it with node deploy/fork/base-image.mjs or pass --base`);
  }

  const revision = sh("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${REVISION_LABEL}"}}`, base], { capture: true }).stdout.trim();
  assertBaseMatchesSource({ base, revision, source: readForkSourceTree() });

  const runId = randomUUID().slice(0, 8);
  const project = `ci416-${tenantId}-${runId}`;
  const runDir = join(homedir(), ".cache", "tmp", `vera-ci-${tenantId}-${runId}`);
  const stateDir = join(runDir, "state");
  const dataDir = join(runDir, "data");
  const state = {
    project,
    runId,
    runDir,
    tenantDir: join(runDir, "tenant"),
    stateDir,
    dataDir,
    stageDir: join(runDir, "overlay"),
    port,
    origin: `http://127.0.0.1:${port}`,
    started: false,
    composeArgs: null,
  };
  const build = { localTag: null, imageId: null, builtAt: 0 };
  try {
    return await runBootCheckInner({ tenant: tenantId, base, break: breakWhat }, build, state);
  } finally {
    if (state.started && state.composeArgs) {
      sh("docker", [...state.composeArgs, "down", "-v", "--remove-orphans", "--timeout", "20"], { allowFail: true });
    }
    if (build.localTag) sh("docker", ["rmi", "-f", build.localTag], { allowFail: true, capture: true });
    if (!keep) removeRunDir(runDir, base);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  runBootCheck(args)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`[boot] FAIL: ${err.message ?? String(err)}`);
      process.exit(1);
    });
}
