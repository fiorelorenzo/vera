import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    tenant.features.skills = true;
    tenant.skills = { repo: "example/skills" };
    tenant.credentials.SKILLS_API_KEY = "skills.token";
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

test("a tenant that turns features off runs only what is left: the always-on websearch and the activator that holds its address, and the timers it kept", () => {
  const minimal = fullTenant({ features: "minimal" });
  assert.deepEqual(enabledServices(serviceValues(minimal, WHERE)), ["websearch", "activator"]);
});

test("the budget guard runs from the services image", () => {
  const values = serviceValues(fullTenant(), WHERE);
  assert.equal(serviceSpec("budget-guard", values, { repo: REPO, home: HOME }).image, "services", "it only reads limit windows and spend: no coding agent in its image");
  assert.equal(serviceSpec("dispatch", values, { repo: REPO, home: HOME }).image, "worker");
  assert.equal(serviceSpec("escalation", values, { repo: REPO, home: HOME }).image, "services");
  assert.equal(serviceSpec("websearch", values, { repo: REPO, home: HOME }).image, "services", "so it needs no coding agent in its image");
  assert.equal(serviceSpec("browser-broker", values, { repo: REPO, home: HOME }).docker, true);
});

test("the reaper is a scheduled worker-image service that runs the cron entry's own script, the lock and time limit included", () => {
  const values = serviceValues(fullTenant(), WHERE);
  const spec = serviceSpec("reap", values, { repo: REPO, home: HOME, node: "/usr/local/bin/node" });
  assert.deepEqual(spec.command, ["bash", `${REPO}/src/services/reap/reap.sh`], "a shell script is run by bash, not handed to node");
  assert.equal(spec.image, "worker", "git and gh are in the worker image");
  assert.deepEqual(spec.schedule, { every: 3600, first: 300 });
  assert.deepEqual(spec.env, {});
  assert.deepEqual(credentialFilesOf("reap", fullTenant()), [], "it is given no credential");
  assert.ok(enabledServices(values).includes("reap"));
  const noDispatch = fullTenant();
  noDispatch.features.dispatch = false;
  assert.ok(!enabledServices(serviceValues(noDispatch, WHERE)).includes("reap"), "it follows features.dispatch");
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
  assert.deepEqual(of("watch"), ["dispatch-inbox.token", "watch.token"]);
  assert.deepEqual(of("routine-notify"), ["dispatch-inbox.token", "mongo-password.secret"]);
  assert.deepEqual(of("browser-broker"), ["browser-master"]);
  // Nothing hands out the head's keys, another service's bearer, or the vault; the settings key goes to the services that call the Settings service's own routes (dispatch, for the GitHub App's tokens).
  const all = new Set(Object.keys(SERVICE_CREDENTIALS).flatMap(of));
  for (const secret of ["jwt-secret.secret", "creds-key.secret", "creds-iv.secret", "jwt-refresh-secret.secret"]) assert.ok(!all.has(secret), secret);
  assert.ok(of("dispatch").includes("settings.token"), "dispatch asks the Settings service for a run's GitHub token");
  for (const name of ["watch", "pages", "websearch", "escalation", "artifacts"]) assert.ok(!of(name).includes("settings.token"), `${name} has no use for the settings key`);
  assert.ok(!of("watch").includes("pages.token") && !of("pages").includes("watch.token") && !of("websearch").includes("dispatch.token"));
  assert.ok(of("dispatch").includes("dispatch.token") && of("dispatch").includes("anthropic-api-key.secret"), "the agents' key");
  // The research model's key is the one provider key the service holds (`web_search` and `web_research` are its only calls to a provider), whichever voice calls it.
  const mixed = fullTenant();
  assert.deepEqual(credentialFilesOf("websearch", mixed), [mixed.credentials.ANTHROPIC_API_KEY, "websearch.token"].sort(), "the research model's provider key");
  mixed.models.providers.push({ id: "local", kind: "openai-compatible", label: "Local", credential: "LOCAL_LLM_KEY", baseURL: "https://llm.example.test/v1", models: [{ id: "qwen-3", label: "Qwen 3" }] });
  mixed.credentials.LOCAL_LLM_KEY = "local-llm.key";
  mixed.voices[0].model = "local/qwen-3";
  assert.deepEqual(credentialFilesOf("websearch", mixed), [mixed.credentials.ANTHROPIC_API_KEY, "websearch.token"].sort(), "a voice that cannot search is answered by the research model: no other provider's key");
  delete mixed.models.services.research;
  assert.deepEqual(credentialFilesOf("websearch", mixed), ["websearch.token"], "no research model: the service calls no provider");
  assert.ok(!credentialFilesOf("escalation", mixed).includes("local-llm.key"));
  assert.ok(of("escalation").includes("browser-master"), "the handoff opens a container profile's screen with that profile's own derived key");
  const noBrowser = fullTenant();
  delete noBrowser.containerBrowser;
  assert.ok(!credentialFilesOf("escalation", noBrowser).includes("browser-master"), "a tenant with no container browser has no master to hand out");
  assert.deepEqual(of("settings"), [], "the administrator's side reads the real directory");
  assert.deepEqual(credentialFilesOf("nope", tenant), []);
});

test("a service whose model is on a plan is given the proxy's client and management keys, and only that service (an API-key service gets its provider's key instead)", () => {
  const tenant = fullTenant();
  tenant.features.subscriptionProxy = true;
  // The relay of the agents is a separate reason for dispatch to hold the client key: it needs `features.settings` too, which this test leaves off.
  tenant.features.settings = false;
  tenant.models.providers.push({ id: "plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-haiku-4-5", label: "Haiku" }] });
  const keys = ["subscription-proxy-api.key", "subscription-proxy-management.key"];
  assert.ok(keys.every((file) => !credentialFilesOf("dispatch", tenant).includes(file)), "translation is on the Anthropic key: no plan files");
  tenant.models.services.translation = { model: "plan/claude-haiku-4-5" };
  tenant.models.services.skills = { model: "anthropic/claude-sonnet-5" };
  assert.ok(keys.every((file) => credentialFilesOf("dispatch", tenant).includes(file)), "translation on a plan: the dispatch service reads which accounts are given to it");
  assert.ok(keys.every((file) => !credentialFilesOf("skills", tenant).includes(file)), "the learner is still on the key");
  assert.ok(credentialFilesOf("skills", tenant).includes(tenant.credentials.ANTHROPIC_API_KEY));
  for (const name of ["websearch", "pages", "watch", "artifacts", "escalation"]) assert.ok(keys.every((file) => !credentialFilesOf(name, tenant).includes(file)), name);
});

test("the websearch service holds neither the Settings key nor any other service's bearer, plan or no plan: `web_research` forwards the person's identity under its own bearer", () => {
  const tenant = fullTenant();
  tenant.features.subscriptionProxy = true;
  tenant.features.settings = true;
  const settings = tenant.credentials.SETTINGS_API_KEY;
  assert.ok(settings, "the full preset has a Settings key");
  assert.ok(!credentialFilesOf("websearch", tenant).includes(settings), "a research model on a key needs no route");
  tenant.models.providers.push({ id: "plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-haiku-4-5", label: "Haiku" }] });
  tenant.models.services.research = { model: "plan/claude-haiku-4-5" };
  const files = credentialFilesOf("websearch", tenant);
  assert.ok(!files.includes(settings), "on a plan too: the route is asked with the service's own bearer");
  assert.ok(files.includes(tenant.credentials.WEBSEARCH_API_KEY), "which is the one it already holds");
  assert.ok(["subscription-proxy-api.key", "subscription-proxy-management.key"].every((file) => files.includes(file)), "and the proxy is called with its client key");
  assert.deepEqual(files.filter((f) => /identity/.test(f)), [], "no identity key among its credential files");
});

test("on an install that serves its agents from the pool the dispatch service holds the proxy's client key and the Settings key for its relay, never the management key; no other service does", () => {
  const tenant = fullTenant();
  tenant.features.subscriptionProxy = true;
  tenant.features.settings = true;
  const client = "subscription-proxy-api.key";
  const management = "subscription-proxy-management.key";
  const files = credentialFilesOf("dispatch", tenant);
  assert.ok(files.includes(client) && files.includes(tenant.credentials.SETTINGS_API_KEY), "the relay puts the account's prefix on the model and asks Settings as the run's person");
  assert.ok(!files.includes(management), "the relay reads no account list of its own");
  for (const name of ["websearch", "pages", "watch", "artifacts", "escalation", "skills", "browser-broker", "budget-guard"]) assert.ok(!credentialFilesOf(name, tenant).includes(client), `${name} has no way to spend a plan`);
  // Without the proxy, or without the Settings service that says which accounts a person holds, or with no agents, there is no relay and no key for it.
  for (const change of [(t) => { t.features.subscriptionProxy = false; }, (t) => { t.features.settings = false; }, (t) => { t.features.dispatch = false; }]) {
    const other = structuredClone(tenant);
    change(other);
    assert.ok(!credentialFilesOf("dispatch", other).includes(client), JSON.stringify(change.toString()));
  }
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
  assert.deepEqual(pushers, ["budget-guard", "dispatch", "escalation", "routine-notify", "self-monitor", "watch"]);
  const values = serviceValues(fullTenant(), WHERE);
  assert.equal(serviceSpec("budget-guard", values, { repo: REPO, home: HOME }).push, true);
});

test("dispatch is given the Linear key file a tenant names as a path of its own credentials, and no other file", () => {
  const tenant = fullTenant();
  tenant.dispatch = { ...tenant.dispatch, linearTokenFile: `/run/vera/credentials/${tenant.id}/linear-personal.pat` };
  assert.ok(credentialFilesOf("dispatch", tenant).includes("linear-personal.pat"));
  for (const elsewhere of ["/etc/passwd", `/run/vera/credentials/${tenant.id}/../x`, `/run/vera/credentials/${tenant.id}/..`, `/run/vera/credentials/${tenant.id}/sub/x`, `/run/vera/credentials/other/linear.pat`, "~/linear.pat"]) {
    tenant.dispatch.linearTokenFile = elsewhere;
    assert.ok(!credentialFilesOf("dispatch", tenant).some((f) => /linear|passwd|\.\.|^x$/.test(f)), elsewhere);
  }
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

test("the skills service is given the credential skills.tokenRef names, its copy of the push token, and no other service is", () => {
  const tenant = fullTenant();
  assert.ok(!credentialFilesOf("skills", tenant).includes("skills-push.token"), "no tokenRef, no copy");
  tenant.credentials.CONN_SKILLS_PUSH = "skills-push.token";
  tenant.skills.tokenRef = "CONN_SKILLS_PUSH";
  assert.ok(credentialFilesOf("skills", tenant).includes("skills-push.token"));
  for (const name of Object.keys(SERVICE_CREDENTIALS).filter((n) => n !== "skills")) assert.ok(!credentialFilesOf(name, tenant).includes("skills-push.token"), name);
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
