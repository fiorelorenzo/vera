// LOR-816: the doctor asks each path a host firewall used to cut from inside a container, and names the one that fails.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CHANNELS, agentChannelOrigin } from "@assistant/core/agent-sockets.mjs";
import { listenForwards } from "@assistant/core/socket-forward.mjs";
import { AGENTS_PROBE, HINDSIGHT_CONTAINER, agentChannelsOf, checkSocketPaths } from "./doctor-sockets.mjs";
import { channelsOf, probeAgentChannels } from "./agent-paths.mjs";
import { judgeComposeServices } from "./doctor-compose.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const onPlan = () => composeTenant({ features: "standard" }, (t) => {
  t.features.subscriptionProxy = true;
  t.features.settings = true;
  const { id, models } = t.models.providers.find((p) => p.kind === "anthropic");
  const old = t.models.providers.find((p) => p.id === id);
  Object.keys(old).forEach((key) => delete old[key]);
  Object.assign(old, { id, kind: "subscription", service: "claude", label: "Claude plan", models: [...models, { id: "claude-haiku-5-5", label: "Haiku" }] });
  t.models.routing.memoryAgent = `${id}/claude-haiku-5-5`;
});
const asks = (calls, answer) => async (container, command) => { calls.push([container, command]); return answer(container, command); };

test("the channels an installation serves its agents are the run channel, the gate's, and the relay when the pool serves them", () => {
  const tenant = onPlan();
  assert.deepEqual(agentChannelsOf(tenant, ["dispatch", "memory-gate"]), ["run", "memory", "relay"]);
  assert.deepEqual(agentChannelsOf({ ...tenant, features: { ...tenant.features, subscriptionProxy: false } }, ["dispatch", "memory-gate"]), ["run", "memory"]);
  assert.deepEqual(agentChannelsOf(tenant, ["escalation"]), []);
});

test("every path passes when the probe container and Hindsight's own container reach what they are to, and each is asked where its user is", async () => {
  const calls = [];
  const rows = await checkSocketPaths(onPlan(), {
    where: WHERE,
    execFn: asks(calls, (container) => (container === AGENTS_PROBE
      ? { code: 0, stdout: "ok run: the run's channel (dispatch): answered 404\nok memory: the memory gate: answered 404\nok relay: the agents' model relay (dispatch): answered 404\n", stderr: "" }
      : { code: 0, stdout: "401", stderr: "" })),
  });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [
    ["path agents -> the run's channel (dispatch)", "pass"],
    ["path agents -> the memory gate", "pass"],
    ["path agents -> the agents' model relay (dispatch)", "pass"],
    ["path Hindsight -> its model relay", "pass"],
  ]);
  assert.deepEqual(calls.map(([container]) => container), [AGENTS_PROBE, HINDSIGHT_CONTAINER]);
  assert.deepEqual(calls[0][1], ["env", "ASSISTANT_AGENT_PATHS=run,memory,relay", "node", "packages/install/agent-paths.mjs"]);
  assert.ok(calls[1][1].includes("http://172.30.6.12:8334/v1/messages"), "Hindsight's own container, at the address it is given");
  assert.equal(calls[1][1][0], "python3", "Hindsight's image has no curl (0.10 on), so the probe is its own python");
});

test("a path that fails is named, with what to look at; the others still pass", async () => {
  const rows = await checkSocketPaths(onPlan(), {
    where: WHERE,
    execFn: async (container) => (container === AGENTS_PROBE
      ? { code: 1, stdout: "ok run: x: answered 404\nFAIL memory: the memory gate: the connection was closed at once: the socket is missing or nothing listens on it (memory.sock)\nok relay: x: answered 404\n", stderr: "" }
      : { code: 1, stdout: "", stderr: "Traceback (most recent call last):\nurllib.error.URLError: <urlopen error timed out>" }),
  });
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(byName["path agents -> the run's channel (dispatch)"].status, "pass");
  const gate = byName["path agents -> the memory gate"];
  assert.equal(gate.status, "fail");
  assert.match(gate.reason, /memory\.sock/);
  assert.match(gate.reason, /cannot reach the memory gate/);
  const hindsight = byName["path Hindsight -> its model relay"];
  assert.equal(hindsight.status, "fail");
  assert.match(hindsight.reason, /could not reach its model relay at http:\/\/172\.30\.6\.12:8334/);
  assert.match(hindsight.reason, /hindsight-relay service or the gate's socket model-relay\.sock/);
});

test("a probe container that is not running fails every agent path by name, and the probe printing nothing is not a pass", async () => {
  const gone = await checkSocketPaths(composeTenant({ features: "standard" }), { where: WHERE, execFn: async () => ({ code: 1, stdout: "", stderr: "Error response from daemon: No such container: assistant-agents-probe" }) });
  assert.ok(gone.length >= 1 && gone.every((r) => r.status === "fail" && /assistant-agents-probe is not running/.test(r.reason)));
  const silent = await checkSocketPaths(composeTenant({ features: "standard" }), { where: WHERE, execFn: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
  assert.ok(silent.every((r) => r.status === "fail" && /the probe said nothing of it \(boom\)/.test(r.reason)));
});

test("a profile with no containers has no paths to ask, and a key's memory model has no relay to reach", async () => {
  assert.deepEqual(await checkSocketPaths({ ...onPlan(), deploy: { profile: "tunnel" } }, { where: WHERE, execFn: async () => assert.fail("nothing is asked") }), []);
  const rows = await checkSocketPaths(composeTenant({ features: "standard" }), { where: WHERE, execFn: async () => ({ code: 0, stdout: "ok run: x: answered 404\nok memory: x: answered 404\n", stderr: "" }) });
  assert.ok(!rows.some((r) => r.name.includes("Hindsight")));
});

test("the installation's own check reads an unhealthy probe, relay or socket owner and says what it means", () => {
  const tenant = onPlan();
  const seen = new Map();
  for (const name of ["dispatch", "docker-guard-agents", "agents-probe", "memory-gate", "hindsight", "hindsight-relay"]) seen.set(name, { state: "running", health: null });
  seen.set("agents-probe", { state: "running", health: "unhealthy" });
  seen.set("hindsight-relay", { state: "running", health: "unhealthy" });
  const rows = judgeComposeServices(tenant, seen, WHERE);
  const failed = Object.fromEntries(rows.filter((r) => r.status === "fail" && /health/.test(r.reason ?? "")).map((r) => [r.name, r.reason]));
  assert.match(failed["assistant-agents-probe"], /a coding agent's container cannot reach dispatch, the memory gate or the model relay/);
  assert.match(failed["assistant-hindsight-relay"], /Hindsight cannot reach its model relay/);
  assert.ok(rows.some((r) => r.name === "assistant-agents-probe") && rows.some((r) => r.name === "assistant-hindsight-relay"), "both are expected containers");
});

const dir = mkdtempSync(join(tmpdir(), "agent-paths-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the probe inside an agent-shaped container asks each channel at the loopback an agent is given: any answer is the service's, a connection closed at once is a path that fails", async () => {
  assert.deepEqual(channelsOf("run, memory,relay"), ["run", "memory", "relay"]);
  assert.deepEqual(channelsOf(""), []);
  assert.throws(() => channelsOf("run,bridge"), /"bridge" is not a channel/);
  const service = createServer((req, res) => { res.writeHead(401).end("{}"); });
  const socket = join(dir, "run.sock");
  await new Promise((resolve) => service.listen(socket, resolve));
  // The forwards an agent's container starts, on ports of this test's own: the run channel to a service that refuses, the others to sockets nobody serves.
  const ports = {};
  const forwards = await listenForwards(Object.entries(AGENT_CHANNELS).map(([name, c]) => ({ port: 0, socketPath: join(dir, c.socket), name })), { host: "127.0.0.1" });
  Object.keys(AGENT_CHANNELS).forEach((name, i) => { ports[name] = forwards.ports[i]; });
  const fetchFn = (url, options) => fetch(url.replace(/127\.0\.0\.1:\d+/, (m) => { const name = Object.keys(AGENT_CHANNELS).find((n) => agentChannelOrigin(n).endsWith(m.split(":")[1])); return `127.0.0.1:${ports[name]}`; }), options);
  try {
    const rows = await probeAgentChannels(["run", "memory"], { fetchFn, timeoutMs: 3000 });
    assert.deepEqual(rows.map((r) => [r.name, r.ok]), [["run", true], ["memory", false]]);
    assert.match(rows[0].detail, /answered 401/);
    assert.match(rows[1].detail, /closed at once.*memory\.sock/);
  } finally {
    await forwards.close();
    service.close();
    service.closeAllConnections();
  }
});
