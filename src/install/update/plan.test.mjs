import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { renderLibrechat } from "../../render/render-librechat.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { AGENT_GROUP, HEAD_IMAGE_SERVICES, STEPS, agentServices, checkVerdict, drained, establishedOn, failureKeepsRelease, headImageServices, recoveryOps, replaceableServices, specAgents, stepsFor } from "./plan.mjs";

const ids = STEPS.map((s) => s.id);
const at = (id) => ids.indexOf(id);

test("the head that answers is not touched until the next one has passed doctor and the door has moved to it", () => {
  const order = stepsFor({ kind: "update" });
  const need = ["candidate", "switch", "check", "drain-old", "replace-head", "switch-back", "drain-next", "agents", "finish"];
  assert.deepEqual(order.filter((s) => need.includes(s)), need, "the order of the seamless part");
  // The two steps that stop the running head's container (making it again from the release's image) come after the check and after its connections have drained.
  assert.ok(order.indexOf("replace-head") > order.indexOf("check") && order.indexOf("replace-head") > order.indexOf("drain-old"));
  // The services a running agent lives in are the last thing replaced.
  assert.ok(order.indexOf("agents") > order.indexOf("drain-next"));
});

test("a rollback does not migrate, a resumed update does only the agents, and a rollback without a door skips the dance", () => {
  assert.ok(stepsFor({ kind: "update" }).includes("migrate"));
  assert.ok(!stepsFor({ kind: "rollback" }).includes("migrate"));
  assert.deepEqual(stepsFor({ kind: "update", resume: true }), ["agents", "finish"]);
  const direct = stepsFor({ kind: "rollback", direct: true });
  assert.ok(direct.includes("direct-swap") && direct.includes("check"));
  for (const gone of ["candidate", "switch", "drain-old", "replace-head", "switch-back", "drain-next"]) assert.ok(!direct.includes(gone), gone);
  assert.ok(!stepsFor({ kind: "update" }).includes("direct-swap"));
});

test("a service's data is copied aside after the render and before the first service is replaced, an update takes the copy and a rollback does not", () => {
  const order = stepsFor({ kind: "update" });
  assert.ok(order.indexOf("render") < order.indexOf("data") && order.indexOf("data") < order.indexOf("services"));
  assert.ok(!stepsFor({ kind: "rollback" }).includes("data"), "a rollback that would need the data back is refused before it starts (update-cli.mjs)");
  assert.ok(!stepsFor({ kind: "update", resume: true }).includes("data"));
  // The copy goes back before anything is made again from the files put back, so the old image starts on the data it knows.
  for (const step of ["services", "browsers", "candidate", "switch", "check", "drain-old", "replace-head", "switch-back", "drain-next"]) {
    const ops = recoveryOps(step);
    assert.ok(ops.indexOf("restore-data") > ops.indexOf("restore-files") && ops.indexOf("restore-data") < ops.indexOf("services-previous"), step);
  }
});

test("a volume without the project's labels is made again after the service data was copied aside and before any service is made again on it, by an update and never by a rollback", () => {
  const order = stepsFor({ kind: "update" });
  assert.ok(order.indexOf("data") < order.indexOf("volumes") && order.indexOf("volumes") < order.indexOf("services"));
  assert.ok(!stepsFor({ kind: "rollback" }).includes("volumes"));
  assert.ok(!stepsFor({ kind: "update", resume: true }).includes("volumes"));
  // A failure in it is undone like one in `data`: its containers are removed, so the previous release's services are made again, after the volume is whole (`restore-data` finishes it).
  assert.deepEqual(recoveryOps("volumes"), recoveryOps("data"));
});

test("what puts the installation back depends on how far the update got, and the door goes back before the next head goes", () => {
  assert.deepEqual(recoveryOps("pull"), [], "nothing was changed");
  assert.deepEqual(recoveryOps("snapshot"), []);
  assert.deepEqual(recoveryOps("files"), ["restore-files"]);
  assert.deepEqual(recoveryOps("render"), ["restore-files"]);
  assert.deepEqual(recoveryOps("data"), ["restore-files", "render-previous", "restore-data", "services-previous"]);
  assert.deepEqual(recoveryOps("services"), ["restore-files", "render-previous", "restore-data", "services-previous"]);
  assert.deepEqual(recoveryOps("candidate"), ["discard-candidate", "restore-files", "render-previous", "restore-data", "services-previous", "browsers-previous"]);
  // After the switch the door is moved back first, while the head that kept running answers, and only then is the candidate removed.
  const afterSwitch = recoveryOps("check");
  assert.deepEqual(afterSwitch, ["door-to-head", "discard-candidate", "restore-files", "render-previous", "restore-data", "services-previous", "browsers-previous"]);
  assert.ok(afterSwitch.indexOf("door-to-head") < afterSwitch.indexOf("discard-candidate"));
  // Once the running head may have been stopped to be made again, it is made again from the files put back, and the door goes to it before the candidate is removed.
  for (const step of ["drain-old", "replace-head", "switch-back", "drain-next"]) {
    const ops = recoveryOps(step);
    assert.deepEqual(ops, ["restore-files", "render-previous", "recreate-head", "door-to-head", "discard-candidate", "restore-data", "services-previous", "browsers-previous"], step);
    assert.ok(ops.indexOf("restore-files") < ops.indexOf("recreate-head") && ops.indexOf("recreate-head") < ops.indexOf("door-to-head") && ops.indexOf("door-to-head") < ops.indexOf("discard-candidate"));
  }
});

test("the browsers are brought up on the release's image after the services and before the next head is asked for their tools, and put back last", () => {
  const order = stepsFor({ kind: "update" });
  assert.ok(order.indexOf("services") < order.indexOf("browsers") && order.indexOf("browsers") < order.indexOf("candidate"));
  assert.ok(stepsFor({ kind: "rollback" }).includes("browsers"), "a rollback moves the browsers back to the release's image the same way");
  assert.ok(stepsFor({ kind: "rollback", direct: true }).includes("browsers"));
  assert.deepEqual(recoveryOps("services"), ["restore-files", "render-previous", "restore-data", "services-previous"], "no browser was touched yet");
  for (const step of ["browsers", "candidate", "switch", "check", "drain-old", "replace-head", "switch-back", "drain-next"]) {
    const ops = recoveryOps(step);
    assert.equal(ops.at(-1), "browsers-previous", step);
    assert.ok(ops.indexOf("services-previous") < ops.indexOf("browsers-previous"), "after the previous release's broker is back");
  }
  assert.equal(recoveryOps("browsers", { layout: "direct" }).at(-1), "browsers-previous");
});

test("without a door the head went with its port: it is made again where it was after the door is taken down", () => {
  assert.deepEqual(recoveryOps("check", { layout: "direct" }), ["discard-candidate", "restore-files", "render-previous", "remove-door", "recreate-head", "restore-data", "services-previous", "browsers-previous"]);
  assert.deepEqual(recoveryOps("candidate", { layout: "direct" }), recoveryOps("candidate"), "before the door is built nothing differs");
  assert.deepEqual(recoveryOps("direct-swap"), [], "a rollback that stopped the head has no running head to go back to");
});

test("a failure once the head and the services run the release goes back to nothing, and every step has a verdict", () => {
  assert.deepEqual(recoveryOps("agents"), []);
  assert.equal(failureKeepsRelease("agents"), true);
  assert.equal(failureKeepsRelease("drain-next"), false);
  for (const id of ids) assert.doesNotThrow(() => recoveryOps(id), id);
  assert.throws(() => recoveryOps("nonsense"), /unknown step/);
  assert.ok(at("direct-swap") < at("candidate"));
});

test("the services an update replaces on its own leave out the heads, the door and the agents' own", () => {
  const all = ["api", "api-next", "head-switch", "mongodb", "dispatch", "reap", "docker-guard-agents", "escalation", "settings", "docker-guard-settings", "hindsight"];
  assert.deepEqual(replaceableServices(all), ["docker-guard-settings", "escalation", "hindsight", "mongodb", "settings"]);
  for (const name of AGENT_GROUP) assert.ok(!replaceableServices(all).includes(name));
  assert.deepEqual(agentServices(all), ["docker-guard-agents", "dispatch", "reap"], "the guard dispatch waits for first");
  assert.deepEqual(agentServices(["api", "escalation"]), [], "an installation with no coding agents has none to replace");
});

test("doctor is run again for a service that was just replaced, and a check that keeps failing is a failed update", () => {
  assert.deepEqual(checkVerdict([1, 0]), { pass: true, attempts: 2 });
  assert.deepEqual(checkVerdict([1]), { pass: false, attempts: 1, retry: true });
  assert.deepEqual(checkVerdict([1, 1, 1]), { pass: false, attempts: 3, retry: false });
  assert.equal(checkVerdict([1, 1, 1, 0]).pass, false, "a fourth attempt is not taken");
});

test("a head is idle when no connection is established on its port for three samples in a row", () => {
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue
   0: 0100007F:0C09 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 11111
   1: 0100007F:0C09 0100007F:9C41 06 00000000:00000000 00:00000000 00000000  1000        0 11112
   2: 0100007F:0C0A 0100007F:9C42 01 00000000:00000000 00:00000000 00000000  1000        0 11113
   3: 0100007F:9C40 0100007F:0C09 01 00000000:00000000 00:00000000 00000000  1000        0 11114`;
  const tcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue
   0: 00000000000000000000000001000000:0C09 00000000000000000000000001000000:9C50 01 00000000:00000000 00:00000000 00000000  1000        0 22222`;
  assert.equal(establishedOn(3081, [tcp, tcp6]), 2, "one on 3081 over IPv4 (the one in TIME_WAIT and the client's own end do not count) and one over IPv6");
  assert.equal(establishedOn(3082, [tcp, tcp6]), 1);
  assert.equal(establishedOn(3090, [tcp, tcp6]), 0);
  assert.equal(drained([2, 1, 0, 0]), false);
  assert.equal(drained([2, 0, 0, 0]), true);
  assert.equal(drained([0, 0]), false, "two quiet samples are not enough");
});

test("the services replace-head makes again are exactly those, besides the heads, whose configuration names the head's image", () => {
  const compose = parse(readFileSync(new URL("../../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  const naming = Object.entries(compose.services)
    .filter(([name, def]) => !["api", "api-next"].includes(name) && /\$\{LIBRECHAT_IMAGE[:}]/.test(JSON.stringify(def)))
    .map(([name]) => name)
    .sort();
  assert.deepEqual([...HEAD_IMAGE_SERVICES].sort(), naming);
  assert.deepEqual(headImageServices(["api", "escalation"]), [], "an installation without the Settings guard has none");
});

/** The block `sync-agents.mjs --write` puts between the markers, in its own shape: its comments, JSON-quoted values, the picker's `iconURL`, the order the voices synced in. */
function syncShaped(text, voices) {
  const block = [
    "# >>> generated by sync-agents.mjs, do not edit between the markers",
    "# The picker is the configuration surface: one pick sets the voice and the tool set together.",
    "modelSpecs:",
    "  enforce: false",
    "  prioritize: true",
    "  list:",
    ...voices.flatMap((v) => [
      `    - name: ${JSON.stringify(v.name)}`,
      `      label: ${JSON.stringify(v.label)}`,
      `      iconURL: ${JSON.stringify(`/images/${v.name}-1732451234.png`)}`,
      "      preset:",
      "        maxContextTokens: 200000",
      "        endpoint: 'agents'",
      `        agent_id: ${JSON.stringify(v.agentId)}`,
    ]),
    "# <<< end generated modelSpecs",
  ].join("\n");
  return text.replace(/# >>> generated by sync-agents\.mjs[\s\S]*?# <<< end generated modelSpecs/, block);
}

test("the next head starts again only when the sync changed which agent a voice opens, not when it only rewrote the block in its own shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-spec-agents-"));
  let tenant;
  try {
    writeFileSync(join(dir, "tenant.yaml"), readFileSync(new URL("../../tenant/tenant.homebase.fixture.yaml", import.meta.url), "utf8"));
    tenant = loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const agents = Object.fromEntries(tenant.voices.map((v, i) => [v.id, `agent_${i}`]));
  const rendered = renderLibrechat(tenant, { agentIds: agents });
  const synced = (agentIds) => syncShaped(rendered, [...tenant.voices].reverse().map((v) => ({ name: v.id, label: String(v.id), agentId: agentIds[v.id] })));

  assert.notEqual(synced(agents), rendered, "the two shapes differ as text, which is what restarted the next head in every update");
  assert.equal(specAgents(synced(agents)), specAgents(rendered), "the same agents in the sync's shape and order are no reason to start again");
  const [first] = tenant.voices;
  assert.notEqual(specAgents(synced({ ...agents, [first.id]: "agent_new" })), specAgents(rendered), "a voice that now opens another agent is");
  assert.notEqual(specAgents(synced(agents)), specAgents(renderLibrechat(tenant, { agentIds: { ...agents, [first.id]: undefined } })), "so is a voice the sync made its first agent for");
  assert.notEqual(specAgents(`${synced(agents)}\n  : [unclosed`), specAgents(synced(agents)), "a file that does not parse never passes for the one before it");
});
