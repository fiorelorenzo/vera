// What each service of the installation is given, computed from the tenant: which services run (`SERVICE_FEATURE`, `featuresFromTenant`), on which ports, with which
// credential files and settings (`mergeValues`). The compose install renders its services from these (`src/install/service-spec.mjs`), so a port, a token file or a retention changed
// in the tenant file reaches a container exactly as it reaches every other reader of the same function.
import { resolveCredentialPath } from "../render/render-env.mjs";
import { clientsDir as installClientsDir } from "./install.mjs";
import { ARTIFACTS_CREDENTIAL, DEFAULT_CODE_PORT, DEFAULT_CODE_READER_PORT, DEFAULT_PLANNING_PORT, DEFAULT_SETTINGS_PORT, WORKSPACE_CREDENTIAL, loopbackServerPort } from "./tenant.mjs";
import { BROWSER_LIVE_PORT } from "./browser-live.mjs";
import { MEMORY_GATE_PORT } from "../services/memory-gate/gate-key.mjs";
import { DEFAULT_BROKER_PORT } from "../secrets/broker-key.mjs";
import { DEFAULT_ARTIFACTS_PORT, artifactsBaseUrlFor, artifactsPortFor } from "./artifacts-config.mjs";
import { artifactsDirFor } from "./artifacts-dir.mjs";
import { workspaceDirFor } from "./workspace-dir.mjs";

/**
 * One row per service the product owns, in start order: the compose service's name, and the tenant's own `features` flag that gates it. A tenant that disables the flag never gets
 * the service. `null` is a service no flag gates: web search runs whatever else is on. `src/install/service-spec.mjs` holds what each one runs.
 */
export const SERVICE_FEATURE = {
  escalation: "escalation",
  "browser-broker": "browser",
  websearch: null,
  // The address of every request-only service (`src/install/lazy-services.mjs`): web search is always on, so this is too, and it holds the address of whichever of the others the tenant runs.
  activator: null,
  "budget-guard": "budgetGuard",
  // The installation's own check: it pushes the owner when something stops working and when it works again.
  "self-monitor": "selfMonitor",
  skills: "skills",
  "routine-notify": "routineNotify",
  watch: "watch",
  pages: "pages",
  projects: "projects",
  // Plans: a tick takes in each answer and starts the turn, so it runs for as long as its flag is on.
  planning: "planning",
  workspace: "workspace",
  // The way out of a workspace run: one proxy for each person whose runs reach the public internet, on a socket of its own. It runs wherever the workspace does.
  "sandbox-egress": "workspace",
  artifacts: "artifacts",
  "browser-live": "browserPanel",
  settings: "settings",
  // The secrets broker hands out the machine keys as short-lived leases. It runs wherever the Settings service does: the keys are the ones Settings makes, and a tenant with no Settings has none to lease.
  "secrets-broker": "settings",
  "memory-gate": "memory",
  // Vera Code: always on with its flag, since the tracker wants an answer within seconds (docs/develop/servers/code.md).
  code: "code",
  // The copies of the linked repositories and the reading of them (docs/develop/servers/code-reader.md).
  "code-reader": "codeReader",
};

/** The tenant's `features` flags that gate a service of `SERVICE_FEATURE`, read from a real tenant (`mergeValues(.., tenant)` reads the tenant's own choice, not the always-on defaults). */
export function featuresFromTenant(tenant) {
  const out = {};
  for (const flag of Object.values(SERVICE_FEATURE)) if (flag !== null) out[flag] = Boolean(tenant.features[flag]);
  // The budget guard reads the windows of a person's Claude or ChatGPT plan and the per-user allowance: a tenant with neither has nothing for it to
  // measure, so its `features.budgetGuard` flag (if left on by mistake) must never produce a service that would only log `unmeasured`.
  const windows = tenant.models?.providers?.some((provider) => provider.kind === "subscription") === true || Boolean(tenant.spend?.perUser);
  out.budgetGuard = out.budgetGuard && windows;
  return out;
}

export function defaultValues() {
  return {
    tenant: undefined,
    // 8324 and 8325 are the watch and pages servers' own defaults (`src/services/watch/server.mjs`,
    // `src/services/pages/server.mjs`); a tenant's `watch` / `pages` server entry overrides them
    // in `mergeValues`.
    ports: { escalation: 8321, broker: 8322, websearch: 8320, skills: 8323, watch: 8324, pages: 8325, projects: 8335, workspace: 8330, live: BROWSER_LIVE_PORT, artifacts: DEFAULT_ARTIFACTS_PORT, settings: DEFAULT_SETTINGS_PORT, secretsBroker: DEFAULT_BROKER_PORT, memoryGate: MEMORY_GATE_PORT, code: DEFAULT_CODE_PORT, codeReader: DEFAULT_CODE_READER_PORT },
    // routineNotify and watch default off even here: their services need an inbox user a bare
    // values object does not carry, so a caller that forces them on must pass a tenant.
    features: { escalation: true, browser: true, budgetGuard: true, selfMonitor: false, skills: true, routineNotify: false, watch: false, pages: false, projects: false, workspace: false, artifacts: false, browserPanel: false, settings: false, memory: false, code: false, codeReader: false, codeChecks: false },
  };
}

// What the notifier and the watcher services need beyond a flag, resolved from the tenant: the notifier runs one pass per inbox sender and the
// watcher posts each alert as the user it belongs to, both resolving the sender and its token from the tenant itself,
// so the service pins neither (the two values are rendered empty). For watch, its port and bearer file.
function postingAs(tenant, features, clientsDir) {
  const out = {};
  if (!features.routineNotify && !features.watch) return out;
  if ((tenant.inbox?.senders ?? []).length === 0) throw new Error("the tenant has no inbox.senders, so there is nothing to post as");
  out.ownerUserId = "";
  out.inboxTokenFile = "";
  if (features.watch) {
    const server = tenant.servers.find((s) => s.name === "watch");
    const port = server && loopbackServerPort(server);
    if (!port || !tenant.credentials.WATCH_API_KEY) throw new Error("features.watch needs a `watch` server on http://127.0.0.1:<port>/mcp and the WATCH_API_KEY credential");
    out.watchPort = port;
    out.watchTokenFile = resolveCredentialPath(clientsDir, tenant, tenant.credentials.WATCH_API_KEY);
  }
  return out;
}

// What the pages service needs beyond a flag: its port and bearer file, from the `pages` server
// entry and the `PAGES_API_KEY` credential. It posts nothing, so unlike the two above it needs
// no inbox user.
function servingPages(tenant, features, clientsDir) {
  if (!features.pages) return {};
  const server = tenant.servers.find((s) => s.name === "pages");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials.PAGES_API_KEY) throw new Error("features.pages needs a `pages` server on http://127.0.0.1:<port>/mcp and the PAGES_API_KEY credential");
  return { pagesPort: port, pagesTokenFile: resolveCredentialPath(clientsDir, tenant, tenant.credentials.PAGES_API_KEY) };
}

// What the projects service needs beyond a flag: its port and bearer file, from the `projects` server entry and the
// `PROJECTS_API_KEY` credential.
function servingProjects(tenant, features, clientsDir) {
  if (!features.projects) return {};
  const server = tenant.servers.find((s) => s.name === "projects");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials.PROJECTS_API_KEY) throw new Error("features.projects needs a `projects` server on http://127.0.0.1:<port>/mcp and the PROJECTS_API_KEY credential");
  return { projectsPort: port, projectsTokenFile: resolveCredentialPath(clientsDir, tenant, tenant.credentials.PROJECTS_API_KEY) };
}

// What the planning service needs beyond a flag: its port and bearer file, from the `planning` server entry and the
// `PLANNING_API_KEY` credential.
function servingPlanning(tenant, features, clientsDir) {
  if (!features.planning) return {};
  const server = tenant.servers.find((s) => s.name === "planning");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials.PLANNING_API_KEY) throw new Error("features.planning needs a `planning` server on http://127.0.0.1:<port>/mcp and the PLANNING_API_KEY credential");
  return { planningPort: port, planningTokenFile: resolveCredentialPath(clientsDir, tenant, tenant.credentials.PLANNING_API_KEY) };
}

// What the workspace service needs beyond a flag: its port and bearer file from the `workspace` server entry and the
// `WORKSPACE_API_KEY` credential, and the directory it keeps every person's files in (`workspaceDirFor`).
function servingWorkspace(tenant, features, clientsDir) {
  if (!features.workspace) return {};
  const server = tenant.servers.find((s) => s.name === "workspace");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials[WORKSPACE_CREDENTIAL]) throw new Error(`features.workspace needs a \`workspace\` server on http://127.0.0.1:<port>/mcp and the ${WORKSPACE_CREDENTIAL} credential`);
  return { workspacePort: port, workspaceTokenFile: resolveCredentialPath(clientsDir, tenant, tenant.credentials[WORKSPACE_CREDENTIAL]), workspaceDir: workspaceDirFor(tenant) };
}

// What the artifacts service needs beyond a flag: its port and bearer file from the `artifacts`
// server entry and the `ARTIFACTS_API_KEY` credential, the directory it writes (the same one the head
// mounts and the push watcher reads: `artifactsDirFor`), and the settings of the `artifacts:` block.
function servingArtifacts(tenant, features, clientsDir) {
  if (!features.artifacts) return {};
  const server = tenant.servers.find((s) => s.name === "artifacts");
  const port = server && loopbackServerPort(server);
  if (!port || !tenant.credentials[ARTIFACTS_CREDENTIAL]) throw new Error(`features.artifacts needs an \`artifacts\` server on http://127.0.0.1:<port>/mcp and the ${ARTIFACTS_CREDENTIAL} credential`);
  return {
    artifactsPort: artifactsPortFor(tenant),
    artifactsTokenFile: resolveCredentialPath(clientsDir, tenant, tenant.credentials[ARTIFACTS_CREDENTIAL]),
    artifactsDir: artifactsDirFor(tenant),
    artifactsBaseUrl: artifactsBaseUrlFor(tenant),
    artifactsRetentionDays: tenant.artifacts?.retentionDays ?? 14,
    artifactsMaxBytes: tenant.artifacts?.maxBytes ?? 33554432,
  };
}

export function mergeValues(overrides = {}, tenant) {
  const base = defaultValues();
  const tenantFeatures = tenant ? featuresFromTenant(tenant) : {};
  const features = { ...base.features, ...tenantFeatures, ...overrides.features };
  const clientsDir = overrides.clientsDir ?? installClientsDir();
  const posting = tenant ? postingAs(tenant, features, clientsDir) : {};
  const pages = tenant ? servingPages(tenant, features, clientsDir) : {};
  const artifacts = tenant ? servingArtifacts(tenant, features, clientsDir) : {};
  const projects = tenant ? servingProjects(tenant, features, clientsDir) : {};
  const planning = tenant ? servingPlanning(tenant, features, clientsDir) : {};
  const workspace = tenant ? servingWorkspace(tenant, features, clientsDir) : {};
  const tenantId = overrides.tenant ?? tenant?.id ?? base.tenant;
  if (!tenantId) throw new Error("service-values: no tenant: pass a loaded tenant or values.tenant");
  return {
    tenant: tenantId,
    ports: { ...base.ports, ...(tenant?.skills?.port ? { skills: tenant.skills.port } : {}), ...(tenant?.settings?.port ? { settings: tenant.settings.port } : {}), ...(tenant?.code?.port ? { code: tenant.code.port } : {}), ...(tenant?.codeReader?.port ? { codeReader: tenant.codeReader.port } : {}), ...(posting.watchPort ? { watch: posting.watchPort } : {}), ...(pages.pagesPort ? { pages: pages.pagesPort } : {}), ...(projects.projectsPort ? { projects: projects.projectsPort } : {}), ...(planning.planningPort ? { planning: planning.planningPort } : {}), ...(workspace.workspacePort ? { workspace: workspace.workspacePort } : {}), ...(artifacts.artifactsPort ? { artifacts: artifacts.artifactsPort } : {}), ...overrides.ports },
    features,
    ownerUserId: overrides.ownerUserId ?? posting.ownerUserId,
    inboxTokenFile: overrides.inboxTokenFile ?? posting.inboxTokenFile,
    watchTokenFile: overrides.watchTokenFile ?? posting.watchTokenFile,
    pagesTokenFile: overrides.pagesTokenFile ?? pages.pagesTokenFile,
    projectsTokenFile: overrides.projectsTokenFile ?? projects.projectsTokenFile,
    planningTokenFile: overrides.planningTokenFile ?? planning.planningTokenFile,
    workspaceTokenFile: overrides.workspaceTokenFile ?? workspace.workspaceTokenFile,
    workspaceDir: overrides.workspaceDir ?? workspace.workspaceDir,
    artifactsTokenFile: overrides.artifactsTokenFile ?? artifacts.artifactsTokenFile,
    artifactsDir: overrides.artifactsDir ?? artifacts.artifactsDir,
    artifactsBaseUrl: overrides.artifactsBaseUrl ?? artifacts.artifactsBaseUrl,
    artifactsRetentionDays: overrides.artifactsRetentionDays ?? artifacts.artifactsRetentionDays,
    artifactsMaxBytes: overrides.artifactsMaxBytes ?? artifacts.artifactsMaxBytes,
  };
}
