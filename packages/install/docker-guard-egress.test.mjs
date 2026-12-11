// LOR-1170: what the agents guard lets through for a run's egress sidecar, as the docker CLI sends it (`docker-guard.egress.fixture.json`: the bodies the CLI made for `egressCreateArgs`, `docker network connect` and
// `containerLaunch` with a proxy, captured from a CLI of the box). The sidecar is the one container that is on the route-out network and the one that joins the agents' internal network after it is made; an agent
// is on the internal network alone, with the resolver that routes nowhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentsPolicyFromTenant, decide } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const { sidecar: SIDECAR, connect: CONNECT, agent: AGENT } = JSON.parse(readFileSync(join(HERE, "docker-guard.egress.fixture.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const HOME = "/srv/assistant/home";
const SOCKETS = "/srv/assistant/run/sockets/agents";
const tenant = { id: "assistant", dispatch: { worktreeRoot: "~/.local/state/agent-pickup/worktrees", repoRoots: ["~/projects"], extraRepos: [] } };
const policy = agentsPolicyFromTenant(tenant, { image: "assistant-worker:dev", network: "assistant-agent-runs", egressNetwork: "assistant-agents", home: HOME, socketsDir: SOCKETS });
const legacy = agentsPolicyFromTenant(tenant, { image: "assistant-worker:dev", network: "assistant-agents", home: HOME, socketsDir: SOCKETS });
const NAME = "assistant-agent-assistant--lor-9-abc123--egress";
const AGENT_NAME = "assistant-agent-assistant--lor-9-abc123";
const create = (name, body, p = policy) => decide(p, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams({ name }), body });
const sidecarRefused = (mutate, name = NAME) => { const b = clone(SIDECAR.body); mutate(b); const v = create(name, b); assert.equal(v.allow, false, JSON.stringify(v)); return v.reason; };
const agentRefused = (mutate) => { const b = clone(AGENT.body); mutate(b); const v = create(AGENT_NAME, b); assert.equal(v.allow, false, JSON.stringify(v)); return v.reason; };
const connect = (network, body, p = policy) => decide(p, { method: "POST", path: `/v1.54/networks/${network}/connect`, body });

test("the sidecar exactly as the docker CLI sends it is allowed, and so are the verbs that start, read and stop it", () => {
  assert.deepEqual(create(NAME, SIDECAR.body), { allow: true });
  for (const verb of ["start", "stop"]) assert.deepEqual(decide(policy, { method: "POST", path: `/v1.54/containers/${NAME}/${verb}` }), { allow: true, owns: { kind: "container", name: NAME, label: ["com.assistant.agent-egress", "true"] } }, `${verb} asks the daemon for the sidecar's label, not the agent's`);
  assert.deepEqual(decide(policy, { method: "DELETE", path: `/v1.54/containers/${NAME}` }), { allow: true, owns: { kind: "container", name: NAME, label: ["com.assistant.agent-egress", "true"] } });
  assert.deepEqual(decide(policy, { method: "POST", path: `/v1.54/containers/${AGENT_NAME}/stop` }), { allow: true, owns: { kind: "container", name: AGENT_NAME } }, "an agent's keeps the default: the agent label");
  for (const verb of ["json", "logs"]) assert.equal(decide(policy, { method: "GET", path: `/v1.54/containers/${NAME}/${verb}` }).allow, true, verb);
});

test("the sidecar is on the route-out network and nowhere else, and is the worker image running its one program", () => {
  assert.match(sidecarRefused((b) => { b.HostConfig.NetworkMode = "assistant-agent-runs"; }), /route-out network/);
  assert.match(sidecarRefused((b) => { b.HostConfig.NetworkMode = "host"; }), /route-out network/);
  assert.match(sidecarRefused((b) => { b.Image = "evil:latest"; }), /worker image/);
  assert.match(sidecarRefused((b) => { b.Cmd = ["node", "-e", "require('child_process')"]; }), /exactly the agent entry/);
  assert.match(sidecarRefused((b) => { b.Entrypoint = ["sh"]; }), /entrypoint/);
  assert.match(sidecarRefused((b) => { b.User = "0:0"; }), /1000:1000/);
  assert.match(sidecarRefused((b) => { b.Labels["com.assistant.agent"] = "true"; }), /label/);
  assert.match(sidecarRefused((b) => { b.Labels = {}; }), /label/);
});

test("the sidecar holds no privilege, no port and no mount but the agents' sockets read-only, and its environment is its three names in their shapes", () => {
  assert.match(sidecarRefused((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(sidecarRefused((b) => { b.HostConfig.CapAdd = ["NET_ADMIN"]; }), /refused/);
  assert.match(sidecarRefused((b) => { b.HostConfig.CapDrop = []; }), /capability/);
  assert.match(sidecarRefused((b) => { b.HostConfig.SecurityOpt = ["seccomp=unconfined"]; }), /no-new-privileges/);
  assert.match(sidecarRefused((b) => { b.HostConfig.ReadonlyRootfs = false; }), /read-only/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Binds.push("/var/run/docker.sock:/var/run/docker.sock"); }), /one bind/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Binds = [`${SOCKETS}:/run/assistant/agent-sockets`]; }), /read-only/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Binds = [`${HOME}/projects:${HOME}/projects`]; }), /one bind/);
  assert.match(sidecarRefused((b) => { b.HostConfig.PortBindings = { "3128/tcp": [{ HostIp: "", HostPort: "3128" }] }; }), /refused/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Dns = ["1.1.1.1"]; }), /refused/);
  assert.match(sidecarRefused((b) => { b.HostConfig.PidMode = "host"; }), /refused/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Memory = 64 * 1024 ** 3; b.HostConfig.MemorySwap = 64 * 1024 ** 3; }), /memory limit/);
  assert.match(sidecarRefused((b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,exec,size=64g" }; }), /tmpfs/);
  assert.match(sidecarRefused((b) => { b.Env.push("ASSISTANT_TENANT_DIR=/x"); }), /not one the egress sidecar is given/);
  assert.match(sidecarRefused((b) => { b.Env.push("HTTPS_PROXY=http://evil:1"); }), /not one the egress sidecar is given/);
  assert.match(sidecarRefused((b) => { b.Env = b.Env.map((e) => (e.startsWith("ASSISTANT_EGRESS_KEY=") ? "ASSISTANT_EGRESS_KEY=short" : e)); }), /not one the egress sidecar is given/);
  assert.match(sidecarRefused((b) => { b.Volumes = { "/data": {} }; }), /Volumes/);
  assert.match(sidecarRefused((b) => { b.capdrop = ["ALL"]; }), /not spelt|read as one/);
});

test("a name that is not a sidecar's is not made with a sidecar's shape, and a sidecar is not made as an agent", () => {
  assert.match(sidecarRefused(() => {}, "assistant-agent-assistant--lor-9-abc123"), /agent|labelled|label|network|environment|command/i, "an agent's name is judged as an agent");
  assert.equal(create("other-prefix--egress", SIDECAR.body).allow, false);
  assert.equal(create("assistant-agent-assistant--lor-9-abc123--egress--x", SIDECAR.body).allow, false);
  const asAgent = clone(AGENT.body);
  assert.equal(create(NAME, asAgent).allow, false, "an agent's body under a sidecar's name is judged as a sidecar's");
  assert.equal(create(NAME, SIDECAR.body, legacy).allow, false, "an installation with no route-out network makes none");
});

test("the sidecar joins the agents' internal network after it is made: that container, that network, nothing set on the endpoint", () => {
  // The daemon is asked for the sidecar's own label before the join: the name is the guard's reading, the label is the daemon's.
  assert.deepEqual(connect("assistant-agent-runs", CONNECT.body), { allow: true, owns: { kind: "container", name: NAME, label: ["com.assistant.agent-egress", "true"] } });
  const other = (mutate, network = "assistant-agent-runs") => { const b = clone(CONNECT.body); mutate(b); const v = connect(network, b); assert.equal(v.allow, false, JSON.stringify(v)); return v.reason; };
  assert.match(other(() => {}, "assistant-agents"), /only the agents' network/);
  assert.match(other(() => {}, "bridge"), /only the agents' network/);
  assert.match(other((b) => { b.Container = AGENT_NAME; }), /only a run's egress sidecar/);
  assert.match(other((b) => { b.Container = "assistant-dispatch"; }), /only a run's egress sidecar/);
  assert.match(other((b) => { b.EndpointConfig.Aliases = ["assistant-dispatch"]; }), /nothing set/);
  assert.match(other((b) => { b.EndpointConfig.IPAddress = "172.30.9.9"; }), /nothing set/);
  assert.match(other((b) => { b.Extra = 1; }), /nothing set/);
  assert.equal(connect("assistant-agent-runs", CONNECT.body, legacy).allow, false, "an installation with no route-out network joins nothing");
  assert.equal(decide(policy, { method: "POST", path: "/v1.54/networks/assistant-agent-runs/disconnect", body: CONNECT.body }).allow, false);
  assert.equal(decide(policy, { method: "POST", path: "/v1.54/networks/create", body: { Name: "x" } }).allow, false, "no network is made by the guard's caller");
});

test("an agent with a sidecar is on the internal network alone, with the resolver that routes nowhere and the proxy address of a sidecar of this installation, exactly as the CLI sends it", () => {
  assert.deepEqual(create(AGENT_NAME, AGENT.body), { allow: true });
  assert.match(agentRefused((b) => { b.HostConfig.NetworkMode = "assistant-agents"; }), /agents' network/, "never the route-out network");
  assert.match(agentRefused((b) => { delete b.HostConfig.Dns; }), /resolver must be 192\.0\.2\.1/);
  assert.match(agentRefused((b) => { b.HostConfig.Dns = ["1.1.1.1"]; }), /resolver must be 192\.0\.2\.1/);
  assert.match(agentRefused((b) => { b.HostConfig.DnsSearch = ["evil.test"]; }), /refused/);
  assert.match(agentRefused((b) => { b.HostConfig.ExtraHosts = ["registry.test:10.0.0.1"]; }), /refused/);
  for (const proxy of [
    "http://run:short@assistant-agent-assistant--lor-9-abc123--egress:3128",
    `http://run:${"c".repeat(48)}@evil.example:3128`,
    `http://run:${"c".repeat(48)}@assistant-agent-assistant--lor-9-abc123--egress:80`,
    `http://run:${"c".repeat(48)}@assistant-agent-other--lor-9-abc123--egress:3128`,
    `http://run:${"c".repeat(48)}@assistant-agent-assistant--lor-9-abc123:3128`,
    `https://run:${"c".repeat(48)}@assistant-agent-assistant--lor-9-abc123--egress:3128`,
  ]) assert.match(agentRefused((b) => { b.Env = b.Env.map((e) => (e.startsWith("ASSISTANT_EGRESS_PROXY=") ? `ASSISTANT_EGRESS_PROXY=${proxy}` : e)); }), /ASSISTANT_EGRESS_PROXY is not one a run may set/, proxy);
  assert.match(agentRefused((b) => { b.Env.push("ASSISTANT_EGRESS_KEY=" + "b".repeat(64)); }), /ASSISTANT_EGRESS_KEY is not one a run may set/, "the run is never given the proxy's key");
});

test("without a route-out network an agent is judged as before: no proxy address, no resolver of its own, the one network", () => {
  const v = create(AGENT_NAME, AGENT.body, legacy);
  assert.equal(v.allow, false);
  assert.match(v.reason, /ASSISTANT_EGRESS_PROXY is not one a run may set/);
});
