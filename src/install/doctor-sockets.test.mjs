// The doctor asks the path a host firewall used to cut from inside a container, and names it when it fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HINDSIGHT_CONTAINER, checkSocketPaths } from "./doctor-sockets.mjs";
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

test("Hindsight's own container is asked at the address it is given, and its answer is the row", async () => {
  const calls = [];
  const rows = await checkSocketPaths(onPlan(), { execFn: asks(calls, () => ({ code: 0, stdout: "401", stderr: "" })) });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["path Hindsight -> its model relay", "pass"]]);
  assert.deepEqual(calls.map(([container]) => container), [HINDSIGHT_CONTAINER]);
  assert.ok(calls[0][1].includes("http://172.30.6.12:8334/v1/messages"));
  assert.equal(calls[0][1][0], "python3", "Hindsight's image has no curl (0.10 on), so the probe is its own python");
});

test("a relay that cannot be reached is named, with what to look at", async () => {
  const rows = await checkSocketPaths(onPlan(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback (most recent call last):\nurllib.error.URLError: <urlopen error timed out>" }) });
  assert.equal(rows[0].status, "fail");
  assert.match(rows[0].reason, /could not reach its model relay at http:\/\/172\.30\.6\.12:8334/);
  assert.match(rows[0].reason, /hindsight-relay service or the gate's socket model-relay\.sock/);
  const gone = await checkSocketPaths(onPlan(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Error response from daemon: No such container: vera-hindsight" }) });
  assert.match(gone[0].reason, /vera-hindsight is not running/);
});

test("a key's memory model has no relay to reach, and no row is made for an agents' path any more", async () => {
  const calls = [];
  const rows = await checkSocketPaths(composeTenant({ features: "standard" }), { execFn: asks(calls, () => ({ code: 0, stdout: "", stderr: "" })) });
  assert.deepEqual(rows, []);
  assert.deepEqual(calls, [], "nothing is run in a container");
});

test("the installation's own check reads an unhealthy relay and says what it means, and expects no agent container", () => {
  const tenant = onPlan();
  const seen = new Map();
  for (const name of ["memory-gate", "hindsight", "hindsight-relay"]) seen.set(name, { state: "running", health: null });
  seen.set("hindsight-relay", { state: "running", health: "unhealthy" });
  const rows = judgeComposeServices(tenant, seen, WHERE);
  const failed = Object.fromEntries(rows.filter((r) => r.status === "fail" && /health/.test(r.reason ?? "")).map((r) => [r.name, r.reason]));
  assert.match(failed["vera-hindsight-relay"], /Hindsight cannot reach its model relay/);
  assert.ok(!rows.some((r) => /dispatch|agents-probe|docker-guard-agents/.test(r.name)), "no row for the retired services");
});
