// What each service of the installation is given, computed from the tenant (LOR-368, LOR-641, LOR-1126): which services run (`UNITS`, `featuresFromTenant`), on which ports, with which
// credential files and settings (`mergeValues`). The compose install renders its services from these (`packages/install/service-spec.mjs`), so a port, a token file or a retention changed
// in the tenant file reaches a container exactly as it reaches every other reader of the same function.
//
// A path under the invoking user's home is written `%h/...` (the home placeholder `service-spec.mjs` expands to the install's own home), so the values do not depend on which
// user's checkout computed them.
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import { resolveCredentialPath } from "./render-env.mjs";
import { clientsDir as installClientsDir, installEnvFile, tenantDirFor } from "./install.mjs";
import { ARTIFACTS_CREDENTIAL, DEFAULT_SETTINGS_PORT, loopbackServerPort } from "./tenant.mjs";
import { BROWSER_LIVE_PORT } from "./browser-live.mjs";
import { MEMORY_GATE_PORT } from "../memory/gate-key.mjs";
import { DEFAULT_BROKER_PORT } from "./broker-key.mjs";
import { DEFAULT_ARTIFACTS_PORT, artifactsBaseUrlFor, artifactsPortFor } from "./artifacts-config.mjs";
import { artifactsDirFor } from "./artifacts-dir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// One row per service the product owns. `feature` is the key in `values.features` that gates
// whether the service runs at all; a tenant that disables a feature never gets it. `output` is the service's name as the install knows it
// (`assistant-<name>.service`, or `.timer` for the schedule of a job): `serviceOfUnit` in `packages/install/service-spec.mjs` turns it into the compose service.
export const UNITS = [
  { feature: "dispatch", output: "assistant-dispatch.service" },
  { feature: "escalation", output: "assistant-escalation.service" },
  { feature: "browserBroker", output: "assistant-browser-broker.service" },
  // LOR-444: web search / deep research. Always on, no tenant flag - see
  // UNIT_TENANT_FEATURE below, which maps it to no flag at all.
  { feature: "websearch", output: "assistant-websearch.service" },
  { feature: "budgetGuard", output: "assistant-budget-guard.service" },
  { feature: "budgetGuard", output: "assistant-budget-guard.timer" },
  // LOR-784: the hourly reap of finished runs' worktrees, a `.timer`-triggered oneshot that runs wherever dispatch does.
  { feature: "reap", output: "assistant-reap.service" },
  { feature: "reap", output: "assistant-reap.timer" },
  // LOR-783: the installation's own check, a `.timer`-triggered oneshot: it pushes the owner when something stops working and when it works again.
  { feature: "selfMonitor", output: "assistant-self-monitor.service" },
  { feature: "selfMonitor", output: "assistant-self-monitor.timer" },
  // LOR-497: the self-learning skills service. Gated by `features.skills` (default false).
  { feature: "skills", output: "assistant-skills.service" },
  // LOR-560: the scheduled-run notifier and the watch server, each behind its own tenant flag
  // (default false).
  { feature: "routineNotify", output: "assistant-routine-notify.service" },
  { feature: "watch", output: "assistant-watch.service" },
  // LOR-545: the pages server (saved drafts and documents), behind its own tenant flag (default false).
  { feature: "pages", output: "assistant-pages.service" },
  // LOR-649: the artifacts service (the one writer of the artifacts directory, HTTP API and MCP), behind `features.artifacts` (default false).
  { feature: "artifacts", output: "assistant-artifacts.service" },
  // LOR-601: the live reader behind the head's browser panel, behind its own tenant flag (default false).
  { feature: "browserPanel", output: "assistant-browser-live.service" },
  // LOR-634: the Settings service behind the head's Settings area, behind `features.settings` (default false).
  { feature: "settings", output: "assistant-settings.service" },
  // LOR-1149: the secrets broker, which hands out the machine keys as short-lived leases. It runs wherever the Settings service does (UNIT_TENANT_FEATURE maps it to `features.settings`): the keys are the
  // ones Settings makes, and a tenant with no Settings has none to lease.
  { feature: "secretsBroker", output: "assistant-secrets-broker.service" },
  // LOR-638: the memory gate between every agent and Hindsight, behind `features.memory`.
  { feature: "memoryGate", output: "assistant-memory-gate.service" },
];

// Bridges a unit's own `feature` key above (this module's private naming) to the tenant schema's own `FeaturesSchema` field (LOR-397).
// `websearch` (LOR-444) has no tenant flag at all: it runs regardless of every other feature, so it maps to `null` ("always enabled") rather than a
// tenant field name. `doctor` (`packages/cli/lib/doctor.mjs`) imports this same map rather than keeping its own copy, so the two never drift.
export const UNIT_TENANT_FEATURE = {
  dispatch: "dispatch",
  escalation: "escalation",
  browserBroker: "browser",
  websearch: null,
  budgetGuard: "budgetGuard",
  reap: "dispatch",
  selfMonitor: "selfMonitor",
  skills: "skills",
  routineNotify: "routineNotify",
  watch: "watch",
  pages: "pages",
  artifacts: "artifacts",
  browserPanel: "browserPanel",
  settings: "settings",
  secretsBroker: "settings",
  memoryGate: "memory",
};

/** Translates a real tenant's `features` into this module's own `values.features` shape via
 * `UNIT_TENANT_FEATURE`, so `mergeValues(.., tenant)` reads the tenant's actual per-flag choices
 * instead of the always-on defaults. */
export function featuresFromTenant(tenant) {
  const out = {};
  for (const [unitFeature, tenantField] of Object.entries(UNIT_TENANT_FEATURE)) {
    out[unitFeature] = tenantField === null ? true : Boolean(tenant.features[tenantField]);
  }
  // The budget guard reads the windows of a person's Claude or ChatGPT plan and the per-user allowance: a tenant with neither has nothing for it to
  // measure, so its `features.budgetGuard` flag (if left on by mistake) must never produce a service that would only log `unmeasured`.
  const windows = tenant.models?.providers?.some((provider) => provider.kind === "subscription") === true || Boolean(tenant.spend?.perUser);
  out.budgetGuard = out.budgetGuard && windows;
  return out;
}

// The repo root, expressed relative to the invoking user's home directory whenever it lives
// there (it always does in practice: the tenant contract puts checkouts under `~`), so the
// values keep using `%h` for the home directory instead of baking in an absolute path
// that would break the moment the box gets a different username or a fresh home mount.
export function defaultRepoRoot() {
  const repoRoot = resolve(HERE, "..", "..");
  const home = homedir();
  if (repoRoot === home) return "%h";
  if (repoRoot.startsWith(home + sep)) return `%h/${relative(home, repoRoot)}`;
  return repoRoot;
}

export function defaultValues() {
  return {
    tenant: undefined,
    repo: defaultRepoRoot(),
    // 8324 and 8325 are the watch and pages servers' own defaults (`packages/watch-mcp/server.mjs`,
    // `packages/pages-mcp/server.mjs`); a tenant's `watch` / `pages` server entry overrides them
    // in `mergeValues`.
    ports: { dispatch: 8319, escalation: 8321, broker: 8322, websearch: 8320, skills: 8323, watch: 8324, pages: 8325, live: BROWSER_LIVE_PORT, artifacts: DEFAULT_ARTIFACTS_PORT, settings: DEFAULT_SETTINGS_PORT, secretsBroker: DEFAULT_BROKER_PORT, memoryGate: MEMORY_GATE_PORT },
    // routineNotify and watch default off even here: their units need an inbox user a bare
    // values object does not carry, so a caller that forces them on must pass a tenant.
    features: { dispatch: true, escalation: true, browserBroker: true, websearch: true, budgetGuard: true, reap: true, selfMonitor: false, skills: true, routineNotify: false, watch: false, pages: false, artifacts: false, browserPanel: false, settings: false, secretsBroker: false, memoryGate: false },
  };
}

// A path under the invoking user's home keeps `%h`, for the same reason `defaultRepoRoot` does.
function unitPath(absolute) {
  const home = homedir();
  return absolute.startsWith(home + sep) ? `%h/${relative(home, absolute)}` : absolute;
}

// What the two LOR-560 units need beyond a flag, resolved from the tenant: the notifier runs one pass per inbox sender and the
// watcher posts each alert as the user it belongs to, both resolving the sender and its token from the tenant itself (LOR-637),
// so the unit pins neither (the two values are rendered empty). For watch, its port and bearer file.
function postingAs(tenant, features) {
  const out = {};
  if (!features.routineNotify && !features.watch) return out;
  const clientsDir = installClientsDir();
  if ((tenant.inbox?.senders ?? []).length === 0) throw new Error("the tenant has no inbox.senders, so there is nothing to post as");
  out.ownerUserId = "";
  out.inboxTokenFile = "";
  if (features.watch) {
    const server = tenant.servers.find((s) => s.name === "watch");
    const port = server && loopbackServerPort(server);
    if (!port || !tenant.credentials.WATCH_API_KEY) throw new Error("features.watch needs a `watch` server on http://127.0.0.1:<port>/mcp and the WATCH_API_KEY credential");
    out.watchPort = port;
    out.watchTokenFile = unitPath(resolveCredentialPath(clientsDir, tenant, tenant.credentials.WATCH_API_KEY));
  }
  return out;
}

// What the pages unit needs beyond a flag: its port and bearer file, from the `pages` server
// entry and the `PAGES_API_KEY` credential. It posts nothing, so unlike the two above it needs
// no inbox user.
function servingPages(tenant, features) {
  if (!features.pages) return {};
  const server = tenant.servers.find((s) => s.name === "pages");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials.PAGES_API_KEY) throw new Error("features.pages needs a `pages` server on http://127.0.0.1:<port>/mcp and the PAGES_API_KEY credential");
  const clientsDir = installClientsDir();
  return { pagesPort: port, pagesTokenFile: unitPath(resolveCredentialPath(clientsDir, tenant, tenant.credentials.PAGES_API_KEY)) };
}

// What the artifacts unit needs beyond a flag (LOR-649): its port and bearer file from the `artifacts`
// server entry and the `ARTIFACTS_API_KEY` credential, the directory it writes (the same one the head
// mounts and the push watcher reads: `artifactsDirFor`), and the settings of the `artifacts:` block.
function servingArtifacts(tenant, features) {
  if (!features.artifacts) return {};
  const server = tenant.servers.find((s) => s.name === "artifacts");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials[ARTIFACTS_CREDENTIAL]) throw new Error(`features.artifacts needs an \`artifacts\` server on http://127.0.0.1:<port>/mcp and the ${ARTIFACTS_CREDENTIAL} credential`);
  const clientsDir = installClientsDir();
  return {
    artifactsPort: artifactsPortFor(tenant),
    artifactsTokenFile: unitPath(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ARTIFACTS_CREDENTIAL])),
    artifactsDir: unitPath(artifactsDirFor(tenant)),
    artifactsBaseUrl: artifactsBaseUrlFor(tenant),
    artifactsRetentionDays: tenant.artifacts?.retentionDays ?? 14,
    artifactsMaxBytes: tenant.artifacts?.maxBytes ?? 33554432,
  };
}

export function mergeValues(overrides = {}, tenant) {
  const base = defaultValues();
  const tenantFeatures = tenant ? featuresFromTenant(tenant) : {};
  const features = { ...base.features, ...tenantFeatures, ...overrides.features };
  const posting = tenant ? postingAs(tenant, features) : {};
  const pages = tenant ? servingPages(tenant, features) : {};
  const artifacts = tenant ? servingArtifacts(tenant, features) : {};
  const tenantId = overrides.tenant ?? tenant?.id ?? base.tenant;
  if (!tenantId) throw new Error("service-values: no tenant: pass a loaded tenant or values.tenant");
  return {
    tenant: tenantId,
    repo: overrides.repo ?? base.repo,
    // Under `%h` when under the home directory, like every other path here.
    tenantDir: unitPath(overrides.tenantDir ?? tenantDirFor(tenantId)),
    clientsDir: unitPath(overrides.clientsDir ?? installClientsDir()),
    // The install's settings file, so a service sees the same
    // `ASSISTANT_PUSH_STATE` and the rest as the CLI that rendered it.
    installEnv: unitPath(overrides.installEnv ?? installEnvFile()),
    ports: { ...base.ports, ...(tenant?.dispatch?.port ? { dispatch: tenant.dispatch.port } : {}), ...(tenant?.skills?.port ? { skills: tenant.skills.port } : {}), ...(tenant?.settings?.port ? { settings: tenant.settings.port } : {}), ...(posting.watchPort ? { watch: posting.watchPort } : {}), ...(pages.pagesPort ? { pages: pages.pagesPort } : {}), ...(artifacts.artifactsPort ? { artifacts: artifacts.artifactsPort } : {}), ...overrides.ports },
    features,
    ownerUserId: overrides.ownerUserId ?? posting.ownerUserId,
    inboxTokenFile: overrides.inboxTokenFile ?? posting.inboxTokenFile,
    watchTokenFile: overrides.watchTokenFile ?? posting.watchTokenFile,
    pagesTokenFile: overrides.pagesTokenFile ?? pages.pagesTokenFile,
    artifactsTokenFile: overrides.artifactsTokenFile ?? artifacts.artifactsTokenFile,
    artifactsDir: overrides.artifactsDir ?? artifacts.artifactsDir,
    artifactsBaseUrl: overrides.artifactsBaseUrl ?? artifacts.artifactsBaseUrl,
    artifactsRetentionDays: overrides.artifactsRetentionDays ?? artifacts.artifactsRetentionDays,
    artifactsMaxBytes: overrides.artifactsMaxBytes ?? artifacts.artifactsMaxBytes,
  };
}
