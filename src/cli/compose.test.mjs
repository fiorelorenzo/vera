// Structural assertions on `deploy/compose/compose.yml` itself: the tenant-feature
// wiring is `composeEnvContent`'s job (see cli.test.mjs), this only proves the static shape of
// the `meilisearch` service the flag turns on is what the feature promises - a profile, no published
// port, and a real master key rather than a hardcoded one - so a future edit to the compose file
// that quietly drops one of those trips a test, not a live surprise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { SERVICES } from "../install/service-spec.mjs";
import { LAZY_COMPOSE_SERVICES, LAZY_CONTAINERS, containerOf } from "../install/lazy-services.mjs";
import { COMPOSE_HINDSIGHT_URL, HINDSIGHT_IMAGE, HINDSIGHT_NETWORK } from "../services/memory-gate/hindsight-compose.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPOSE_PATH = join(HERE, "..", "..", "deploy", "compose", "compose.yml");

function loadCompose() {
  // `merge`: the compose profile's services share one block through YAML merge keys (`<<: *service`), which compose expands.
  return parse(readFileSync(COMPOSE_PATH, "utf8"), { merge: true });
}

test("meilisearch sits behind its own compose profile, named after the feature flag", () => {
  const compose = loadCompose();
  assert.deepEqual(compose.services.meilisearch.profiles, ["meilisearch"]);
});

test("meilisearch publishes no host port: no `ports:` entry at all", () => {
  const compose = loadCompose();
  assert.equal(compose.services.meilisearch.ports, undefined);
});

test("meilisearch reads MEILI_MASTER_KEY from secrets.env, never a literal value in the file", () => {
  const compose = loadCompose();
  const envFiles = compose.services.meilisearch.env_file;
  assert.ok(envFiles.some((f) => f.endsWith("/secrets.env")), "env_file should include secrets.env");
  assert.ok(!JSON.stringify(compose.services.meilisearch).includes("MEILI_MASTER_KEY="), "no literal MEILI_MASTER_KEY= assignment in the compose file");
});

test("meilisearch carries MEILI_NO_ANALYTICS=true directly (not routed through the tenant template)", () => {
  const compose = loadCompose();
  assert.ok(compose.services.meilisearch.environment.includes("MEILI_NO_ANALYTICS=true"));
});

test("meilisearch's network is internal, and api's MEILI_HOST names its exact static address", () => {
  const compose = loadCompose();
  const net = compose.networks["search-internal"];
  assert.equal(net.internal, true);
  const meiliIp = compose.services.meilisearch.networks["search-internal"].ipv4_address;
  assert.ok(meiliIp, "meilisearch should have a static ipv4_address");
  const apiMeiliHost = compose.services.api.environment.find((line) => line.startsWith("MEILI_HOST="));
  assert.equal(apiMeiliHost, `MEILI_HOST=http://${meiliIp}:7700`);
});

test("meilisearch never binds every interface: no 0.0.0.0 anywhere in its own service block", () => {
  const compose = loadCompose();
  assert.ok(!JSON.stringify(compose.services.meilisearch).includes("0.0.0.0"));
});

// --- every published port stays on loopback, restart policy follows the profile ----

test("every service's ports: entry, if any, starts with 127.0.0.1: (never a bare port or 0.0.0.0)", () => {
  const compose = loadCompose();
  const withPorts = Object.entries(compose.services).filter(([, service]) => service.ports);
  assert.ok(withPorts.length > 0, "at least one service should publish a port for this test to mean anything");
  for (const [name, service] of withPorts) {
    for (const entry of service.ports) {
      assert.match(entry, /^127\.0\.0\.1:/, `${name}'s ports: entry "${entry}" must start with 127.0.0.1:`);
    }
  }
});

test("every service's restart: policy follows COMPOSE_RESTART_POLICY, defaulting to unless-stopped", () => {
  const compose = loadCompose();
  for (const [name, service] of Object.entries(compose.services)) {
    assert.equal(service.restart, "${COMPOSE_RESTART_POLICY:-unless-stopped}", `${name}'s restart: policy`);
  }
});

// --- the gws service, gated by `auth.kind: oauth-user` not a features flag ---------

function gwsService() {
  const service = loadCompose().services.gws;
  assert.ok(service, "compose.yml must define a gws service");
  return service;
}

test("gws sits behind its own compose profile, and its image is tag-AND-digest pinned", () => {
  const service = gwsService();
  assert.deepEqual(service.profiles, ["gws"]);
  // The isolation story is a property of ONE release (the session-to-email binding of the version pinned here, docs/servers/gws.md, "Upgrade procedure"); a floating tag would let a
  // rebuild silently move the authorization server's semantics. Which release is a bump's to decide (deploy/pins), so the test pins the shape: a version and a digest.
  assert.match(service.image, /^ghcr\.io\/taylorwilsdon\/google_workspace_mcp:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
});

test("gws speaks OAuth 2.1 on loopback 8780 and publishes no host port", () => {
  const service = gwsService();
  assert.equal(service.ports, undefined);
  assert.equal(service.network_mode, "host");
  const env = service.environment;
  assert.ok(env.includes("MCP_ENABLE_OAUTH21=true"));
  // The bind is a socket fact on this service (measured: the image's OAuth2.1 path defaults to
  // 0.0.0.0 when WORKSPACE_MCP_HOST is unset), so the compose file must carry it explicitly.
  assert.ok(env.includes("WORKSPACE_MCP_HOST=127.0.0.1"));
  assert.ok(env.includes("WORKSPACE_MCP_PORT=8780"));
  assert.ok(!JSON.stringify(service).includes("0.0.0.0"));
});

test("gws's external URL is the tenant's own https origin, interpolated from compose.env", () => {
  const service = gwsService();
  // The AS advertises this URL in its discovery documents; the browser is redirected to it, so
  // it must be the public domain (never localhost), and it must come from the rendered
  // compose.env rather than a literal baked per tenant.
  const external = service.environment.find((line) => line.startsWith("WORKSPACE_EXTERNAL_URL="));
  assert.equal(external, "WORKSPACE_EXTERNAL_URL=https://${TENANT_DOMAIN:?set by compose.env in the state dir}");
});

test("gws keeps session and credential state on disk under the tenant's data volume", () => {
  const service = gwsService();
  const env = service.environment;
  assert.ok(env.includes("WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND=disk"));
  assert.ok(env.some((line) => line.startsWith("WORKSPACE_MCP_OAUTH_PROXY_DISK_DIRECTORY=/app/store_creds/")));
  assert.ok(env.some((line) => line.startsWith("WORKSPACE_MCP_CREDENTIALS_DIR=/app/store_creds/")));
  // One bind mount carries both dirs, under the same ${VERA_DATA} root every other state
  // service uses - "a persistent session store on the tenant's data volume" is this line.
  assert.ok(service.volumes.some((v) => /^\$\{VERA_DATA[^}]*\}\/gws:\/app\/store_creds$/.test(v)));
});

test("gws reads its Google client from secrets.env and the file carries no literal credential", () => {
  const service = gwsService();
  assert.ok(service.env_file.some((f) => f.endsWith("/secrets.env")), "env_file should include secrets.env");
  // GOOGLE_OAUTH_CLIENT_ID/SECRET are the names the image reads; render-env.mjs's
  // CREDENTIAL_ENV_ALIASES writes them from the tenant's GOOGLE_MCP_* refs. A literal value in
  // this file would mean the repo carries the secret.
  assert.ok(!JSON.stringify(service).includes("GOOGLE_OAUTH_CLIENT_ID="));
  assert.ok(!JSON.stringify(service).includes("GOOGLE_OAUTH_CLIENT_SECRET="));
});

test("gws runs unprivileged, next to every other service on this box", () => {
  assert.equal(gwsService().user, "1000:1000");
});

// --- the compose profile's services ------------------------------------------------------

const PROFILE_SERVICES = [...Object.keys(SERVICES), "docker-guard", "proxy", "tunnel"];

test("the compose profile has one service for every unit the product runs, each behind a profile of its own name", () => {
  const compose = loadCompose();
  for (const name of PROFILE_SERVICES) {
    assert.ok(compose.services[name], `${name} has no compose service`);
    const profiles = compose.services[name].profiles;
    assert.ok(profiles.length === 1 && (profiles[0] === name || (name === "docker-guard" && profiles[0] === "browser-broker")), `${name}'s profiles: ${profiles}`);
  }
  // Nothing else of the project's own started by default except the head and its database.
  const unprofiled = Object.entries(compose.services).filter(([, service]) => !service.profiles).map(([name]) => name).sort();
  assert.deepEqual(unprofiled, ["api", "mongodb"]);
});

// --- Hindsight, a service of the install -----------------------------------------------------

test("hindsight is pinned by tag and digest to the string the code names, on a profile of its own", () => {
  const service = loadCompose().services.hindsight;
  assert.equal(service.image, HINDSIGHT_IMAGE);
  assert.match(service.image, /:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(service.profiles, ["hindsight"]);
});

test("hindsight publishes nothing, is not on the host's network, and sits at the one address the gate and the head name", () => {
  const compose = loadCompose();
  const service = compose.services.hindsight;
  assert.equal(service.ports, undefined, "no published port: not even on loopback");
  assert.equal(service.network_mode, undefined);
  assert.ok(!JSON.stringify(compose.services.hindsight).includes("0.0.0.0"));
  assert.equal(service.networks.memory.ipv4_address, HINDSIGHT_NETWORK.address);
  assert.equal(COMPOSE_HINDSIGHT_URL, `http://${HINDSIGHT_NETWORK.address}:8888`);
  const net = compose.networks.memory;
  assert.equal(net.name, HINDSIGHT_NETWORK.name);
  assert.notEqual(net.internal, true, "the memory model is a call out");
  assert.equal(net.ipam.config[0].subnet, HINDSIGHT_NETWORK.subnet);
  assert.equal(net.ipam.config[0].gateway, HINDSIGHT_NETWORK.gateway);
});

test("hindsight keeps its database in a named volume, reads its configuration from the rendered file, and is confined like the rest", () => {
  const compose = loadCompose();
  const service = compose.services.hindsight;
  assert.deepEqual(service.volumes, ["hindsight-data:/home/hindsight/.pg0"]);
  assert.ok("hindsight-data" in compose.volumes, "declared, so compose makes and keeps it");
  assert.deepEqual(service.env_file.map(String), ["${VERA_STATE:?set by compose.env in the state dir}/hindsight.env"]);
  assert.ok(!JSON.stringify(service).match(/API_KEY|sk-|Bearer/), "no key in the file: the keys are in the rendered one");
  assert.deepEqual(service.cap_drop, ["ALL"]);
  assert.deepEqual(service.security_opt, ["no-new-privileges:true"]);
  assert.equal(service.user, "1000:1000");
  assert.notEqual(service.privileged, true);
  assert.ok(service.mem_limit && service.pids_limit > 0, "a ceiling: the memory service must not starve the head");
  assert.equal(service.restart, "${COMPOSE_RESTART_POLICY:-unless-stopped}");
  assert.ok(service.healthcheck.test.join(" ").includes("127.0.0.1:8888/health"));
});

test("every service of the compose profile is confined: host network on loopback, read-only root, no capability, no privilege gain, never privileged", () => {
  const compose = loadCompose();
  for (const name of PROFILE_SERVICES) {
    const service = compose.services[name];
    assert.equal(service.network_mode, "host", `${name}: the tenant's server URLs are all loopback`);
    assert.equal(service.read_only, true, `${name}: read-only root filesystem`);
    assert.deepEqual(service.cap_drop, ["ALL"], `${name}: capabilities`);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], `${name}`);
    assert.equal(service.ports, undefined, `${name} publishes nothing: with host networking a ports: entry would only widen a bind`);
    assert.notEqual(service.privileged, true, name);
    assert.equal(service.init, true, `${name}: PID 1 reaps`);
  }
  assert.deepEqual(compose.services.proxy.cap_add, ["NET_BIND_SERVICE"], "the proxy opens 80 and 443 and nothing more");
  for (const name of PROFILE_SERVICES.filter((n) => n !== "proxy")) assert.equal(compose.services[name].cap_add, undefined, name);
  for (const name of PROFILE_SERVICES.filter((n) => !["proxy", "tunnel"].includes(n))) assert.equal(compose.services[name].user, "1000:1000", name);
});

test("only the six guards hold the Docker socket; the broker, dispatch, the workspace, the settings service, the installation's check and the activator reach Docker through a guard's socket", () => {
  const compose = loadCompose();
  const holders = Object.entries(compose.services).filter(([, service]) => (service.volumes ?? []).some((v) => String(v).includes("docker.sock"))).map(([name]) => name).sort();
  assert.deepEqual(holders, ["docker-guard", "docker-guard-agents", "docker-guard-lazy", "docker-guard-monitor", "docker-guard-sandbox", "docker-guard-settings"]);
  for (const [name, volume] of [["browser-broker", "docker-guard-socket"], ["dispatch", "docker-guard-agents-socket"], ["workspace", "docker-guard-sandbox-socket"], ["settings", "docker-guard-settings-socket"], ["self-monitor", "docker-guard-monitor-socket"], ["activator", "docker-guard-lazy-socket"]]) {
    const service = compose.services[name];
    if (name !== "self-monitor" && name !== "activator") assert.equal(service.environment.DOCKER_HOST, "unix:///run/docker-guard/docker.sock", name);
    else assert.equal(service.environment.VERA_DOCKER_SOCKET, "/run/docker-guard/docker.sock", name);
    assert.ok(service.volumes.some((v) => String(v) === `${volume}:/run/docker-guard:ro`), `${name} mounts the guard's socket directory read-only`);
    assert.ok(!JSON.stringify(service).includes("/var/run/docker.sock:"), `${name} never holds the daemon's own`);
    assert.equal(service.group_add, undefined, `${name} needs no docker group: the guard's socket is its own`);
  }
  assert.equal(compose.services["docker-guard-agents"].environment.DOCKER_GUARD_MODE, "agents");
  assert.equal(compose.services["docker-guard-settings"].environment.DOCKER_GUARD_MODE, "settings");
  assert.equal(compose.services["docker-guard-monitor"].environment.DOCKER_GUARD_MODE, "monitor");
  assert.equal(compose.services["docker-guard-lazy"].environment.DOCKER_GUARD_MODE, "lazy");
  assert.equal(compose.services["docker-guard-sandbox"].environment.DOCKER_GUARD_MODE, "sandbox");
  assert.equal(compose.services["docker-guard-agents"].network_mode, undefined, "the agents guard is the one that creates the agents' bridge");
  assert.ok(compose.services["docker-guard-agents"].networks.agents !== undefined);
});

test("the settings guard allows exactly the images the project runs and mounts exactly the directories its services mount", () => {
  const compose = loadCompose();
  const guard = compose.services["docker-guard-settings"];
  // Each service's image, interpolated with the defaults the file spells, is one the guard's list holds (the head's, whose tag a rebuild moves, is held by repository).
  const interpolate = (text) => String(text).replace(/\$\{([A-Z_]+):-([^}]*)\}/g, "$2");
  const allowed = String(guard.environment.DOCKER_GUARD_IMAGES).split(",").map(interpolate);
  const head = interpolate(guard.environment.DOCKER_GUARD_HEAD_IMAGE).replace(/:[^/:]*$/, "");
  for (const [name, service] of Object.entries(compose.services)) {
    const image = interpolate(service.image);
    assert.ok(allowed.includes(image) || image.replace(/:[^/:]*$/, "") === head, `${name}: ${image} is not an image the settings guard allows`);
  }
  assert.ok(!allowed.some((image) => image.includes("browser")), "a browser image is the browser policy's, never the project's");
  // Every host directory a service binds from a compose variable is under a root the guard is given from the same variable.
  const roots = String(guard.environment.DOCKER_GUARD_BIND_ROOTS).split(":").map((r) => r.replace(/^\$\{|:-[^}]*\}$/g, ""));
  const binds = new Set();
  for (const service of Object.values(compose.services)) {
    for (const v of service.volumes ?? []) {
      const source = String(v).split(":")[0];
      const variable = source.match(/^\$\{([A-Z_]+)/)?.[1];
      if (variable) binds.add(variable);
    }
  }
  for (const variable of binds) assert.ok(roots.includes(variable), `${variable} is mounted from the host and is not a root of the settings guard`);
});

test("the agents' bridge has a fixed name and subnet, and nothing of the host is reached by an address on it: dispatch and the gate listen on sockets of the directory the agents are given", () => {
  const compose = loadCompose();
  assert.equal(compose.networks.agents.name, "vera-agents");
  assert.equal(compose.networks.agents.ipam.config[0].gateway, "172.30.5.1");
  const sockets = "${VERA_AGENT_SOCKETS:-/nonexistent}";
  for (const name of ["dispatch", "docker-guard-agents", "memory-gate"]) assert.equal(compose.services[name].environment.VERA_AGENT_SOCKETS, sockets, `${name} names the agents' socket directory`);
  for (const name of ["dispatch", "memory-gate"]) assert.ok(compose.services[name].volumes.includes(`${sockets}:${sockets}`), `${name} listens in it`);
  assert.ok(!compose.services["docker-guard-agents"].volumes.some((v) => String(v).includes("sockets")), "the guard names the directory and never mounts it");
  // No service names an address of a bridge's gateway: a host firewall drops a container's packets to the host, and that is what such an address is.
  assert.ok(!/DISPATCH_WORKER_ADDR|MEMORY_GATE_WORKER_ADDR|172\.30\.[56]\.1\b/.test(JSON.stringify(compose.services)), "no listener on a bridge gateway");
  assert.equal(compose.services.dispatch.depends_on["docker-guard-agents"].condition, "service_started");
});

test("an agent is on an internal network and its run's egress sidecar is the one thing with a route out: the guard and dispatch name both networks", () => {
  const compose = loadCompose();
  // The agent's network is internal: the daemon gives it no route to anything but the containers on it.
  assert.equal(compose.networks["agent-runs"].name, "vera-agent-runs");
  assert.equal(compose.networks["agent-runs"].internal, true);
  assert.notEqual(compose.networks.agents.internal, true, "the route-out network is the one that was always there");
  for (const name of ["dispatch", "docker-guard-agents"]) {
    assert.equal(compose.services[name].environment.VERA_AGENT_NETWORK, "vera-agent-runs", `${name} names the internal network as the agents'`);
    assert.equal(compose.services[name].environment.VERA_AGENT_EGRESS_NETWORK, "vera-agents", `${name} names the route-out network the sidecar is made on`);
  }
  // Compose makes the internal network because the agents guard is on it; no other service is.
  assert.ok("agent-runs" in compose.services["docker-guard-agents"].networks);
  assert.deepEqual(Object.entries(compose.services).filter(([, service]) => service.networks && "agent-runs" in service.networks).map(([name]) => name), ["docker-guard-agents"]);
});

test("no service is given a home that holds the administrator's files: the services' home, a copy of their own credentials, the tenant read-only, and a few named mounts", () => {
  const compose = loadCompose();
  const admin = "${VERA_HOME:-/nonexistent}";
  for (const name of Object.keys(SERVICES).filter((n) => n !== "settings")) {
    const volumes = compose.services[name].volumes.map(String);
    assert.ok(volumes.includes("${VERA_SVC_HOME:-/nonexistent}:${VERA_SVC_HOME:-/nonexistent}"), `${name}: the services' home`);
    // The secrets broker is the one other holder of the vault: it reads the whole credentials folder and the vault key, read-only (asserted below).
    if (name === "secrets-broker") continue;
    assert.ok(volumes.includes(`${"${VERA_STATE:-/nonexistent}"}/svc/${name}/credentials:/run/vera/credentials:ro`), `${name}: its own credentials, read-only`);
    assert.ok(volumes.includes("${VERA_TENANT_DIR:-/nonexistent}:/run/vera/tenant:ro"), `${name}: the tenant, read-only`);
    for (const v of volumes) {
      assert.ok(!v.startsWith(admin) && !v.includes("VERA_CLIENTS_DIR") && !/VERA_CONFIG_HOME:-\/nonexistent\}:/.test(v) && !/VERA_STATE:-\/nonexistent\}:/.test(v), `${name} mounts ${v}`);
    }
    assert.equal(compose.services[name].environment.HOME, "${VERA_SVC_HOME:-/nonexistent}", name);
    assert.equal(compose.services[name].environment.VERA_CLIENTS_DIR, "/run/vera/credentials", name);
  }
  // The state directory (secrets.env, image, compose.env) and the config home (vault, identity key, every credential) are in no service's mounts but settings'.
  for (const [name, service] of Object.entries(compose.services)) {
    if (["api", "settings", "secrets-broker", "mongodb", "meilisearch", "admin-panel", "gws", "proxy", "tunnel"].includes(name) || !SERVICES[name] && !name.startsWith("docker-guard")) continue;
    const text = JSON.stringify(service.volumes ?? []);
    assert.ok(!/secrets\.env|\/image|compose\.env|vault\.key/.test(text), name);
  }
  assert.ok(compose.services.settings.volumes.map(String).includes("${VERA_HOME:-/nonexistent}:${VERA_HOME:-/nonexistent}"), "the administrator's side keeps its home");
});

test("the secrets broker is the one service besides settings that opens the vault, and it mounts exactly what that takes, read-only", () => {
  const compose = loadCompose();
  const volumes = compose.services["secrets-broker"].volumes.map(String);
  assert.deepEqual(
    volumes.sort(),
    [
      "${VERA_CLIENTS_DIR:-/nonexistent}:/run/vera/credentials:ro",
      "${VERA_CONFIG_HOME:-/nonexistent}/vault-keys:/run/vera/vault/vault-keys:ro",
      "${VERA_CONFIG_HOME:-/nonexistent}/vault.key:/run/vera/vault/vault.key:ro",
      "${VERA_STATE:-/nonexistent}/broker.key:/run/vera/broker.key:ro",
      "${VERA_STATE:-/nonexistent}/sandbox-egress.key:/run/vera/sandbox-egress.key:ro",
      "${VERA_STATE:-/nonexistent}/sandbox-jobs.key:/run/vera/sandbox-jobs.key:ro",
      "${VERA_SVC_HOME:-/nonexistent}:${VERA_SVC_HOME:-/nonexistent}",
      "${VERA_TENANT_DIR:-/nonexistent}:/run/vera/tenant:ro",
    ].sort(),
  );
  assert.equal(compose.services["secrets-broker"].environment.VERA_VAULT_KEY_FILE, "/run/vera/vault/vault.key");
  // The vault's own key is the broker's and settings' alone; the broker's service key is mounted read-only into the service that asks it (dispatch) and nowhere else.
  const has = (name, needle) => compose.services[name].volumes.map(String).some((v) => v.includes(needle));
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "broker.key")).sort(), ["dispatch", "secrets-broker"]);
  // The sandbox egress service reads run traffic, so it is given a key of its own, narrower than the service key, and the broker (which accepts it) is the only other holder.
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "sandbox-egress.key")).sort(), ["sandbox-egress", "secrets-broker"]);
  assert.equal(compose.services["sandbox-egress"].environment.BROKER_KEY_FILE, "/run/vera/sandbox-egress.key");
  assert.equal(compose.services["secrets-broker"].environment.SANDBOX_EGRESS_KEY_FILE, "/run/vera/sandbox-egress.key");
  // The workspace service names a run's job to the broker with a key that does nothing else (it mints and ends a token); the broker is the only other holder, and nobody else holds either narrow key.
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "sandbox-jobs.key")).sort(), ["secrets-broker", "workspace"]);
  assert.equal(compose.services.workspace.environment.BROKER_KEY_FILE, "/run/vera/sandbox-jobs.key");
  assert.equal(compose.services["secrets-broker"].environment.SANDBOX_JOBS_KEY_FILE, "/run/vera/sandbox-jobs.key");
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "vault")).sort(), ["secrets-broker"]);
});

test("only the services that push to a phone get the push key, and only the ones that publish or watch artifacts get that directory", () => {
  const compose = loadCompose();
  const has = (name, needle) => compose.services[name].volumes.map(String).some((v) => v.includes(needle));
  const pushers = Object.keys(SERVICES).filter((n) => has(n, "librechat-vapid.json")).sort();
  assert.deepEqual(pushers, ["budget-guard", "dispatch", "escalation", "routine-notify", "self-monitor", "watch"]);
  // The table says which services push (`push: true`) and compose gives each the key AND the directory, and no other service either.
  assert.deepEqual(Object.keys(SERVICES).filter((n) => SERVICES[n].push).sort(), pushers);
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "/run/vera/push")).sort(), pushers);
  // The head's shared key: the two services that answer the head's browser routes, the live reader behind the panel, which answers nobody without it, and the browser broker,
  // which starts browsers only for a caller that holds it.
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "browser-gate.key")).sort(), ["browser-broker", "browser-live", "dispatch", "escalation"]);
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "/run/vera/artifacts")).sort(), ["artifacts", "escalation"]);
  assert.ok(compose.services.escalation.volumes.map(String).some((v) => v.endsWith("/run/vera/artifacts:ro")), "escalation only reads them");
});

test("the sandbox egress service and the workspace service share one directory of sockets, and the guard names the same path: nothing is published and no run is given more than its own person's directory", () => {
  const compose = loadCompose();
  const sockets = "${VERA_SANDBOX_SOCKETS:-/nonexistent}";
  for (const name of ["workspace", "sandbox-egress", "docker-guard-sandbox"]) assert.equal(compose.services[name].environment.VERA_SANDBOX_SOCKETS, sockets, `${name} names the directory of the sandbox sockets`);
  const mounts = (name) => compose.services[name].volumes.map(String).filter((v) => v.includes("VERA_SANDBOX_SOCKETS"));
  assert.deepEqual(mounts("sandbox-egress"), [`${sockets}:${sockets}`], "the egress service listens in it");
  assert.deepEqual(mounts("workspace"), [`${sockets}:${sockets}:ro`], "the workspace service only connects to its control socket");
  assert.deepEqual(mounts("docker-guard-sandbox"), [], "the guard names the directory and never mounts it");
  assert.deepEqual(mounts("settings"), [`${sockets}:${sockets}:ro`], "`veractl up` in the Settings service finds it made");
  assert.ok(compose.services["docker-guard-settings"].environment.DOCKER_GUARD_BIND_ROOTS.includes(sockets));
  // No other service sees the directory: not a coding agent's, not a browser's.
  assert.deepEqual(Object.entries(compose.services).filter(([, service]) => JSON.stringify(service.volumes ?? []).includes("VERA_SANDBOX_SOCKETS")).map(([name]) => name).sort(), ["sandbox-egress", "settings", "workspace"]);
  assert.equal(compose.services["sandbox-egress"].ports, undefined, "it listens on no port at all");
  assert.equal(compose.services.workspace.depends_on["docker-guard-sandbox"].condition, "service_started");
  assert.ok(compose.services["sandbox-egress"].healthcheck.test.includes(`${sockets}/control.sock`), "the container is healthy when its control socket answers");
});

test("every service has a process limit, and the worker image's is the larger", () => {
  const compose = loadCompose();
  for (const name of [...Object.keys(SERVICES), "docker-guard", "docker-guard-agents", "proxy", "tunnel"]) assert.ok(compose.services[name].pids_limit > 0, name);
  assert.ok(compose.services.dispatch.pids_limit > compose.services.watch.pids_limit);
});

test("the services that run omp or an agent use the worker image and the rest the services image", () => {
  const compose = loadCompose();
  for (const [name, def] of Object.entries(SERVICES)) {
    const image = compose.services[name].image;
    assert.match(image, def.image === "worker" ? /VERA_WORKER_IMAGE/ : /VERA_SERVICES_IMAGE/, name);
  }
});

test("the proxy is the only wide bind of the project and its own files are the rendered Caddyfile and two volumes", () => {
  const compose = loadCompose();
  assert.deepEqual(compose.services.proxy.volumes.map(String), ["${VERA_STATE:-/dev/null}/caddy/Caddyfile:/etc/caddy/Caddyfile:ro", "proxy-data:/data", "proxy-config:/config"]);
  // Except telegram-mcp, which listens on every interface of ITS OWN network (the gate has to reach it there) and publishes nothing.
  const { "telegram-mcp": telegram, ...rest } = compose.services;
  assert.ok(!JSON.stringify(rest).includes("0.0.0.0"), "nothing binds every interface by name");
  assert.equal(telegram.ports, undefined, "the one that does is not published");
});

test("every command of a profile service runs run-service.mjs by its own name, so the unit table is the one source", () => {
  const compose = loadCompose();
  for (const name of Object.keys(SERVICES)) assert.deepEqual(compose.services[name].command, ["node", "src/install/run-service.mjs", name]);
});

test("the reaper joins dispatch's process namespace, which is how it tells a run whose supervisor is alive", () => {
  const compose = loadCompose();
  assert.equal(compose.services.reap.pid, "service:dispatch");
  assert.equal(compose.services.reap.depends_on.dispatch.condition, "service_started");
  for (const name of Object.keys(SERVICES).filter((n) => n !== "reap")) assert.equal(compose.services[name].pid, undefined, `${name} keeps its own process namespace`);
  assert.ok(!compose.services.reap.volumes.map(String).some((v) => /docker\.sock|vapid|identity|browser-gate/.test(v)), "no socket and no key");
});

test("the identity key is mounted read-only into exactly the services that verify a signed identity, and the vault key into none but the secrets broker (settings has the administrator's home)", () => {
  const compose = loadCompose();
  const has = (name, needle) => compose.services[name].volumes.map(String).some((v) => v.includes(needle));
  assert.deepEqual(Object.keys(SERVICES).filter((n) => has(n, "/run/vera/identity.key")).sort(), ["artifacts", "browser-broker", "browser-live", "dispatch", "escalation", "memory-gate", "pages", "skills", "watch", "websearch", "workspace"]);
  for (const name of Object.keys(SERVICES).filter((n) => n !== "secrets-broker")) for (const v of compose.services[name].volumes.map(String)) {
    assert.ok(!v.includes("vault.key") && !v.includes("VERA_VAULT"), `${name} mounts ${v}`);
    if (v.includes("identity.key")) assert.ok(v.endsWith(":ro"), `${name}: the identity key is read-only`);
  }
  assert.equal(compose.services.dispatch.environment.VERA_IDENTITY_KEY_FILE, "/run/vera/identity.key");
});

test("the audit and vault keys are in the administrator's home alone: no service but settings mounts the config home's audit, vault or identity-by-directory", () => {
  const compose = loadCompose();
  for (const [name, service] of Object.entries(compose.services)) {
    if (name === "settings" || name === "secrets-broker" || !(SERVICES[name] || name.startsWith("docker-guard"))) continue;
    for (const v of (service.volumes ?? []).map(String)) assert.ok(!/\/audit(\/|:)|audit\.key|vault/.test(v), `${name} mounts ${v}`);
  }
});

test("the subscription proxy is a pinned container of the project with no systemd unit, loopback by its own config, and mounts only its config and its sign-ins", () => {
  const compose = loadCompose();
  const proxy = compose.services["subscription-proxy"];
  assert.deepEqual(proxy.profiles, ["subscription-proxy"]);
  assert.ok(!("subscription-proxy" in SERVICES), "a container service with no unit: not a run-service one");
  assert.match(proxy.image, /^eceasy\/cli-proxy-api:v[0-9.]+@sha256:[0-9a-f]{64}$/);
  assert.equal(proxy.network_mode, "host");
  assert.equal(proxy.ports, undefined);
  assert.equal(proxy.read_only, true);
  assert.deepEqual(proxy.cap_drop, ["ALL"]);
  assert.deepEqual(proxy.security_opt, ["no-new-privileges:true"]);
  assert.equal(proxy.user, "1000:1000");
  assert.equal(proxy.init, true);
  assert.ok(proxy.mem_limit);
  assert.ok(!JSON.stringify(proxy).includes("0.0.0.0"));
  assert.deepEqual(proxy.volumes.map((v) => v.replace(/^\$\{[A-Z_]+[^}]*\}/, "$DIR")), ["$DIR/subscription-proxy.yaml:/CLIProxyAPI/config.yaml:ro", "$DIR/subscription-proxy:/auths"]);
  // Never the image's own Asia/Shanghai, since the proxy tells the model "Today's date is" in its own zone.
  assert.equal(proxy.environment.TZ, "${VERA_TIMEZONE:-UTC}");
});

test("the budget guard and the settings service are given the proxy's port", () => {
  const compose = loadCompose();
  for (const name of ["budget-guard", "settings"]) assert.match(String(compose.services[name].environment.VERA_SUBSCRIPTION_PROXY_PORT), /VERA_SUBSCRIPTION_PROXY_PORT:-8331/);
});

// --- the head behind a door, and the head an update starts beside it -----------------------------------------

test("the head and the next head are the same container on two ports, and the next one fires no scheduled chat", () => {
  const { api, "api-next": next } = loadCompose().services;
  const env = (service) => Object.fromEntries(service.environment.map((line) => line.split(/=(.*)/s).slice(0, 2)));
  assert.equal(env(api).PORT, "${VERA_HEAD_PORT:-3080}", "the devbox's head keeps 3080 when nothing says otherwise");
  assert.equal(env(next).PORT, "${VERA_HEAD_NEXT_PORT:-3082}");
  assert.equal(env(next).SCHEDULES_DISABLED, "true", "two heads must never fire the same scheduled chat");
  assert.equal(env(api).SCHEDULES_DISABLED, undefined);
  // Everything else that makes it the head is shared: the same files, the same mounts, the same database and the same limits.
  for (const key of ["network_mode", "user", "init", "env_file", "volumes", "depends_on", "mem_limit", "restart"]) assert.deepEqual(next[key], api[key], key);
  assert.deepEqual(next.profiles, ["head-next"], "no render turns it on: only an update starts it");
  assert.equal(api.profiles, undefined);
  assert.notEqual(next.container_name, api.container_name);
  assert.equal(next.container_name, "vera-librechat-next");
  // Its image is the one an update names, and defaults to a name no install has so that a forgotten variable cannot start the running head's image twice.
  assert.match(next.image, /^\$\{LIBRECHAT_IMAGE_NEXT:-/);
  const { MONGO_URI, MEILI_HOST, NODE_ENV } = env(next);
  assert.deepEqual([MONGO_URI, MEILI_HOST, NODE_ENV], [env(api).MONGO_URI, env(api).MEILI_HOST, env(api).NODE_ENV]);
});

test("the door is the proxy's image under a profile of its own, on the host's loopback, with nothing mounted but its own configuration", () => {
  const { services } = loadCompose();
  const door = services["head-switch"];
  assert.equal(door.image, services.proxy.image, "the same pinned Caddy: a release changes what is behind the door and never replaces the door");
  assert.deepEqual(door.profiles, ["head-switch"]);
  assert.equal(door.network_mode, "host");
  assert.equal(door.read_only, true);
  assert.deepEqual(door.cap_drop, ["ALL"]);
  assert.deepEqual(door.cap_add, ["NET_BIND_SERVICE"], "the binary's own file capability needs it in the bounding set");
  assert.equal(door.ports, undefined, "host networking publishes nothing");
  assert.deepEqual(door.volumes.map((v) => v.replace(/^\$\{[A-Z_]+[^}]*\}/, "$DIR")), ["$DIR/head-switch:/etc/caddy:ro"]);
  assert.ok(!("head-switch" in SERVICES) && !("api-next" in SERVICES), "neither is a run-service one");
});

test("the settings guard is told the one image and the one root an updater container may have", () => {
  const guard = loadCompose().services["docker-guard-settings"].environment;
  assert.equal(guard.DOCKER_GUARD_UPDATE_IMAGE, "${VERA_SERVICES_IMAGE:-vera-services:latest}");
  assert.match(guard.DOCKER_GUARD_UPDATE_ROOT, /VERA_ROOT/);
});

test("the settings service sees the two socket directories its apply makes sure of, read-only, so it can never listen in them", () => {
  const volumes = loadCompose().services.settings.volumes.map(String);
  for (const env of ["VERA_AGENT_SOCKETS", "VERA_MEMORY_SOCKETS"]) {
    const mount = volumes.find((v) => v.startsWith(`\${${env}:`));
    assert.ok(mount, `settings mounts ${env}`);
    assert.ok(mount.endsWith(":ro"), `settings mounts ${env} read-only`);
  }
});

test("a sandbox run's mounts are named on the host: the workspace service and its guard are told the same workspace directory and image, and the guard starts with the service", () => {
  const compose = loadCompose();
  const [service, guard] = [compose.services.workspace, compose.services["docker-guard-sandbox"]];
  assert.equal(service.environment.VERA_WORKSPACE_HOST_DIR, "${VERA_DATA:-/nonexistent}/workspace");
  assert.equal(guard.environment.VERA_WORKSPACE_HOST_DIR, service.environment.VERA_WORKSPACE_HOST_DIR, "the guard allows binds under the directory the service names");
  assert.equal(guard.environment.VERA_SANDBOX_IMAGE, service.environment.VERA_SANDBOX_IMAGE, "the guard allows the image the service runs");
  assert.ok(service.volumes.some((v) => String(v).endsWith(":/run/vera/workspace")), "the service itself mounts it at VERA_WORKSPACE_DIR");
  assert.deepEqual(guard.profiles, service.profiles, "no guard without the service, and no service without its guard");
  assert.ok(guard.depends_on === undefined && service.depends_on["docker-guard-sandbox"].condition === "service_started");
  assert.equal(guard.volumes.filter((v) => String(v).includes("workspace")).length, 0, "the guard mounts no workspace data: it judges names, it never reads files");
});

// --- the request-only services and the activator that starts them (LOR-1399) ----------------------------------------

test("the lazy guard may start and stop exactly the containers of the request-only services, and the activator holds their addresses and starts nothing else", () => {
  const compose = loadCompose();
  const named = String(compose.services["docker-guard-lazy"].environment.DOCKER_GUARD_LAZY_CONTAINERS).split(",").sort();
  assert.deepEqual(named, [...LAZY_CONTAINERS].sort(), "compose.yml and the table name the same containers");
  for (const service of LAZY_COMPOSE_SERVICES) assert.equal(compose.services[service].container_name, containerOf(service), `${service}: the name the guard allows`);
  // The guard is the activator's alone, rides its profile, and the activator is a loopback service that publishes nothing and holds no credential of its own.
  assert.deepEqual(compose.services["docker-guard-lazy"].profiles, ["activator"]);
  assert.equal(compose.services.activator.depends_on["docker-guard-lazy"].condition, "service_started");
  assert.equal(compose.services.activator.ports, undefined);
  assert.equal(compose.services.activator.environment.VERA_LAZY_IDLE_MINUTES, "${VERA_LAZY_IDLE_MINUTES:-15}", "fifteen minutes unless the install says otherwise");
  assert.ok(!compose.services["docker-guard-lazy"].volumes.map(String).some((v) => v.includes("tenant") || v.includes("credentials")), "the guard serves no tenant and holds no credential");
  assert.deepEqual(Object.entries(compose.services).filter(([, service]) => (service.volumes ?? []).some((v) => String(v).startsWith("docker-guard-lazy-socket"))).map(([name]) => name).sort(), ["activator", "docker-guard-lazy"]);
});
