// `veractl render [librechat|env|compose|avatars|all] --tenant <id> [--out <dir>]`. Every
// actual rendering decision lives in src/tenant's own renderers
// (render-librechat.mjs/render-env.mjs) and in src/install (the compose project): this only resolves
// the tenant, decides where the result lands, and writes it. It never shells out to docker.
import { clientsDir as installClientsDir, installEnvFile, subscriptionProxyPort } from "../../tenant/install.mjs";
import { chmodSync, mkdirSync, writeFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { accessForHead, withoutMembers } from "../../tenant/access-export.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { renderLibrechat } from "../../render/render-librechat.mjs";
import { renderEnv, renderSecrets, ensurePlanningKey, ensureSettingsKey, ensureOidcSessionSecret, renderSubscriptionProxy } from "../../render/render-env.mjs";
import { renderAvatars } from "../../render/brand/render-avatars.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { skillsDirFor, skillsHomeFor } from "../../tenant/skills-dir.mjs";
import { skillTreesRoot } from "../../tenant/skill-trees.mjs";
import { writeGuide } from "../../services/skills/guide.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { bedrockCredentialRef, bedrockCredentialsDir } from "../../secrets/bedrock-credentials.mjs";
import { composeProfileLines, ensureAskKeys, renderComposeProfile } from "../../install/render-compose.mjs";
import { serviceValues } from "../../install/service-spec.mjs";
import { assertPasskeyDomain, rememberPasskeyDomain } from "../../install/passkey-domain.mjs";
import { hostedProfiles } from "../../tenant/hosted-servers.mjs";
import { renderHosted } from "../../install/render-hosted.mjs";

/**
 * The voice id -> agent id map `sync-agents.mjs --write` keeps beside `librechat.yaml` (the same path it reads:
 * `VERA_AGENTS_STATE`, else `<out dir>/agents.json`), so the rendered `modelSpecs` keep the agents the head
 * already has when the sync after this render fails. `{}` when there is none or it does not parse: a first render.
 */
export function rememberedAgentIds(outDir, env = process.env) {
  const path = env.VERA_AGENTS_STATE ?? join(outDir, "agents.json");
  try {
    const map = JSON.parse(readFileSync(path, "utf8"));
    return map !== null && typeof map === "object" && !Array.isArray(map) ? map : {};
  } catch {
    return {};
  }
}

export const RENDER_TARGETS = ["librechat", "env", "compose", "avatars", "access", "all"];

/** Where a running head reads who holds which role (`services/tenantSettings.js`). */
export const liveAccessFile = (outDir) => join(outDir, "live", "access.json");

/** How many earlier definitions the file keeps: each change of one recreates the head, so more than a few means renders that keep failing. */
const EARLIER_KEPT = 5;

/**
 * Writes `liveAccessFile`: with the head's environment, which holds the same at its start, and by itself when people are added
 * to roles. Beside the current access it keeps the last one written under each earlier definition (`earlier`), for a head
 * that has not been recreated on the current one (`dropEarlierAccess` takes them out once it has). The directory is what compose mounts, so the file is replaced by a rename.
 */
function writeLiveAccess(tenant, outDir) {
  // As the head reads it from its environment, so the two compare value by value.
  const access = JSON.parse(JSON.stringify(accessForHead(tenant) ?? {}));
  const path = liveAccessFile(outDir);
  let before = [];
  try {
    const held = JSON.parse(readFileSync(path, "utf8"));
    before = [held.access, ...(held.earlier ?? [])];
  } catch {
    // None yet.
  }
  const definition = (each) => JSON.stringify(withoutMembers(each));
  const current = definition(access);
  const earlier = new Map();
  for (const each of before) {
    const of = definition(each);
    if (of !== current && !earlier.has(of)) earlier.set(of, each);
  }
  mkdirSync(join(outDir, "live"), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ tenantId: tenant.id, revision: createHash("sha1").update(JSON.stringify(access)).digest("hex"), access, earlier: [...earlier.values()].slice(0, EARLIER_KEPT) })}\n`);
  renameSync(`${path}.tmp`, path);
  return path;
}

/**
 * Drops the earlier definitions, once the head runs the current one and reads them no more. They hold who had a role then: kept on, the file
 * would go on naming a person who was removed or erased.
 */
export function dropEarlierAccess(outDir) {
  const path = liveAccessFile(outDir);
  if (!existsSync(path)) return;
  const held = JSON.parse(readFileSync(path, "utf8"));
  if (!held.earlier?.length) return;
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...held, earlier: [] })}\n`);
  renameSync(`${path}.tmp`, path);
}

// Which `features` flags gate a `deploy/compose/compose.yml` service behind a Compose profile
// (`meilisearch`; `subscriptionProxy`, a container with no unit). Keyed by feature name,
// valued by the compose profile name. One entry here is one
// name in `composeEnvContent`'s own `COMPOSE_PROFILES`; a flag absent from this list drives
// nothing in compose.yml today, the same "none" a row in `docs/self-host/tenants.md`'s features table
// already means.
const COMPOSE_PROFILE_FEATURES = { meilisearch: "meilisearch", subscriptionProxy: "subscription-proxy" };

/** What compose mounts at /run/vera/bedrock: the broker's directory of the head's Bedrock credentials when the tenant's bedrock provider names a credential (on an install, where the services' home is), else an empty folder of the state dir. */
function bedrockDirFor(tenant, outDir, stack) {
  return bedrockCredentialRef(tenant) !== null && stack?.svcHome ? bedrockCredentialsDir(stack.svcHome, tenant.id) : join(outDir, "bedrock-none");
}

/** `VERA_DATA`'s own default: the tenant's data in its own state directory (`~/.local/state/vera/<id>/data`).
 * A box that keeps its data elsewhere sets `VERA_DATA` (install.env, `src/tenant/install.mjs`). */
export function defaultDataDir(tenant) {
  return join(defaultOutDir(tenant.id), "data");
}

/** Same reasoning as `defaultDataDir`, for the Web Push subscription volume (`VERA_PUSH_STATE`);
 * `dispatch-mcp/librechat-say.mjs` resolves the same directory. */
export function defaultPushStateDir(tenant) {
  return join(defaultOutDir(tenant.id), "push");
}

/** `~/.local/state/vera/<id>/`: outside any git checkout, so `renderSecrets`'s own refusal
 * to write a credential into one never fires against the default location. */
export function defaultOutDir(tenantId) {
  return join(homedir(), ".local", "state", "vera", tenantId);
}

/**
 * Pure: the exact `compose.env` text `docker compose --env-file` reads to interpolate
 * `compose.yml` (where the rendered files are, where the data lives, which overlay image to
 * run, and which Compose profiles this tenant's own features turn on). Split out from
 * `runRender` so a test can see the line set for either flag value without touching disk.
 * `COMPOSE_PROFILES` is omitted entirely when no gated feature is on, the same "absent, not an
 * empty assignment" shape `renderEnv` already uses for an unmounted MCP credential.
 * `TENANT_DOMAIN` is the bare hostname (`tenant.domain`, no scheme): the
 * `gws` service interpolates it into the absolute URL its container must advertise
 * (WORKSPACE_EXTERNAL_URL, `https://<domain>`), the same value
 * `render-env.mjs` writes into librechat.env as `DOMAIN_CLIENT`/`DOMAIN_SERVER` with the
 * scheme attached.
 */
export function composeEnvContent(tenant, { outDir, repoRoot, image, data, pushState, artifacts = artifactsDirFor(tenant), bedrock, stack }) {
  const profiles = Object.entries(COMPOSE_PROFILE_FEATURES)
    .filter(([feature]) => tenant.features[feature])
    .map(([, profile]) => profile);
  // The `gws` profile is not keyed by a `features` flag. Its gate is the tenant's own
  // server list: any server declaring `auth.kind: oauth-user` means this deployment runs its own
  // OAuth 2.1 authorization server (the compose service), and that service needs its profile on.
  // A tenant with no such server never sees the container, the same "absent, not an empty
  // assignment" shape every other line here keeps.
  if ((tenant.servers ?? []).some((server) => server.auth?.kind === "oauth-user")) profiles.push("gws");
  // The same shape for the servers the install hosts: a server that says `hosted` turns its own container on, on every install.
  profiles.push(...hostedProfiles(tenant));
  const lines = [
    `VERA_STATE=${outDir}`,
    `VERA_REPO=${repoRoot}`,
    `VERA_DATA=${data}`,
    `VERA_PUSH_STATE=${pushState}`,
    // What compose bind-mounts at /skills. A tenant without the feature gets an empty
    // directory in its own state dir (`runRender` creates it), so the mount always resolves.
    `VERA_SKILLS=${tenant.features?.skills ? skillsDirFor(tenant, stack?.svcHome ?? skillsHomeFor()) : join(outDir, "skills-none")}`,
    // What compose bind-mounts read-only at /skills-product: the repo's own `skills/` (the head loads `shared`
    // and `head` from it), or the same empty directory when the tenant turns the head's product skills off.
    `VERA_SKILLS_PRODUCT=${tenant.skillTrees?.head === false ? join(outDir, "skills-none") : skillTreesRoot(repoRoot)}`,
    // What compose bind-mounts read-only at /artifacts, the same way: the box's artifacts
    // directory with `features.artifacts`, an empty folder in the state dir without.
    `VERA_ARTIFACTS=${tenant.features?.artifacts ? artifacts : join(outDir, "artifacts-none")}`,
    // What compose bind-mounts read-only at /run/vera/bedrock: the directory the secrets broker keeps the head's short-lived Bedrock credentials in when the tenant's bedrock provider names a credential,
    // an empty folder in the state dir without.
    `VERA_BEDROCK=${bedrock ?? bedrockDirFor(tenant, outDir, stack)}`,
    `LIBRECHAT_IMAGE=${image}`,
    `TENANT_DOMAIN=${tenant.domain}`,
    // The zone the containers that tell a model the date run in (the subscription proxy's "Today's date is"): the tenant's
    // `locale.timezone`, else UTC, never an image's own default.
    `VERA_TIMEZONE=${tenant.locale?.timezone ?? "UTC"}`,
  ];
  // Every service of the product is a compose service, and the box's own paths and
  // images are what the service block of compose.yml interpolates (`src/install/render-compose.mjs`).
  if (stack) {
    lines.push(...stack.lines);
    profiles.push(...stack.profiles);
  }
  if (profiles.length) lines.push(`COMPOSE_PROFILES=${profiles.join(",")}`);
  lines.push("");
  return lines.join("\n");
}

/**
 * @param {{ repoRoot: string, tenant: string, target?: string, out?: string, preflight?: boolean }} args
 * @param {(line: string) => void} [log]
 */
export async function runRender({ repoRoot, tenant: tenantId, target = "all", out, preflight = false }, log = console.log) {
  const { tenant, tenantDir: resolvedTenantDir } = resolveTenant(tenantId);
  const outDir = out ?? defaultOutDir(tenantId);
  mkdirSync(outDir, { recursive: true });

  // render-env.mjs's own `renderSecrets` has no flag for where a credential's real file lives;
  // this env var is the thin wrapper added instead of editing that module, so a test (or
  // an operator with a non-default clients layout) can point it elsewhere without ever needing
  // this CLI to accept a raw credential path on its own command line.
  const clientsDir = installClientsDir();

  // Before anything is written: passkeys made on another domain would stop working (`passkey-domain.mjs`). A preflight renders into a scratch directory, so it reads the real state.
  await assertPasskeyDomain(tenant, { stateDir: preflight ? defaultOutDir(tenantId) : outDir, credentialDir: join(clientsDir, tenant.id) });

  const wrote = [];

  if (target === "librechat" || target === "all") {
    const path = join(outDir, "librechat.yaml");
    writeFileSync(path, renderLibrechat(tenant, { agentIds: rememberedAgentIds(outDir), subscriptionProxyPort: subscriptionProxyPort() }));
    wrote.push(path);
    // A per-user OAuth server backed by a REGISTERED client (a vendor app someone
    // has to create and paste this URL into) is the only case where printing a redirect
    // URL is actionable: a Dynamic Client Registration server (an `oauth` server with no client id, such as a hosted meetings or Jira server)
    // registers its own client at first use and needs no console edit. The value is the
    // callback LibreChat will actually send: the tenant's pinned `auth.redirectUri` when
    // set, otherwise exactly what the fork derives from `DOMAIN_SERVER` (`https://` + the
    // tenant domain, the env template's `domain` value) plus the server name - mirrored
    // from `packages/api/src/mcp/oauth/handler.ts:1558-1563` in the fork.
    for (const server of tenant.servers) {
      const auth = server.auth;
      if (auth.kind !== "oauth") continue;
      if (!auth.authorizationUrl && !auth.tokenUrl && !auth.clientIdRef) continue;
      const effective = auth.redirectUri ?? `https://${tenant.domain}/api/mcp/${server.name}/oauth/callback`;
      log(`oauth redirect URL to register for ${server.name}: ${effective}`);
    }
  }

  if (target === "access" || target === "env" || target === "all") wrote.push(writeLiveAccess(tenant, outDir));

  if (target === "env" || target === "all") {
    const envPath = join(outDir, "librechat.env");
    writeFileSync(envPath, renderEnv(tenant, { agentIds: rememberedAgentIds(outDir) }));
    wrote.push(envPath);
    // `preflight` renders to see whether a change would render (the Settings service asks before it commits anything),
    // so it writes no credential: `secrets.env` is the one file that would hold a value in the clear.
    if (!preflight) {
      ensureSettingsKey(tenant, clientsDir);
      ensurePlanningKey(tenant, clientsDir);
      ensureOidcSessionSecret(tenant, clientsDir);
      const { path: secretsPath } = renderSecrets(tenant, { clientsDir, outDir });
      wrote.push(secretsPath);
    }
  }

  if (target === "env" || target === "compose" || target === "all") {
    // Interpolation variables for deploy/compose/compose.yml: where the rendered files are, where
    // the data lives, which overlay image to run. `docker compose --env-file` reads this one; the
    // two files above reach the CONTAINER through the service's `env_file:` instead, which is
    // the distinction that decides whether a variable is seen by compose or by LibreChat.
    const imagePath = join(outDir, "image");
    const image = existsSync(imagePath) ? readFileSync(imagePath, "utf8").trim() : "vera-librechat:tenant";
    const data = process.env.VERA_DATA ?? defaultDataDir(tenant);
    const pushState = process.env.VERA_PUSH_STATE ?? defaultPushStateDir(tenant);
    // Before the service credential copies below: the budget guard is given the management key this makes.
    // The subscription proxy's config and persisted sign-ins.
    // `preflight` writes no credential, and the keys and the config hold two.
    if (!preflight) wrote.push(...renderSubscriptionProxy(tenant, { clientsDir, outDir, data }));
    // The install's own variables and rendered files.
    // The files of the servers the install hosts (the accounts, OpenWA's and Telegram's settings); the copies of each service's credentials are the compose render's.
    if (!preflight) wrote.push(...renderHosted(tenant, { outDir, data, clientsDir }));
    const home = homedir();
    const where = { home, tenantDir: resolvedTenantDir, clientsDir, installEnv: installEnvFile() };
    if (!preflight) ensureAskKeys(tenant, { outDir });
    const stack = composeProfileLines(tenant, { ...where, env: process.env, values: serviceValues(tenant, where), outDir, data });
    wrote.push(...renderComposeProfile(tenant, { outDir, home, svcHome: stack.svcHome, data, pushState, clientsDir, services: stack.services, preflight }));
    const composeEnv = composeEnvContent(tenant, { outDir, repoRoot, image, data, pushState, stack });
    const composeEnvPath = join(outDir, "compose.env");
    // 0600: it carries the database password (the interpolation file is the administrator's, never mounted into a service).
    writeFileSync(composeEnvPath, composeEnv, { mode: 0o600 });
    chmodSync(composeEnvPath, 0o600);
    // A head that mounts a checkout reads the guide's references from it; an install's copy already has them (the image made them).
    if (!preflight && tenant.skillTrees?.head !== false) writeGuide(repoRoot);
    // The bind-mount source has to exist before compose starts, or docker creates it root-owned.
    mkdirSync(join(outDir, "skills-none"), { recursive: true });
    if (tenant.features.skills) mkdirSync(skillsDirFor(tenant, stack.svcHome), { recursive: true });
    mkdirSync(tenant.features.artifacts ? artifactsDirFor(tenant) : join(outDir, "artifacts-none"), { recursive: true });
    // The services' home is read-only in the Settings container, which finds the directory made by the installer's render.
    try {
      mkdirSync(bedrockDirFor(tenant, outDir, stack), { recursive: true });
    } catch (error) {
      if (!["ENOENT", "EROFS", "EACCES"].includes(error?.code)) throw error;
    }
    wrote.push(composeEnvPath);
  }

  if (target === "avatars" || target === "all") {
    // The PNGs the sync uploads to each agent, under the tenant's own build dir (gitignored):
    // `sync-agents.mjs` reads `<tenantDir>/build/avatars/<voice>.png`.
    const tenantDir = resolvedTenantDir;
    const { avatars, outDir: avatarsOut } = await renderAvatars(tenant, { tenantDir, outDir: join(tenantDir, "build") });
    wrote.push(...avatars.map((id) => join(avatarsOut, "avatars", `${id}.png`)));
  }

  if (!preflight && (target === "env" || target === "all")) rememberPasskeyDomain(tenant, outDir);

  for (const path of wrote) log(`wrote ${path}`);
  return { outDir, wrote };
}
