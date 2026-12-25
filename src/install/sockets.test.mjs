// What a host firewall cannot cut. The services of the compose install that containers reach (dispatch's run channel and relay, the memory gate's listener for run tokens,
// Hindsight's model relay) listen on Unix sockets in two directories of the install, and the containers are given those directories; no service names an address of a bridge's gateway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { HINDSIGHT_RELAY, ensureSocketDirs, socketDirsOf } from "../shared/sockets.mjs";
import { HINDSIGHT_RELAY_SERVICE, extractionTarget } from "../services/memory-gate/hindsight-compose.mjs";
import { composeProfileLines, profilesFor, serviceInputsDigest } from "./render-compose.mjs";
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
const BEDROCK_MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
const onBedrock = () => composeTenant({ features: "standard" }, (t) => {
  // Beside the Anthropic provider the research service needs: the memory model alone is on Bedrock.
  t.models.providers.push({ id: "bedrock", kind: "bedrock", region: "eu-west-1", label: "Bedrock", models: [{ id: BEDROCK_MODEL, label: "Haiku" }] });
  t.models.routing.memoryAgent = `bedrock/${BEDROCK_MODEL}`;
});
const lines = (tenant, env = {}) => composeProfileLines(tenant, { home: "/srv/vera/admin", tenantDir: "/t", clientsDir: "/c", env, values: serviceValues(tenant, WHERE) });

test("compose.env names the two socket directories under the install's root, and nothing of the install's own addresses is among its lines", () => {
  const { lines: out } = lines(onPlan());
  assert.ok(!out.some((line) => line.startsWith("VERA_AGENT_SOCKETS")) && out.includes("VERA_MEMORY_SOCKETS=/srv/vera/run/sockets/memory") && out.includes("VERA_SANDBOX_SOCKETS=/srv/vera/run/sockets/sandbox"));
  assert.ok(lines(onPlan(), { VERA_ROOT: "/data/a" }).lines.includes("VERA_MEMORY_SOCKETS=/data/a/run/sockets/memory"));
  assert.deepEqual(socketDirsOf("/srv/vera"), { memory: "/srv/vera/run/sockets/memory", sandbox: "/srv/vera/run/sockets/sandbox" });
});

test("the directories are made by the installer's and `up`'s call, readable by anyone who may open them and writable by the owner alone", () => {
  const root = mkdtempSync(join(tmpdir(), "sockets-root-"));
  try {
    const made = ensureSocketDirs(root);
    for (const dir of Object.values(made)) assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.deepEqual(ensureSocketDirs(root), made, "again changes nothing");
    assert.ok(!existsSync(join(root, "run", "sockets", "agents")), "nothing listens in an agents' directory any more, so none is made");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the relay's service is on with memory, whatever the memory model is paid with, and is an expected container of the install with no credentials", () => {
  const off = composeTenant({ features: "minimal" });
  assert.ok(!profilesFor(off, serviceValues(off, WHERE)).includes("hindsight-relay"), "no memory, no relay");
  const key = composeTenant({ features: "standard" });
  assert.ok(profilesFor(key, serviceValues(key, WHERE)).includes("hindsight-relay"), "a person's archive is paid through it on an installation that pays by key too");
  const on = onPlan();
  const profiles = profilesFor(on, serviceValues(on, WHERE));
  assert.ok(profiles.includes("hindsight-relay") && profiles.includes("hindsight"));
  assert.ok(!lines(on).services.includes("hindsight-relay"), "a forwarder holds no secret");
  assert.ok(expectedServices(on, WHERE).includes("hindsight-relay"), "doctor and the installation's check read its container's health");
  // A Bedrock memory model is reached through the same relay, and the service holds nothing: the gate signs for Bedrock, so no AWS value is among what any service is given.
  const bedrock = onBedrock();
  assert.ok(profilesFor(bedrock, serviceValues(bedrock, WHERE)).includes("hindsight-relay"));
  assert.ok(expectedServices(bedrock, WHERE).includes("hindsight-relay"));
  assert.ok(!lines(bedrock).services.includes("hindsight-relay"));
});

test("a memory model on Bedrock is Hindsight's on the relay's address too", () => {
  assert.equal(extractionTarget(onBedrock()).baseUrl, "http://172.30.6.12:8334");
});

test("the gate's inputs digest follows the memory model and its provider and nothing else of `models`: a price, a model list or another provider leaves the gate running", () => {
  const digest = (t) => serviceInputsDigest("memory-gate", t, WHERE);
  const base = digest(onBedrock());
  const edited = (change) => { const t = onBedrock(); change(t); return digest(t); };
  assert.equal(edited((t) => { t.models.providers.find((p) => p.id === "bedrock").models[0].price = { input: 9, output: 9 }; }), base, "a price");
  assert.equal(edited((t) => { t.models.providers.find((p) => p.id === "bedrock").models.push({ id: "other", label: "other" }); }), base, "a model of the same provider");
  assert.equal(edited((t) => { t.models.providers.find((p) => p.kind === "anthropic").label = "renamed"; }), base, "another provider");
  assert.notEqual(edited((t) => { t.models.providers.find((p) => p.id === "bedrock").region = "eu-central-1"; }), base, "the region the relay signs for");
  assert.notEqual(edited((t) => { t.models.providers.find((p) => p.id === "bedrock").guardrail = { id: "g", version: "1" }; }), base, "a guardrail");
  assert.notEqual(digest(onPlan()), base, "the memory model moved to another provider");
  const toAnthropic = onBedrock();
  toAnthropic.models.routing.memoryAgent = toAnthropic.models.routing.chat;
  assert.notEqual(digest(toAnthropic), base, "the memory model moved off Bedrock");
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
  // Hindsight's own container holds no socket, only its data and the request extension, read only: recreating it leaves the path as it was.
  const hindsight = compose.services.hindsight;
  assert.deepEqual(hindsight.volumes, ["hindsight-data:/home/hindsight/.pg0", "${VERA_STATE}/hindsight-payer:/opt/vera-payer:ro"]);
  assert.equal(hindsight.environment.HINDSIGHT_API_LLM_REQUEST_RELAY, `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}`);
  assert.equal(hindsight.network_mode, undefined);
  assert.ok(!JSON.stringify(hindsight).includes("sockets"));
});

test("each socket is made by the service that listens on it, in the directory its readers are given, and the health of each is the container's", () => {
  const mem = "${VERA_MEMORY_SOCKETS:-/nonexistent}";
  const gate = compose.services["memory-gate"];
  assert.ok(gate.volumes.includes(`${mem}:${mem}`));
  assert.equal(gate.environment.VERA_AGENT_SOCKETS, undefined);
  assert.ok(gate.healthcheck.test.join(" ").includes("8333"), "the gate's health is its loopback port");
  // The settings guard knows the directories as bind roots, and not the install's whole root.
  const roots = String(compose.services["docker-guard-settings"].environment.DOCKER_GUARD_BIND_ROOTS);
  assert.ok(roots.includes(mem) && roots.includes("${VERA_SANDBOX_SOCKETS"), "the settings guard lets a container of the project mount these directories");
  assert.ok(!roots.includes("${VERA_ROOT"), "and not the install's whole root");
});
