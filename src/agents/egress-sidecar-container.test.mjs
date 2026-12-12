// LOR-1170: the run's sidecar as the supervisor makes it: created on the route-out network, joined to the internal one, started, waited for, and stopped; its secrets by name; the run not started without it.
import test from "node:test";
import assert from "node:assert/strict";
import { EGRESS_ENV, egressCreateArgs, startEgress } from "./egress-sidecar-container.mjs";

const container = { image: "assistant-worker:dev", network: "assistant-agent-runs", tenantId: "assistant", sockets: "/srv/assistant/run/sockets/agents", egress: { network: "assistant-agents" } };
const KEY = "k".repeat(64);

/** A docker that answers each verb, records every call with the environment it was given, and has the sidecar listen after `listensAfter` reads of its log. */
function fakeDocker({ listensAfter = 1, running = true, failOn = null } = {}) {
  const calls = [];
  let reads = 0;
  const docker = async (args, env) => {
    calls.push({ args, env });
    if (failOn && args[0] === failOn) throw new Error(`docker ${failOn} refused`);
    if (args[0] === "logs") return { stdout: ++reads >= listensAfter ? "2026 egress proxy listening :3128 injects=(nothing)\n" : "", stderr: "" };
    if (args[0] === "inspect") return { stdout: running ? "true\n" : "false\n" };
    return { stdout: "" };
  };
  return { docker, calls };
}

test("the sidecar is created on the route-out network, joined to the internal one, started and waited for; its secrets are names, never arguments", async () => {
  const { docker, calls } = fakeDocker({ listensAfter: 2 });
  const env = { PATH: "/bin", DOCKER_HOST: "unix:///run/docker-guard/docker.sock", [EGRESS_ENV.key]: KEY, UNRELATED: "x", ANTHROPIC_API_KEY: "sk-not-for-the-cli" };
  const made = await startEgress({ container, identifier: "LOR-9", env, docker, rand: () => "abc123", token: "t".repeat(48), pollMs: 1 });
  assert.equal(made.name, "assistant-agent-assistant--lor-9-abc123--egress");
  assert.equal(made.proxy, `http://run:${"t".repeat(48)}@assistant-agent-assistant--lor-9-abc123--egress:3128`);
  const verbs = calls.map((c) => c.args.slice(0, 2).join(" "));
  assert.deepEqual(verbs.slice(0, 3), ["create --rm", "network connect", "start assistant-agent-assistant--lor-9-abc123--egress"], "made, joined, then started: it never runs without both networks");
  const create = calls[0].args;
  assert.equal(create[create.indexOf("--network") + 1], "assistant-agents");
  assert.deepEqual(calls[1].args, ["network", "connect", "assistant-agent-runs", made.name]);
  assert.ok(create.includes("-e") && create.includes("ASSISTANT_EGRESS_PROXY_TOKEN") && create.includes("ASSISTANT_EGRESS_KEY"));
  assert.ok(!calls.some((c) => c.args.join(" ").includes("tttt") || c.args.join(" ").includes(KEY)), "no secret is an argument");
  assert.equal(calls[0].env.ASSISTANT_EGRESS_PROXY_TOKEN, "t".repeat(48));
  assert.equal(calls[0].env.ASSISTANT_EGRESS_KEY, KEY);
  assert.deepEqual(Object.keys(calls[0].env).sort(), ["ASSISTANT_EGRESS_KEY", "ASSISTANT_EGRESS_PROXY_TOKEN", "DOCKER_HOST", "PATH"], "the docker CLI is given the daemon, a PATH and the two secrets, not the service's environment");
  await made.stop();
  assert.deepEqual(calls.at(-1).args, ["rm", "-f", made.name]);
});

test("a run with no egress key (a research run) is given a sidecar that holds no key", async () => {
  const { docker, calls } = fakeDocker();
  await startEgress({ container, identifier: "RES-1", env: { PATH: "/bin" }, docker, rand: () => "abc123", pollMs: 1 });
  assert.ok(!calls[0].args.includes("ASSISTANT_EGRESS_KEY"));
  assert.equal(calls[0].env.ASSISTANT_EGRESS_KEY, undefined);
  assert.match(calls[0].args.join(" "), /ASSISTANT_EGRESS_RUN=RES-1/);
});

test("a sidecar that does not come up stops the run from starting, says why, and is stopped", async () => {
  const gone = fakeDocker({ running: false, listensAfter: 99 });
  await assert.rejects(startEgress({ container, identifier: "LOR-9", env: {}, docker: gone.docker, pollMs: 1 }), /egress proxy could not be started: the sidecar ended before it listened/);
  assert.deepEqual(gone.calls.at(-1).args.slice(0, 2), ["rm", "-f"], "a sidecar that did not come up is removed, not left made");
  const late = fakeDocker({ listensAfter: 999 });
  await assert.rejects(startEgress({ container, identifier: "LOR-9", env: {}, docker: late.docker, pollMs: 1, waitMs: 20 }), /did not listen in time/);
  const refused = fakeDocker({ failOn: "network" });
  await assert.rejects(startEgress({ container, identifier: "LOR-9", env: {}, docker: refused.docker }), /docker network refused/);
  assert.ok(!refused.calls.some((c) => c.args[0] === "start"), "a sidecar that could not join the internal network is not started");
  await assert.rejects(startEgress({ container: { ...container, egress: undefined }, identifier: "LOR-9", env: {}, docker: late.docker }), /needs ASSISTANT_AGENT_EGRESS_NETWORK/);
});

test("the create arguments are the shape the guard checks: no port, no volume, no capability, read-only, one bind", () => {
  const args = egressCreateArgs({ container, identifier: "LOR-9", name: "n--egress", withKey: true });
  for (const flag of ["-p", "--publish", "--privileged", "--cap-add", "--volume-driver", "--device"]) assert.ok(!args.includes(flag), flag);
  assert.deepEqual(args.flatMap((x, i) => (x === "-v" ? [args[i + 1]] : [])), ["/srv/assistant/run/sockets/agents:/run/assistant/agent-sockets:ro"]);
  assert.ok(args.includes("--read-only") && args.includes("--init") && args.includes("--rm"));
});
