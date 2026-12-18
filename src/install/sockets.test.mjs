// What a host firewall cannot cut. The services of the compose install that containers reach (dispatch's run channel and relay, the memory gate's listener for run tokens,
// Hindsight's model relay) listen on Unix sockets in two directories of the install, and the containers are given those directories; no service names an address of a bridge's gateway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { AGENT_CHANNELS, HINDSIGHT_RELAY, ensureSocketDirs, socketDirsOf } from "../shared/agent-sockets.mjs";
import { HINDSIGHT_RELAY_SERVICE, extractionTarget } from "../services/memory-gate/hindsight-compose.mjs";
import { composeProfileLines, profilesFor } from "./render-compose.mjs";
import { serviceValues } from "./service-spec.mjs";
import { expectedServices } from "./doctor-compose.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
const onPlan = () => composeTenant({ features: "standard" }, (t) => {
  t.features.subscriptionProxy = true;
  t.features.settings = true;
  // The one Claude-wire provider of the tenant is the plan: every model reference keeps pointing at it.
  const old = t.models.providers.find((p) => p.kind === "anthropic");
  const { id, models } = old;
  Object.keys(old).forEach((key) => delete old[key]);
  Object.assign(old, { id, kind: "subscription", service: "claude", label: "Claude plan", models: [...models, { id: "claude-haiku-5-5", label: "Haiku" }] });
  t.models.routing.memoryAgent = `${id}/claude-haiku-5-5`;
});
const lines = (tenant, env = {}) => composeProfileLines(tenant, { home: "/srv/vera/admin", tenantDir: "/t", clientsDir: "/c", env, values: serviceValues(tenant, WHERE) });

test("compose.env names the three socket directories under the install's root, and nothing of the install's own addresses is among its lines", () => {
  const { lines: out } = lines(onPlan());
  assert.ok(out.includes("VERA_AGENT_SOCKETS=/srv/vera/run/sockets/agents") && out.includes("VERA_MEMORY_SOCKETS=/srv/vera/run/sockets/memory") && out.includes("VERA_SANDBOX_SOCKETS=/srv/vera/run/sockets/sandbox"));
  assert.ok(lines(onPlan(), { VERA_ROOT: "/data/a" }).lines.includes("VERA_AGENT_SOCKETS=/data/a/run/sockets/agents"));
  assert.deepEqual(socketDirsOf("/srv/vera"), { agents: "/srv/vera/run/sockets/agents", memory: "/srv/vera/run/sockets/memory", sandbox: "/srv/vera/run/sockets/sandbox" });
});

test("the directories are made by the installer's and `up`'s call, readable by anyone who may open them and writable by the owner alone", () => {
  const root = mkdtempSync(join(tmpdir(), "sockets-root-"));
  try {
    const made = ensureSocketDirs(root);
    for (const dir of Object.values(made)) assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.deepEqual(ensureSocketDirs(root), made, "again changes nothing");
    assert.ok(existsSync(join(root, "run", "sockets", "agents")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the relay's service is on only for a memory model on a plan, and then it is an expected container of the install, with no credentials", () => {
  const off = composeTenant({ features: "standard" });
  assert.ok(!profilesFor(off, serviceValues(off, WHERE)).includes("hindsight-relay"), "a key's provider needs no relay");
  const on = onPlan();
  const profiles = profilesFor(on, serviceValues(on, WHERE));
  assert.ok(profiles.includes("hindsight-relay") && profiles.includes("hindsight"));
  assert.ok(!lines(on).services.includes("hindsight-relay"), "a forwarder holds no secret");
  assert.ok(expectedServices(on, WHERE).includes("hindsight-relay"), "doctor and the installation's check read its container's health");
});

test("Hindsight reaches a plan at the relay service's address on its own bridge, a neighbour: the gateway, which is the host, is never named", () => {
  const target = extractionTarget(onPlan());
  assert.equal(target.baseUrl, "http://172.30.6.12:8334");
  const service = compose.services["hindsight-relay"];
  assert.deepEqual(service.profiles, ["hindsight-relay"]);
  assert.deepEqual(service.networks, { memory: { ipv4_address: HINDSIGHT_RELAY_SERVICE.address } });
  assert.equal(service.environment.FORWARD, `${HINDSIGHT_RELAY_SERVICE.port}=\${VERA_MEMORY_SOCKETS:-/nonexistent}/${HINDSIGHT_RELAY.socket}`);
  assert.deepEqual(service.command, ["node", "src/install/socket-forward.mjs"]);
  assert.deepEqual(service.volumes, ["${VERA_MEMORY_SOCKETS:-/nonexistent}:${VERA_MEMORY_SOCKETS:-/nonexistent}:ro"]);
  assert.deepEqual(service.cap_drop, ["ALL"]);
  assert.ok(service.read_only === true && service.security_opt.includes("no-new-privileges:true") && service.healthcheck.test.includes(`\${VERA_MEMORY_SOCKETS:-/nonexistent}/${HINDSIGHT_RELAY.socket}`));
  assert.equal(service.ports, undefined, "it publishes nothing");
  // Hindsight's own container holds nothing of this: recreating it leaves the path as it was.
  const hindsight = compose.services.hindsight;
  assert.equal(hindsight.volumes.length, 1);
  assert.equal(hindsight.network_mode, undefined);
  assert.ok(!JSON.stringify(hindsight).includes("sockets"));
});

test("each socket is made by the service that listens on it, in the directory its readers are given, and the health of each is the container's", () => {
  const dir = "${VERA_AGENT_SOCKETS:-/nonexistent}";
  const mem = "${VERA_MEMORY_SOCKETS:-/nonexistent}";
  assert.deepEqual(Object.values(AGENT_CHANNELS).map((c) => c.socket), ["run.sock", "memory.sock", "relay.sock"]);
  const dispatch = compose.services.dispatch;
  const gate = compose.services["memory-gate"];
  assert.ok(dispatch.volumes.includes(`${dir}:${dir}`) && gate.volumes.includes(`${mem}:${mem}`));
  assert.ok(!gate.volumes.includes(`${dir}:${dir}`) && gate.environment.VERA_AGENT_SOCKETS === undefined, "the gate has no listener in the agents' directory");
  assert.ok(!dispatch.volumes.some((v) => String(v).includes("VERA_MEMORY_SOCKETS")), "dispatch never sees Hindsight's directory");
  assert.ok(dispatch.healthcheck.test.includes(`${dir}/run.sock`));
  assert.ok(gate.healthcheck.test.join(" ").includes("8333"), "the gate's health is its loopback port");
  // The settings guard knows the two directories as bind roots, and not the install's whole root.
  const roots = String(compose.services["docker-guard-settings"].environment.DOCKER_GUARD_BIND_ROOTS);
  assert.ok(roots.includes(dir) && roots.includes(mem), "the settings guard lets a container of the project mount these two directories");
  assert.ok(!roots.includes("${VERA_ROOT"), "and not the install's whole root");
});
