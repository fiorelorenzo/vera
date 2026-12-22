import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { decide, settingsOptionsFromEnv, settingsPolicyFromTenant } from "./docker-guard.mjs";

// LOR-1418: a render from Settings runs `docker compose up -d` through the settings guard, and compose recreates every service whose image digest or configuration it sees differently
// (the services image's Compose is not the host's: LOR-1403). A service the guard refuses to create fails that render half way, so this walks EVERY service of deploy/compose/compose.yml,
// builds the create request the way compose does from the service's definition, and has the guard judge it, under the name compose gives it and under the temporary `<hash>_<name>` one it
// gives a container it is replacing.
const HERE = dirname(fileURLToPath(import.meta.url));
const COMPOSE = parse(readFileSync(join(HERE, "../../deploy/compose/compose.yml"), "utf8"), { merge: true });
const PROJECT = "vera";

// What a Settings render never creates through this guard, each with the reason. A service not listed here must be accepted: a new service fails this test until it is either admitted
// by the guard's policy or put here on purpose.
const NOT_CREATED_BY_SETTINGS = {
  "docker-guard-settings": "the settings guard itself: the installer recreates it, never the service it confines (checkProjectCreate refuses it by name)",
};

const ROOT = "/srv/vera";
const VARS = {
  VERA_ROOT: ROOT,
  VERA_HOME: `${ROOT}/admin`,
  VERA_SVC_HOME: `${ROOT}/home`,
  VERA_STATE: `${ROOT}/admin/.local/state/vera/vera`,
  VERA_DATA: `${ROOT}/admin/.local/state/vera/vera/data`,
  VERA_REPO: `${ROOT}/product`,
  VERA_CONFIG_HOME: `${ROOT}/admin/.config/vera`,
  VERA_TENANT_DIR: `${ROOT}/admin/.config/vera/tenants/vera`,
  VERA_CLIENTS_DIR: `${ROOT}/admin/.config/vera/credentials`,
  VERA_PUSH_STATE: `${ROOT}/admin/.local/state/vera/push`,
  VERA_SKILLS: `${ROOT}/admin/.config/vera/skills`,
  VERA_SKILLS_PRODUCT: `${ROOT}/product/skills`,
  VERA_ARTIFACTS: `${ROOT}/admin/.local/state/vera/artifacts`,
  VERA_BEDROCK: `${ROOT}/home/.local/state/vera/vera/broker/bedrock`,
  VERA_MEMORY_SOCKETS: `${ROOT}/run/sockets/memory`,
  VERA_SANDBOX_SOCKETS: `${ROOT}/run/sockets/sandbox`,
};

/** Compose's own interpolation: `${VAR}`, `${VAR:-default}`, `${VAR:?message}`. */
function interpolate(value, where) {
  if (typeof value !== "string") return value;
  const out = value.replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name, op, rest) => {
    const set = VARS[name];
    if (set !== undefined && set !== "") return set;
    if (op === "-") return rest;
    if (op === "?") return `${VARS.VERA_STATE}`;
    throw new Error(`${where}: ${name} has no value in this test`);
  });
  assert.ok(!out.includes("${"), `${where}: an interpolation this test does not understand: ${value}`);
  return out;
}
const deep = (v, where) => (Array.isArray(v) ? v.map((x) => deep(x, where)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, where)])) : interpolate(v, where));

const BYTES = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const bytes = (s) => (typeof s === "number" ? s : Number(/^(\d+)([bkmg])?$/i.exec(s)[1]) * BYTES[(/^(\d+)([bkmg])?$/i.exec(s)[2] ?? "b").toLowerCase()]);
const seconds = (s) => Number(/^(\d+)s$/.exec(s)[1]);

// The service keys this builder turns into the create request. One it does not know fails the test: a new compose field may widen what the container gets, and the guard has to see it.
const HANDLED = new Set(["image", "container_name", "restart", "network_mode", "user", "init", "command", "entrypoint", "environment", "env_file", "volumes", "depends_on", "mem_limit", "profiles", "read_only", "cap_drop", "cap_add", "security_opt", "tmpfs", "pids_limit", "ports", "healthcheck", "networks", "labels", "working_dir", "stop_grace_period", "build", "group_add", "shm_size"]);

/** The container-create request compose 5.6 sends for a service, as `[name, body]`. */
function createRequest(service) {
  const def = deep(COMPOSE.services[service], service);
  const unknown = Object.keys(def).filter((key) => !HANDLED.has(key));
  assert.deepEqual(unknown, [], `${service}: compose.yml sets ${unknown.join(", ")}, which this test does not know how to put in a create request`);
  const host = { ContainerIDFile: "", LogConfig: { Type: "", Config: null }, RestartPolicy: { Name: def.restart ?? "", MaximumRetryCount: 0 }, Init: def.init === true, ReadonlyRootfs: def.read_only === true, PidsLimit: def.pids_limit ?? 0 };
  const binds = [];
  for (const spec of def.volumes ?? []) {
    assert.equal(typeof spec, "string", `${service}: a long-form volume`);
    const [source, ...rest] = spec.split(":");
    assert.ok(source.startsWith("/") || /^[a-z][a-z0-9_-]*$/.test(source), `${service}: volume source ${source}`);
    binds.push([source.startsWith("/") ? source : `${PROJECT}_${source}`, ...rest].join(":"));
  }
  if (binds.length) host.Binds = binds;
  if (def.cap_add) host.CapAdd = def.cap_add.map((cap) => `CAP_${cap}`); // the daemon's spelling, which compose 5.6 sends
  if (def.cap_drop) host.CapDrop = def.cap_drop.map((cap) => (cap === "ALL" ? "ALL" : `CAP_${cap}`));
  if (def.security_opt) host.SecurityOpt = def.security_opt;
  if (def.tmpfs) host.Tmpfs = Object.fromEntries(def.tmpfs.map((t) => t.split(":")).map(([path, opts]) => [path, opts ?? ""]));
  if (def.mem_limit) host.Memory = bytes(def.mem_limit);
  if (def.shm_size) host.ShmSize = bytes(def.shm_size);
  if (def.group_add) host.GroupAdd = def.group_add.map(String);
  // Compose names another service's namespace by that container's id.
  const network = def.network_mode?.startsWith("service:") ? `container:${"a".repeat(64)}` : def.network_mode ?? (def.networks ? `${PROJECT}_${Object.keys(def.networks)[0]}` : "default");
  host.NetworkMode = network;
  const exposed = {};
  for (const port of def.ports ?? []) {
    const [ip, hostPort, containerPort] = String(port).split(":");
    (host.PortBindings ??= {})[`${containerPort}/tcp`] = [{ HostIp: ip, HostPort: hostPort }];
    exposed[`${containerPort}/tcp`] = {};
  }
  const body = {
    Image: def.image,
    User: def.user === undefined ? "" : String(def.user),
    Env: Object.entries(def.environment ?? {}).map(([k, v]) => `${k}=${v}`),
    Labels: { ...(def.labels ?? {}), "com.docker.compose.project": PROJECT, "com.docker.compose.service": service, "com.docker.compose.version": "5.6.0" },
    WorkingDir: def.working_dir ?? "",
    HostConfig: host,
  };
  if (def.command) body.Cmd = def.command;
  if (def.entrypoint) body.Entrypoint = def.entrypoint;
  if (Object.keys(exposed).length) body.ExposedPorts = exposed;
  if (def.stop_grace_period) body.StopTimeout = seconds(def.stop_grace_period);
  return [def.container_name, body];
}

// The settings guard as the install builds it: the images and bind roots are the ones compose.yml hands the `docker-guard-settings` service, interpolated here.
const guardEnv = deep(COMPOSE.services["docker-guard-settings"].environment, "docker-guard-settings");
const policy = () => settingsPolicyFromTenant({ id: PROJECT }, settingsOptionsFromEnv({ ...guardEnv, DOCKER_GUARD_PROJECT: PROJECT }));
const create = (name, body, p = policy()) => decide(p, { method: "POST", path: "/v1.56/containers/create", query: new URLSearchParams({ name }), body });
const clone = (x) => JSON.parse(JSON.stringify(x));

test("every service of compose.yml that a render may create or recreate is accepted by the settings guard, under its name and under the temporary one compose gives it while replacing it", () => {
  const services = Object.keys(COMPOSE.services);
  assert.ok(services.length > 30, "the compose file was read");
  for (const unknown of Object.keys(NOT_CREATED_BY_SETTINGS)) assert.ok(services.includes(unknown), `${unknown} is classified here but is no longer a service`);
  const refused = [];
  for (const service of services) {
    const [name, body] = createRequest(service);
    if (service in NOT_CREATED_BY_SETTINGS) {
      assert.equal(create(name, body).allow, false, `${service} is listed as never created by Settings, yet the guard accepts it`);
      continue;
    }
    for (const asked of [name, `cebc77d7eaeb_${name}`]) {
      const verdict = create(asked, { ...clone(body), Labels: { ...body.Labels, ...(asked === name ? {} : { "com.docker.compose.replace": name }) } });
      if (!verdict.allow) refused.push(`${service} (create ${asked}): ${verdict.reason}`);
    }
    const rename = decide(policy(), { method: "POST", path: `/v1.56/containers/${name}/rename`, query: new URLSearchParams({ name: `cebc77d7eaeb_${name}` }) });
    if (!rename.allow) refused.push(`${service} (rename to cebc77d7eaeb_${name}): ${rename.reason}`);
  }
  assert.deepEqual(refused, [], `the settings guard refuses what a render would create:\n${refused.join("\n")}`);
});

test("the guard stays default-deny for what a service is given: another container, another capability or a wider mount is refused", () => {
  const [name, body] = createRequest("openwa");
  assert.equal(create(name, body).allow, true);
  const refuses = (asked, mutate, pattern) => {
    const copy = clone(body);
    mutate?.(copy);
    const verdict = create(asked, copy);
    assert.equal(verdict.allow, false, JSON.stringify(verdict));
    assert.match(verdict.reason, pattern);
  };
  refuses(name, (b) => { b.HostConfig.CapAdd.push("CAP_SYS_ADMIN"); }, /capability CAP_SYS_ADMIN is refused/);
  refuses(name, (b) => { b.HostConfig.CapAdd.push("CAP_NET_BIND_SERVICE"); }, /capability CAP_NET_BIND_SERVICE is refused/);
  refuses(name, (b) => { b.HostConfig.CapAdd = ["CAP_NET_RAW"]; }, /capability CAP_NET_RAW is refused/);
  refuses(name, (b) => { b.HostConfig.Privileged = true; }, /privileged/);
  refuses(name, (b) => { b.HostConfig.Binds = ["/etc:/app/data"]; }, /outside the install's own directories/);
  refuses(name, (b) => { b.Image = "ghcr.io/rmyndharis/openwa:latest"; }, /not one this install runs/);
  refuses(name, (b) => { b.Labels["com.docker.compose.project"] = "other"; }, /not labelled/);
  refuses("evil-openwa", null, /not one of this project's/);
  refuses("cebc77d7eaeb_other-openwa", null, /not one of this project's/);
  // The capabilities are OpenWA's own: another service's container with them is refused, and OpenWA's with the door's capability alone is too.
  refuses("vera-pages", null, /capability CAP_CHOWN is refused/);
  const [doorName, door] = createRequest("head-switch");
  assert.equal(create(doorName, door).allow, true);
  const widened = clone(door);
  widened.HostConfig.CapAdd.push("CAP_CHOWN");
  assert.match(create(doorName, widened).reason, /capability CAP_CHOWN is refused/);
});
