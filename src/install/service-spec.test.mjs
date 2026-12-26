import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";
import { SERVICE_FEATURE } from "../tenant/service-values.mjs";
import { buildTenant, tenantFiles } from "./scaffold.mjs";
import { MANAGEMENT_KEY_FILE } from "../providers/subscription-proxy.mjs";
import { SERVICES, credentialEntriesOf, enabledServices, serviceSpec, serviceValues } from "./service-spec.mjs";
import { SCHEDULES } from "./schedule.mjs";
import { ACTIVATOR_PORT, LAZY_CONTAINERS, LAZY_SERVICES, backendPortOf, lazyTargets } from "./lazy-services.mjs";

const HOME = "/srv/vera/home";
const REPO = "/opt/vera";
const WHERE = { repo: REPO, home: HOME, tenantDir: `${HOME}/.config/vera/tenants/vera`, clientsDir: `${HOME}/.config/vera/credentials`, installEnv: `${HOME}/.config/vera/install.env` };

/** The full preset plus the skills service (it needs a repository of its own: no preset turns it on). Memory is in the preset: the scaffold makes its servers and its key. */
function fullTenant(over = {}) {
  const tenant = buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test", features: "full", browserEgress: ["example.com"], ...over });
  // The budget guard runs where there is a window to read: a per-user allowance is one.
  tenant.spend = { perUser: { start: 5_000_000, refill: 5_000_000, interval: { value: 1, unit: "days" } } };
  if (tenant.features.browser) {
    tenant.features.code = true;
    tenant.features.skills = true;
    tenant.skills = {};
    tenant.credentials.SKILLS_API_KEY = "skills.token";
    // Off in every preset: turned on by hand, with its server and key, as an administrator does.
    tenant.features.projects = true;
    tenant.credentials.PROJECTS_API_KEY = "projects.token";
    tenant.servers.push({ name: "projects", transport: { kind: "streamable-http", url: "http://127.0.0.1:8335/mcp" }, auth: { kind: "header", header: "Authorization", ref: "PROJECTS_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "list_projects", args: {} }, chatMenu: false, timeout: 60000, identity: tenant.id });
    tenant.voices.find((v) => v.id === "chat").servers.push("projects");
    tenant.features.planning = true;
    tenant.credentials.PLANNING_API_KEY = "planning.token";
    tenant.servers.push({ name: "planning", transport: { kind: "streamable-http", url: "http://127.0.0.1:8338/mcp" }, auth: { kind: "header", header: "Authorization", ref: "PLANNING_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "plan_status", args: {} }, chatMenu: false, timeout: 60000, identity: tenant.id });
    tenant.voices.find((v) => v.id === "chat").servers.push("planning");
    tenant.features.codeReader = true;
    tenant.credentials.CODE_READER_API_KEY = "code-reader.token";
  }
  const dir = mkdtempSync(join(tmpdir(), "service-spec-"));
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

test("every service the product runs has a container definition, and the other way round", () => {
  const tenant = fullTenant();
  const values = serviceValues(tenant, WHERE);
  const wanted = Object.keys(SERVICE_FEATURE);
  assert.deepEqual([...wanted].sort(), Object.keys(SERVICES).sort());
  assert.deepEqual(enabledServices(values).sort(), [...wanted].sort(), "the full preset plus skills turns every service on");
});

test("the subscription proxy is a container of the compose project with no `SERVICE_FEATURE` row and no `SERVICES` entry, its profile comes from its feature flag", () => {
  assert.ok(!("subscription-proxy" in SERVICE_FEATURE));
  assert.ok(!("subscription-proxy" in SERVICES));
});

test("the budget guard is given the proxy's management key as a credential file, only when the proxy runs", () => {
  const on = fullTenant();
  on.features.subscriptionProxy = true;
  assert.ok(credentialEntriesOf("budget-guard", on).some((e) => e.file === MANAGEMENT_KEY_FILE));
  on.features.subscriptionProxy = false;
  assert.ok(!credentialEntriesOf("budget-guard", on).some((e) => e.file === MANAGEMENT_KEY_FILE));
});

test("with checks on, the code reader is given the check key and never the workspace service's bearer", () => {
  const tenant = fullTenant();
  tenant.features.codeChecks = true;
  const files = (service) => credentialEntriesOf(service, tenant).map((entry) => entry.file);
  assert.deepEqual(files("code-reader"), ["code-check.key", "code-reader.token", "model-relay.key"]);
  assert.ok(files("workspace").includes("code-check.key"));
  tenant.features.codeChecks = false;
  assert.deepEqual(files("code-reader"), ["code-reader.token", "model-relay.key"]);
});

test("the budget guard is given the database's password, which it reads the spend ledger and the accounts with", () => {
  const tenant = fullTenant();
  assert.ok(credentialEntriesOf("budget-guard", tenant).some((e) => e.ref === "MONGO_PASSWORD"));
  const spec = serviceSpec("budget-guard", serviceValues(tenant, WHERE), { repo: REPO, home: HOME });
  assert.ok(spec.env.MONGO_PASSWORD_FILE.endsWith(`/${tenant.credentials.MONGO_PASSWORD}`));
});

test("a tenant that turns features off runs only what is left: the always-on websearch and the activator that holds its address, and the timers it kept", () => {
  const minimal = fullTenant({ features: "minimal" });
  assert.deepEqual(enabledServices(serviceValues(minimal, WHERE)), ["websearch", "activator"]);
});

test("the budget guard runs from the services image", () => {
  const values = serviceValues(fullTenant(), WHERE);
  assert.equal(serviceSpec("budget-guard", values, { repo: REPO, home: HOME }).image, "services", "it only reads limit windows and spend: no coding agent in its image");
  assert.equal(serviceSpec("escalation", values, { repo: REPO, home: HOME }).image, "services");
  assert.equal(serviceSpec("websearch", values, { repo: REPO, home: HOME }).image, "services", "so it needs no coding agent in its image");
  assert.equal(serviceSpec("browser-broker", values, { repo: REPO, home: HOME }).docker, true);
});

test("the coding agents' service and its reaper have no row and run nowhere", () => {
  for (const name of ["dispatch", "reap"]) {
    assert.equal(SERVICES[name], undefined, name);
    assert.equal(SERVICE_CREDENTIALS[name], undefined, name);
    assert.throws(() => serviceSpec(name, serviceValues(fullTenant(), WHERE), { repo: REPO, home: HOME }), /no service called/);
  }
  const running = enabledServices(serviceValues(fullTenant(), WHERE));
  assert.ok(!running.includes("dispatch") && !running.includes("reap"));
  assert.equal(Object.values(SERVICES).some((def) => def.image !== "services"), false, "every service runs from the services image");
});

test("a service without a container definition is a loud error naming where to add it", () => {
  assert.throws(() => serviceSpec("nope", serviceValues(fullTenant(), WHERE), { repo: REPO, home: HOME }), /no service called "nope"/);
});

import { SERVICE_CREDENTIALS, credentialFilesOf } from "./service-spec.mjs";

test("a service is given only the credential files it uses: its own key, the inbox tokens it posts with, the model and the agents' keys where it calls them", () => {
  const tenant = fullTenant();
  const of = (name) => credentialFilesOf(name, tenant);
  assert.deepEqual(of("pages"), ["pages.token"]);
  assert.deepEqual(of("artifacts"), ["artifacts-operator.token", "artifacts.token"], "the operator key is the one optional file: a root without it leaves the key off");
  assert.deepEqual(of("watch"), ["inbox.token", "watch.token"]);
  assert.deepEqual(of("routine-notify"), ["inbox.token", "mongo-password.secret"]);
  assert.deepEqual(of("browser-broker"), ["browser-master"]);
  // Nothing hands out the head's keys, another service's bearer, or the vault.
  const all = new Set(Object.keys(SERVICE_CREDENTIALS).flatMap(of));
  for (const secret of ["jwt-secret.secret", "creds-key.secret", "creds-iv.secret", "jwt-refresh-secret.secret"]) assert.ok(!all.has(secret), secret);
  for (const name of Object.keys(SERVICE_CREDENTIALS)) assert.ok(!of(name).includes("settings.token"), `${name} has no use for the settings key`);
  assert.ok(!of("watch").includes("pages.token") && !of("pages").includes("watch.token") && !of("websearch").includes("inbox.token"));
  // A job done for one person runs on the model that person has, which may be on any provider: every provider key, whichever job.
  const mixed = fullTenant();
  mixed.models.providers.push({ id: "local", kind: "openai-compatible", label: "Local", credential: "LOCAL_LLM_KEY", baseURL: "https://llm.example.test/v1", models: [{ id: "qwen-3", label: "Qwen 3" }] });
  mixed.credentials.LOCAL_LLM_KEY = "local-llm.key";
  for (const name of ["websearch", "skills", "projects"]) assert.ok([mixed.credentials.ANTHROPIC_API_KEY, "local-llm.key"].every((file) => credentialFilesOf(name, mixed).includes(file)), name);
  assert.ok(!credentialFilesOf("escalation", mixed).includes("local-llm.key"));
  assert.ok(of("escalation").includes("browser-master"), "the handoff opens a container profile's screen with that profile's own derived key");
  const noBrowser = fullTenant();
  delete noBrowser.containerBrowser;
  assert.ok(!credentialFilesOf("escalation", noBrowser).includes("browser-master"), "a tenant with no container browser has no master to hand out");
  assert.deepEqual(of("settings"), [], "the administrator's side reads the real directory");
  assert.deepEqual(credentialFilesOf("nope", tenant), []);
});

test("a bedrock provider's `aws` credential is the long AWS key: no service is given a copy, whichever service's model is on that provider and whatever the credential is named", () => {
  const base = fullTenant();
  const ref = "bedrock/eu.anthropic.claude-haiku-4-5-20251001-v1:0";
  const withBedrock = (name) => {
    const tenant = structuredClone(base);
    tenant.models.providers = [{ id: "bedrock", kind: "bedrock", label: "Bedrock", region: "eu-west-1", credential: name, models: [{ id: "eu.anthropic.claude-haiku-4-5-20251001-v1:0", label: "Haiku" }] }];
    tenant.credentials[name] ??= "bedrock-aws.secret";
    tenant.models.routing = { ...tenant.models.routing, memoryAgent: ref };
    tenant.models.services = { ...tenant.models.services, skills: { model: ref }, research: { model: ref } };
    return tenant;
  };
  for (const name of Object.keys(SERVICE_CREDENTIALS)) assert.ok(!credentialFilesOf(name, withBedrock("BEDROCK_AWS")).includes("bedrock-aws.secret"), `${name} is not given the long key`);
  // The loader refuses a name a service reads for something else, and if one got past it (a hand-built tenant), the service still gets nothing: every ref any service is handed is tried as the credential's name.
  const handed = new Set(Object.values(SERVICE_CREDENTIALS).flatMap((of) => of(base)).filter((entry) => typeof entry === "string" && entry in base.credentials));
  assert.ok(handed.has("ANTHROPIC_API_KEY") && handed.size > 5, "the baseline hands services the model key and several bearers");
  for (const name of handed) {
    const tenant = withBedrock(name);
    for (const service of Object.keys(SERVICE_CREDENTIALS)) assert.ok(!credentialFilesOf(service, tenant).includes(tenant.credentials[name]), `${service} is not given the long key named ${name}`);
  }
});

test("a service that does a job for one person is given the proxy's client key where a plan is a provider, and never its management key: Settings says which accounts are the person's", () => {
  const tenant = fullTenant();
  const [client, management] = ["subscription-proxy-api.key", "subscription-proxy-management.key"];
  for (const name of ["websearch", "skills", "projects"]) assert.ok(!credentialFilesOf(name, tenant).includes(client), `${name}: no plan is a provider`);
  tenant.features.subscriptionProxy = true;
  tenant.models.providers.push({ id: "plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-haiku-4-5", label: "Haiku" }] });
  for (const name of ["websearch", "skills", "projects"]) {
    const files = credentialFilesOf(name, tenant);
    assert.ok(files.includes(client) && !files.includes(management), name);
    assert.ok(!files.includes(tenant.credentials.SETTINGS_API_KEY), `${name} asks Settings with its own bearer`);
  }
  for (const name of ["pages", "watch", "artifacts", "escalation"]) assert.ok(!credentialFilesOf(name, tenant).includes(client), name);
});

test("the installation's check is a scheduled services-image service that runs the CLI's own command, once a minute, and is given only the keys of the connectors it calls", () => {
  const tenant = fullTenant();
  tenant.servers.push({ name: "crm", transport: { kind: "streamable-http", url: "https://crm.example.test/mcp" }, auth: { kind: "header", header: "Authorization", scheme: "Bearer", ref: "CRM_KEY" }, healthcheck: { tool: "ping", args: {} }, readTools: ["ping"], writeTools: [], mounts: [] });
  tenant.credentials.CRM_KEY = "crm.token";
  const values = serviceValues(tenant, WHERE);
  const spec = serviceSpec("self-monitor", values, { repo: REPO, home: HOME });
  assert.equal(spec.image, "services");
  assert.deepEqual(spec.command.slice(1), [`${REPO}/src/cli/bin/veractl.mjs`, "self-monitor", "--tenant", tenant.id]);
  assert.deepEqual(spec.schedule, { every: 60, first: 60 });
  const files = credentialEntriesOf("self-monitor", tenant).map((e) => e.ref);
  assert.ok(files.includes("CRM_KEY"), "a connector with a healthcheck is called with its key");
  assert.ok(!files.some((ref) => ["DISPATCH_API_KEY", "WATCH_API_KEY", "PAGES_API_KEY", "ARTIFACTS_API_KEY", "WEBSEARCH_API_KEY"].includes(ref)), "the install's own servers are on its loopback and are watched through their containers");
});

test("the services that send Web Push are marked in the table, and the budget guard's usage alerts are among them", () => {
  const pushers = Object.entries(SERVICES).filter(([, def]) => def.push).map(([name]) => name).sort();
  assert.deepEqual(pushers, ["budget-guard", "escalation", "memory-gate", "routine-notify", "self-monitor", "watch"]);
  const values = serviceValues(fullTenant(), WHERE);
  assert.equal(serviceSpec("budget-guard", values, { repo: REPO, home: HOME }).push, true);
});

test("the skills service holds its own bearer and not the Settings key, which would let it sign the owner's identity", () => {
  const tenant = fullTenant();
  assert.ok(tenant.credentials.SETTINGS_API_KEY, "the standard install has the Settings key");
  const files = credentialFilesOf("skills", tenant);
  assert.ok(files.includes(tenant.credentials.SKILLS_API_KEY));
  assert.ok(!files.includes(tenant.credentials.SETTINGS_API_KEY));
});

test("the workspace service binds its backend port (the tenant server's port is the activator's), reads its own bearer and keeps every person's files in the mounted data folder, loopback only", () => {
  const tenant = fullTenant();
  const values = serviceValues(tenant, WHERE);
  assert.ok(enabledServices(values).includes("workspace"));
  const spec = serviceSpec("workspace", values, { repo: REPO, home: HOME, node: "/usr/local/bin/node" });
  assert.deepEqual(spec.command, ["/usr/local/bin/node", `${REPO}/src/services/workspace/server.mjs`, "--port", "8345"]);
  assert.equal(spec.env.WORKSPACE_TOKEN_FILE, `${WHERE.clientsDir}/${tenant.id}/workspace.token`);
  assert.equal(spec.image, "services");
  assert.deepEqual(credentialFilesOf("workspace", tenant), ["workspace.token"], "its own bearer and nothing else");
  const off = fullTenant();
  off.features.workspace = false;
  assert.ok(!enabledServices(serviceValues(off, WHERE)).includes("workspace"), "no flag, no container");
  assert.equal(serviceSpec("workspace", { ...values, workspaceDir: "/run/vera/workspace" }, { repo: REPO, home: HOME }).env.WORKSPACE_DIR, "/run/vera/workspace");
});

test("a request-only service listens on its backend port and its clients' address is the activator's: no lazy service binds the port its clients use, and no two share a port", () => {
  const tenant = fullTenant();
  const values = serviceValues(tenant, WHERE);
  const listensOn = (name) => {
    const spec = serviceSpec(name, values, { repo: REPO, home: HOME });
    const flag = spec.command.indexOf("--port");
    return Number(flag === -1 ? spec.env.WEBSEARCH_PORT ?? spec.env.BROWSER_LIVE_LISTEN_PORT : spec.command[flag + 1]);
  };
  const seen = new Set([ACTIVATOR_PORT, ...Object.values(values.ports)]);
  for (const [name, row] of Object.entries(LAZY_SERVICES)) {
    assert.ok(enabledServices(values).includes(name), name);
    assert.equal(listensOn(name), row.backend, `${name} listens on its backend port`);
    assert.notEqual(row.backend, values.ports[row.port], `${name}: the clients' port is not the backend's`);
    assert.ok(!seen.has(row.backend), `${name}: backend port ${row.backend} is no other service's port`);
    seen.add(row.backend);
  }
  assert.equal(serviceSpec("browser-live", values, { repo: REPO, home: HOME }).env.BROWSER_LIVE_PORT, String(values.ports.live), "the panel's service still checks the Host header against the address its clients use");
});

test("the activator is told, for each request-only service the tenant runs, the address its clients use, the backend port and the containers to start, the service last", () => {
  const tenant = fullTenant();
  const values = serviceValues(tenant, WHERE);
  const spec = serviceSpec("activator", values, { repo: REPO, home: HOME });
  const targets = JSON.parse(spec.env.VERA_LAZY_TARGETS);
  assert.deepEqual(targets.map((t) => t.name), ["websearch", "browser-live", "pages", "workspace", "artifacts"].sort((a, b) => Object.keys(LAZY_SERVICES).indexOf(a) - Object.keys(LAZY_SERVICES).indexOf(b)));
  const workspace = targets.find((t) => t.name === "workspace");
  assert.deepEqual(workspace, { name: "workspace", port: values.ports.workspace, backendPort: backendPortOf("workspace"), services: ["sandbox-egress", "docker-guard-sandbox", "workspace"], containers: ["vera-sandbox-egress", "vera-docker-guard-sandbox", "vera-workspace"] });
  assert.equal(targets.find((t) => t.name === "artifacts").wakeEveryMs, 24 * 60 * 60 * 1000, "the artifacts service is woken to sweep expired artifacts");
  assert.equal(targets.find((t) => t.name === "pages").port, values.ports.pages);
  // A tenant that runs none of the others still has web search, which is lazy too; a service the tenant does not run has no target.
  const minimal = fullTenant({ features: "minimal" });
  assert.deepEqual(lazyTargets(serviceValues(minimal, WHERE), enabledServices(serviceValues(minimal, WHERE))).map((t) => t.name), ["websearch"]);
  assert.deepEqual(credentialFilesOf("activator", tenant), [], "it holds no credential: it forwards bytes");
  assert.deepEqual(LAZY_CONTAINERS.length, new Set(LAZY_CONTAINERS).size);
});

test("the Settings service is told where the installation keeps its data and sees it there, a directory of the operator's own too", () => {
  const compose = parseYaml(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  const { environment, volumes } = compose.services.settings;
  assert.equal(environment.VERA_DATA, "${VERA_DATA:-/nonexistent}");
  assert.ok(volumes.map(String).includes(`${environment.VERA_DATA}:${environment.VERA_DATA}`), "at the same path, writable: the sign-ins are under it");
  // The spec of the service sets no VERA_DATA of its own, which would win over compose's.
  assert.equal(serviceSpec("settings", serviceValues(fullTenant(), WHERE), { repo: REPO, home: "/srv/admin" }).env.VERA_DATA, undefined);
});

test("the escalation service, which counts a profile's bot challenges, and the Settings service, which shows them, resolve the same file, in the spec and in compose, whatever their homes", () => {
  const values = serviceValues(fullTenant(), WHERE);
  // The two run with different HOMEs (Settings the administrator's, escalation the services'): a path the spec built from its own home would differ and would override compose's.
  assert.equal(serviceSpec("escalation", values, { repo: REPO, home: "/srv/svc" }).env.BROWSER_CHALLENGE_LOG, undefined);
  assert.equal(serviceSpec("settings", values, { repo: REPO, home: "/srv/admin" }).env.BROWSER_CHALLENGE_LOG, undefined);

  const compose = parseYaml(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  // compose substitutes ${VERA_SVC_HOME}; the services' home is the one the escalation service runs in, and the one Settings mounts read-only.
  const resolved = (name) => String(compose.services[name].environment.BROWSER_CHALLENGE_LOG).replace("${VERA_SVC_HOME:-/nonexistent}", "/srv/svc");
  assert.equal(resolved("escalation"), "/srv/svc/.local/state/agent-escalation/browser-challenges.jsonl");
  assert.equal(resolved("settings"), resolved("escalation"));
  assert.ok(compose.services.settings.volumes.some((v) => String(v).startsWith("${VERA_SVC_HOME:-/nonexistent}:${VERA_SVC_HOME:-/nonexistent}:ro")), "Settings reads the services' home, read-only");
});

test("the code reader is given no provider's key: the websearch service asks the models for it, with a key of their own", () => {
  const plain = fullTenant();
  const reading = { ...plain, features: { ...plain.features, codeReader: true }, credentials: { ...plain.credentials, CODE_READER_API_KEY: "code-reader.token" } };
  assert.deepEqual(credentialFilesOf("code-reader", reading), ["code-reader.token", "model-relay.key"]);
  assert.ok(credentialFilesOf("websearch", reading).includes("model-relay.key"));
  const neither = { ...plain, features: { ...plain.features, codeReader: false, planning: false } };
  assert.ok(!credentialFilesOf("websearch", neither).includes("model-relay.key"), "with no code reading and no plans there is no relay to open");
  // The planning service asks it too, to judge what a proposal repeats on the board.
  const planning = { ...neither, features: { ...neither.features, planning: true } };
  assert.ok(credentialFilesOf("websearch", planning).includes("model-relay.key") && credentialFilesOf("planning", planning).includes("model-relay.key"));
});
