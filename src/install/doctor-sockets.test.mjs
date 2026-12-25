// The doctor asks the path a host firewall used to cut from inside a container, and names it when it fails; and asks Hindsight whether it still asks who pays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HINDSIGHT_CONTAINER, METADATA_FIREWALL_RULE, checkMemoryRoundTrip, checkMetadataReach, checkSocketPaths } from "./doctor-sockets.mjs";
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
const BEDROCK_MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
const onBedrock = () => composeTenant({ features: "standard" }, (t) => {
  // Beside the Anthropic provider the research service needs: the memory model alone is on Bedrock.
  t.models.providers.push({ id: "bedrock", kind: "bedrock", region: "eu-west-1", label: "Bedrock", models: [{ id: BEDROCK_MODEL, label: "Haiku" }] });
  t.models.routing.memoryAgent = `bedrock/${BEDROCK_MODEL}`;
});
const asks = (calls, answer) => async (container, command) => { calls.push([container, command]); return answer(container, command); };
const PAYER = "memory work is charged to whose archive it is";

test("Hindsight's own container is asked at the address it is given, and its answer is the row", async () => {
  const calls = [];
  const rows = await checkSocketPaths(onPlan(), { execFn: asks(calls, () => ({ code: 0, stdout: "401", stderr: "" })) });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [[PAYER, "pass"], ["path Hindsight -> its model relay", "pass"]]);
  assert.deepEqual(calls.map(([container]) => container), [HINDSIGHT_CONTAINER, HINDSIGHT_CONTAINER]);
  assert.ok(calls[0][1].includes("http://172.30.6.12:8334/v1/messages"));
  assert.equal(calls[0][1][0], "python3", "Hindsight's image has no curl (0.10 on), so the probe is its own python");
});

test("a relay that cannot be reached is named, with what to look at", async () => {
  const rows = await checkSocketPaths(onPlan(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback (most recent call last):\nurllib.error.URLError: <urlopen error timed out>" }) });
  assert.equal(rows[1].status, "fail");
  assert.match(rows[1].reason, /could not reach its model relay at http:\/\/172\.30\.6\.12:8334/);
  assert.match(rows[1].reason, /hindsight-relay service or the gate's socket model-relay\.sock/);
  const gone = await checkSocketPaths(onPlan(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Error response from daemon: No such container: vera-hindsight" }) });
  for (const row of gone) assert.match(row.reason, /vera-hindsight is not running/);
});

test("a key's memory model is checked too, since a person's archive reaches the relay whatever the installation pays with", async () => {
  const rows = await checkSocketPaths(composeTenant({ features: "standard" }), { execFn: async () => ({ code: 0, stdout: "401", stderr: "" }) });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [[PAYER, "pass"], ["path Hindsight -> its model relay", "pass"]]);
});

test("a Hindsight that no longer asks who pays fails the row with what it lacks, so the update that brought it is rolled back", async () => {
  const rows = await checkSocketPaths(onPlan(), {
    execFn: async (container, command) => (command[2] === "import vera_memory_payer; vera_memory_payer.check()"
      ? { code: 1, stdout: "", stderr: "Traceback\nRuntimeError: Vera cannot charge memory work to whose archive it is: this Hindsight lacks each model call asking it." }
      : { code: 0, stdout: "401", stderr: "" }),
  });
  assert.deepEqual(rows.map((r) => r.status), ["fail", "pass"]);
  assert.match(rows[0].reason, /this Hindsight lacks each model call asking it/);
});

const roundTrip = (answer) => async (container, command) => (command[2].includes("HINDSIGHT_API_LLM_API_KEY") ? answer(command) : { code: 0, stdout: "401", stderr: "" });
const asked = (calls) => calls.filter(([, command]) => command[2].includes("HINDSIGHT_API_LLM_API_KEY"));

test("with the memory model on Bedrock the doctor asks the path, then makes the memory round trip as Hindsight would: its own key and model from its own environment, nothing secret on the command line", async () => {
  const calls = [];
  const rows = await checkSocketPaths(onBedrock(), { execFn: asks(calls, roundTrip(() => ({ code: 0, stdout: JSON.stringify({ status: 200, type: "message", message: "" }), stderr: "" }))) });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [[PAYER, "pass"], ["path Hindsight -> its model relay", "pass"], ["memory round trip Hindsight -> relay -> Bedrock", "pass"]]);
  assert.deepEqual(calls.map(([container]) => container), [HINDSIGHT_CONTAINER, HINDSIGHT_CONTAINER, HINDSIGHT_CONTAINER]);
  const command = calls.map(([, each]) => each).find((each) => each[2].includes("HINDSIGHT_API_LLM_API_KEY"));
  assert.equal(command[0], "python3");
  assert.match(command[2], /os\.environ\['HINDSIGHT_API_LLM_MODEL'\]/);
  assert.match(command[2], /os\.environ\['HINDSIGHT_API_LLM_API_KEY'\]/);
  assert.equal(command[3], "http://172.30.6.12:8334/v1/messages");
  assert.equal(command.length, 4, "the key is read inside the container, never passed in");
});

test("a round trip Bedrock or the gate refuses is a failure that carries the relay's own sentence, and the path being down is said once, not twice", async () => {
  const refused = await checkMemoryRoundTrip(onBedrock(), { execFn: async () => ({ code: 0, stdout: JSON.stringify({ status: 503, type: "error", message: "memory model relay: the provider's credential \"BEDROCK_AWS\" is exchanged by the secrets broker, which has not made short-lived credentials where this service reads them (ENOENT): is the broker running?" }), stderr: "" }) });
  assert.equal(refused[0].status, "fail");
  assert.match(refused[0].reason, /did not come back as a message from Bedrock \(the relay answered 503: memory model relay:.*is the broker running\?\)/);
  const silent = await checkMemoryRoundTrip(onBedrock(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback\nTimeoutError: timed out" }) });
  assert.match(silent[0].reason, /TimeoutError: timed out/);
  assert.match((await checkMemoryRoundTrip(onBedrock(), { execFn: async () => ({ code: 1, stdout: "", stderr: "Error response from daemon: No such container: vera-hindsight" }) }))[0].reason, /vera-hindsight is not running/);
  const calls = [];
  const down = await checkSocketPaths(onBedrock(), { execFn: asks(calls, () => ({ code: 1, stdout: "", stderr: "urllib.error.URLError: <urlopen error timed out>" })) });
  assert.deepEqual(down.map((r) => r.status), ["fail", "fail"]);
  assert.equal(asked(calls).length, 0, "a relay that cannot be reached is not asked a second time");
});

test("an outage of Bedrock's is a warning that fails no install or update, what the installation owns and a refused call stay failures", async () => {
  const answered = (status, message) => ({ execFn: async () => ({ code: 0, stdout: JSON.stringify({ status, type: "error", message }), stderr: "" }) });
  const status = async (opts) => (await checkMemoryRoundTrip(onBedrock(), opts))[0].status;
  for (const code of [429, 500, 502, 503, 504]) assert.equal(await status(answered(code, "Bedrock answered")), "warn", String(code));
  for (const code of [400, 401, 403, 404]) assert.equal(await status(answered(code, "Bedrock answered")), "fail", String(code));
  assert.equal(await status({ execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback\nTimeoutError: timed out" }) }), "warn", "the call outlasted its wait");
  assert.equal(await status({ execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback\nKeyError: 'HINDSIGHT_API_LLM_KEY'" }) }), "fail", "an error of the probe itself");
  assert.equal(await status(answered(503, "memory model relay: the provider's credential \"X\" is exchanged by the secrets broker, which has not made short-lived credentials")), "fail", "no credentials is this installation's");
  assert.equal(await status(answered(500, "memory model relay: \"eu\" is not an AWS region such as eu-west-1")), "fail");
});

test("a memory model that is not on Bedrock has no round trip row", async () => {
  assert.deepEqual(await checkMemoryRoundTrip(onPlan(), { execFn: async () => assert.fail("nothing is run") }), []);
  assert.deepEqual(await checkMemoryRoundTrip(composeTenant({ features: "standard" }), { execFn: async () => assert.fail("nothing is run") }), []);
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

test("a bridge container that reaches the metadata address gets the doctor row, with the firewall line and the other way out", async () => {
  const calls = [];
  // A 401 whose token request is answered too (a hop limit of 2 or more): the role is reachable.
  const rows = await checkMetadataReach(composeTenant({ features: "standard" }), { execFn: asks(calls, () => ({ code: 0, stdout: "401 200\n", stderr: "" })) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "metadata address from a bridge container");
  assert.equal(rows[0].status, "warn", "a warning: the install is not broken, and a failed row would roll an update back");
  assert.match(rows[0].reason, /vera-hindsight, on the bridge vera-memory, reached http:\/\/169\.254\.169\.254 \(it answered 401\)/);
  assert.ok(rows[0].reason.includes("`iptables -I DOCKER-USER -d 169.254.169.254 -j DROP`"));
  assert.equal(METADATA_FIREWALL_RULE, "iptables -I DOCKER-USER -d 169.254.169.254 -j DROP");
  assert.match(rows[0].reason, /hop limit to 1/);
  assert.deepEqual(calls.map(([container]) => container), [HINDSIGHT_CONTAINER]);
  assert.equal(calls[0][1][0], "python3", "Hindsight's image has no curl, so the probe is its own python");
  assert.ok(calls[0][1].includes("http://169.254.169.254/latest/meta-data/"));
});

test("IMDSv2 with a hop limit of 1 passes: the 401 comes back to a bridge container and the token does not; a service with no token protocol still warns", async () => {
  const tenant = composeTenant({ features: "standard" });
  const calls = [];
  const limited = await checkMetadataReach(tenant, { execFn: asks(calls, () => ({ code: 0, stdout: "401 none\n", stderr: "" })) });
  assert.deepEqual(limited.map((r) => r.status), ["pass"]);
  assert.ok(calls[0][1].includes("http://169.254.169.254/latest/api/token"));
  // Another cloud's service wants a header rather than a token: it answers 400 or 403, and anyone who sends the header reads the identity.
  const other = await checkMetadataReach(tenant, { execFn: async () => ({ code: 0, stdout: "400 \n", stderr: "" }) });
  assert.deepEqual(other.map((r) => r.status), ["warn"]);
});

test("a host where nothing answers on the metadata address passes, and with no Hindsight to ask from there is no row", async () => {
  const silent = await checkMetadataReach(composeTenant({ features: "standard" }), { execFn: async () => ({ code: 1, stdout: "", stderr: "Traceback\nurllib.error.URLError: <urlopen error timed out>" }) });
  assert.deepEqual(silent.map((r) => r.status), ["pass"]);
  assert.deepEqual(await checkMetadataReach(composeTenant({ features: "standard", memory: false }), { execFn: async () => assert.fail("nothing is run") }), []);
  assert.deepEqual(await checkMetadataReach(composeTenant({ features: "standard" }), { execFn: async () => ({ code: 1, stdout: "", stderr: "Error response from daemon: No such container: vera-hindsight" }) }), [], "the service row already says that Hindsight is not running");
  assert.deepEqual(await checkMetadataReach(composeTenant({ features: "standard" }), { execFn: async () => ({ code: 127, stdout: "", stderr: "spawn docker ENOENT" }) }), [], "a docker that cannot be started says nothing of the address");
});
