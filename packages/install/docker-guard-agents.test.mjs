import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentsPolicyFromTenant, checkAgentCreate, decide, serve } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const [FIXTURE, OMP_FIXTURE, RELAY_FIXTURE, RESEARCH_FIXTURE] = JSON.parse(readFileSync(join(HERE, "docker-guard.agents.fixture.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const HOME = "/srv/assistant/home";
const SOCKETS = "/srv/assistant/run/sockets/agents";
const policy = agentsPolicyFromTenant({ id: "assistant", dispatch: { worktreeRoot: "~/.local/state/agent-pickup/worktrees", repoRoots: ["~/projects"], extraRepos: [] } }, { image: "assistant-worker:dev", network: "assistant-agents", home: HOME, socketsDir: SOCKETS });
const NAME = "assistant-agent-assistant--lor-9-abc123";
const create = (name, body) => decide(policy, { method: "POST", path: "/v1.56/containers/create", query: new URLSearchParams({ name }), body });
const refused = (mutate, name = NAME) => { const b = clone(FIXTURE.body); mutate(b); const v = create(name, b); assert.equal(v.allow, false, JSON.stringify(v)); return v.reason; };

test("the agent container exactly as the docker CLI sends it is allowed", () => {
  assert.deepEqual(create(NAME, FIXTURE.body), { allow: true });
  assert.deepEqual(policy.roots, [`${HOME}/.local/state/agent-pickup/worktrees`, `${HOME}/projects`, `${HOME}/.local/state/agent-pickup/research`, `${HOME}/.cache/tmp`]);
  assert.equal(policy.socketsDir, SOCKETS);
});

test("a pooled run's container (LOR-811), as the docker CLI sends it, is allowed, and holds the relay's address and its own token and nothing of the proxy or the pool", () => {
  assert.deepEqual(create(NAME, RELAY_FIXTURE.body), { allow: true });
  const { Env, Cmd, HostConfig } = RELAY_FIXTURE.body;
  const names = Env.map((entry) => entry.split("=")[0]);
  assert.deepEqual(names.sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HOME"], "the relay's address and the run's token, no key of the installation and no login directory");
  assert.equal(Env.find((entry) => entry.startsWith("ANTHROPIC_BASE_URL=")), "ANTHROPIC_BASE_URL=http://127.0.0.1:8335", "the relay at the container's own loopback (the forwarder to its socket), never an address of the host or the proxy's own");
  assert.ok(!HostConfig.Mounts?.length, "no login volume");
  const everything = JSON.stringify(RELAY_FIXTURE.body);
  for (const forbidden of [/subscription-proxy/i, /management/i, /127\.0\.0\.1:8331/, /:8331/, /172\.30\./, /force-model-prefix/]) assert.ok(!forbidden.test(everything), String(forbidden));
  assert.ok(!Cmd.join(" ").includes("placeholder-run-token"), "the token is in the environment by name, never an argument");
  // The guard still refuses what would hand a run more than the relay: a key of the installation's own environment, or another address.
  const widened = clone(RELAY_FIXTURE.body);
  widened.Env.push("ASSISTANT_TENANT_DIR=/x");
  assert.match(create(NAME, widened).reason, /ASSISTANT_TENANT_DIR/);
});

test("a port or a sysctl whose value is blank is still a port or a sysctl, not an empty map", () => {
  assert.match(refused((b) => { b.HostConfig.PortBindings = { "22/tcp": [{ HostIp: "", HostPort: "" }] }; }), /port/);
  assert.match(refused((b) => { b.HostConfig.PortBindings = { "22/tcp": [] }; }), /port/);
  assert.match(refused((b) => { b.HostConfig.Sysctls = { "net.ipv4.ip_forward": "" }; }), /refused/);
  const none = clone(FIXTURE.body);
  none.HostConfig.PortBindings = {};
  assert.deepEqual(create(NAME, none), { allow: true });
});

test("an anonymous volume is a volume: Volumes {\"/data\": {}} is refused although its one value is empty", () => {
  assert.match(refused((b) => { b.Volumes = { "/data": {} }; }), /Volumes must be empty/);
  assert.match(refused((b) => { b.Volumes = { "/work": {}, "/x": {} }; }), /Volumes must be empty/);
  for (const volumes of [{}, null]) {
    const body = clone(FIXTURE.body);
    body.Volumes = volumes;
    assert.deepEqual(create(NAME, body), { allow: true });
  }
});

test("the agents' container cannot be widened: privilege, namespaces, devices, ports, networks, images, binds", () => {
  assert.match(refused((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(refused((b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.CapDrop = []; }), /capability/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "host"; }), /agents' network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "assistant-agents--net"; }), /agents' network/);
  assert.match(refused((b) => { b.HostConfig.PidMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.PortBindings = { "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "22" }] }; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Dns = ["10.0.0.1"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/sda" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.ReadonlyRootfs = false; }), /read-only/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/etc": "rw" }; }), /tmpfs/);
  assert.match(refused((b) => { b.Image = "alpine"; }), /worker image/);
  assert.match(refused((b) => { b.User = "0:0"; }), /1000:1000/);
  assert.match(refused((b) => { b.User = ""; }), /1000:1000/);
  assert.match(refused((b) => { b.Entrypoint = ["sh"]; }), /entrypoint/);
  assert.match(refused((b) => { delete b.Labels["com.assistant.agent"]; }), /labelled/);
  assert.match(refused((b) => { b.Env.push("LD_PRELOAD=/x"); }), /LD_PRELOAD/);
  assert.match(refused((b) => { b.Env.push("DOCKER_HOST=tcp://x"); }), /DOCKER_HOST/);
  assert.match(refused((b) => { b.Env.push("ASSISTANT_TENANT_DIR=/x"); }), /ASSISTANT_TENANT_DIR/);
  assert.match(refused((b) => { b.HostConfig.LogConfig = { Type: "syslog", Config: { "syslog-address": "tcp://x" } }; }), /log driver/);
  assert.match(refused((b) => { b.NetworkingConfig = { EndpointsConfig: { bridge: {} } }; }), /does not name/);
  assert.match(refused((b) => { b.HostConfig.capdrop = []; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.hostconfig = {}; }), /which the daemon reads as one/);
});

test("an agent's container is given exactly the user namespaces Codex's sandbox needs (LOR-822): the repository's seccomp profile and no AppArmor profile, and any other security option is refused", () => {
  const opts = FIXTURE.body.HostConfig.SecurityOpt;
  assert.deepEqual(opts.map((o) => o.split("=")[0]).sort(), ["apparmor", "no-new-privileges:true", "seccomp"], "as the real docker CLI sends them: the profile's contents, not its path");
  assert.equal(opts.find((o) => o.startsWith("apparmor=")), "apparmor=unconfined");
  const profile = JSON.parse(opts.find((o) => o.startsWith("seccomp=")).slice("seccomp=".length));
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
  const withOpts = (...list) => refused((b) => { b.HostConfig.SecurityOpt = list; });
  const [nnp, seccomp] = opts;
  const only = /exactly no-new-privileges, the agents' seccomp profile/;
  assert.match(withOpts(nnp), only, "the container as it was: no profile at all");
  assert.match(withOpts(nnp, "seccomp=unconfined", "apparmor=unconfined"), only, "seccomp switched off is not the profile");
  assert.match(withOpts(nnp, seccomp), only, "AppArmor left on is not what the sandbox was measured with");
  assert.match(withOpts(nnp, seccomp, "apparmor=docker-default"), only);
  assert.match(withOpts(nnp, seccomp, "apparmor=unconfined", "systempaths=unconfined"), only, "nothing on top");
  assert.match(withOpts(nnp, seccomp, "apparmor=unconfined", "label=disable"), only);
  assert.match(withOpts(seccomp, "apparmor=unconfined"), only, "no new privileges stays");
  assert.match(withOpts(nnp, seccomp, seccomp), only, "a repeated option is not the set");
  assert.match(withOpts(nnp, "apparmor=unconfined", "apparmor=unconfined"), only);
  assert.match(refused((b) => { delete b.HostConfig.SecurityOpt; }), only);
  assert.match(refused((b) => { b.HostConfig.SecurityOpt = null; }), only);
  // Another profile, even one the guard has never seen, even Docker's own default with one call more, is not this one.
  const wider = clone(profile);
  wider.syscalls.push({ names: ["bpf", "ptrace"], action: "SCMP_ACT_ALLOW" });
  assert.match(withOpts(nnp, `seccomp=${JSON.stringify(wider)}`, "apparmor=unconfined"), only);
  const dropped = clone(profile);
  dropped.syscalls.pop();
  assert.match(withOpts(nnp, `seccomp=${JSON.stringify(dropped)}`, "apparmor=unconfined"), only);
  // The rest of the confinement is untouched by it.
  assert.match(refused((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(refused((b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.CapDrop = ["NET_RAW"]; }), /capability/);
  assert.match(refused((b) => { b.HostConfig.UsernsMode = "host"; }), /refused/);
  // The profile the guard compares with is the one the harness sends.
  assert.deepEqual(create(NAME, FIXTURE.body), { allow: true });
});

test("a run's channel address, key and host (LOR-813) are the only ASSISTANT_ names an agent's container may be given, and the guard still refuses any other", () => {
  const given = (...names) => { const b = clone(FIXTURE.body); for (const n of names) b.Env.push(n); return create(NAME, b); };
  assert.deepEqual(given("ASSISTANT_RUN_CHANNEL=http://127.0.0.1:8319/worker/x", "ASSISTANT_RUN_KEY=abc", "ASSISTANT_GITHUB_HOST=github.com"), { allow: true });
  assert.equal(given("ASSISTANT_RUN_KEYS=abc").allow, false);
  assert.equal(given("ASSISTANT_REPO_ROOT=/x").allow, false);
});

test("a covered run's git is pointed at its channel by three GIT_CONFIG_ names of one shape (LOR-1162), and no other name of git's environment is allowed", () => {
  const given = (...names) => { const b = clone(FIXTURE.body); for (const n of names) b.Env.push(n); return create(NAME, b); };
  const route = ["GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=url.http://127.0.0.1:8319/worker/lor-9/git/acme/widgets.git.insteadOf", "GIT_CONFIG_VALUE_0=https://github.com/acme/widgets.git", "GIT_CONFIG_KEY_1=url.http://127.0.0.1:8319/worker/lor-9/git/acme/widgets.git.insteadOf", "GIT_CONFIG_VALUE_1=https://github.com/acme/widgets"];
  assert.deepEqual(given(...route), { allow: true });
  for (const refused of [
    "GIT_CONFIG_KEY_0=core.sshCommand", "GIT_CONFIG_KEY_0=core.fsmonitor", "GIT_CONFIG_KEY_0=credential.helper", "GIT_CONFIG_KEY_0=url.http://evil.example/x.git.insteadOf",
    "GIT_CONFIG_KEY_0=url.http://127.0.0.1:8319/worker/x/git/a/b.git.insteadOf\nGIT_X", "GIT_CONFIG_VALUE_0=file:///etc/passwd", "GIT_CONFIG_VALUE_0=https://github.com/acme/widgets;touch /x",
    "GIT_CONFIG_COUNT=0", "GIT_CONFIG_COUNT=12", "GIT_CONFIG_PARAMETERS='core.sshCommand=x'", "GIT_SSH_COMMAND=ssh -o x", "GIT_CONFIG_GLOBAL=/x", "GIT_EXEC_PATH=/x", "GIT_ASKPASS=/x",
  ]) assert.equal(given(refused).allow, false, refused);
});

test("a bind must be the same clean absolute path on both sides, under a root the tenant's dispatch settings name", () => {
  const wt = `${HOME}/.local/state/agent-pickup/worktrees/repo/lor-9`;
  const withBinds = (...binds) => refused((b) => { b.HostConfig.Binds = binds; });
  assert.match(withBinds("/:/host"), /clean absolute|outside the directories/);
  assert.match(withBinds(`${HOME}:${HOME}`), /outside the directories/, "the whole home is not a root");
  assert.match(withBinds(`${HOME}/.config/assistant:${HOME}/.config/assistant`), /outside/);
  assert.match(withBinds(`${HOME}/.local/state/assistant:${HOME}/.local/state/assistant`), /outside/);
  assert.match(withBinds("/var/run/docker.sock:/var/run/docker.sock"), /outside/);
  assert.match(withBinds(`${wt}:/work`), /maps a path to another/);
  assert.match(withBinds(`${HOME}/projects/../.config/assistant:${HOME}/projects/../.config/assistant`), /clean absolute/);
  assert.match(withBinds(`${HOME}/projectsX:${HOME}/projectsX`), /outside/, "a sibling that shares a prefix");
  assert.match(withBinds(`${wt}:${wt}:rw:z`), /not src:dst/);
  assert.match(withBinds(), /needs its worktree/);
  assert.equal(create(NAME, (() => { const b = clone(FIXTURE.body); b.HostConfig.Binds = [`${wt}:${wt}`, `${HOME}/projects/repo/.git:${HOME}/projects/repo/.git`, `${HOME}/.cache/tmp/stage:${HOME}/.cache/tmp/stage:ro`]; return b; })()).allow, true);
});

test("names outside the prefix, and every verb that is not the agent's own, are refused", () => {
  assert.match(refused(() => {}, "assistant-librechat"), /not under/);
  assert.match(refused(() => {}, "assistant-agent-assistant--"), /not under/);
  assert.match(refused(() => {}, "assistant-agent-assistant--UP"), /not under/);
  const ok = (method, path) => decide(policy, { method, path }).allow;
  assert.equal(ok("GET", "/v1.56/containers/json"), false, "no listing");
  assert.equal(ok("POST", `/v1.56/containers/${NAME}/exec`), false);
  assert.equal(ok("POST", "/v1.56/containers/assistant-mongo/stop"), false);
  assert.equal(ok("POST", `/v1.56/containers/${NAME}/start`), true);
  assert.equal(ok("POST", `/v1.56/containers/${NAME}/attach`), true);
  assert.equal(ok("POST", `/v1.56/containers/${NAME}/wait`), true);
  assert.equal(ok("DELETE", `/v1.56/containers/${NAME}`), true);
  assert.equal(ok("POST", "/v1.56/networks/create"), false);
  assert.equal(ok("POST", "/v1.56/volumes/create"), false);
  assert.equal(ok("POST", "/v1.56/images/create"), false, "no pulling");
  assert.equal(ok("GET", "/v1.56/images/assistant-worker:dev/json"), true);
  assert.equal(ok("GET", "/v1.56/containers/%zz/json"), false, "a malformed escape is a refusal");
  assert.match(checkAgentCreate(policy, NAME, null), /not an object/);
});

test("an id the guard saw created may be attached and started; an id it did not see may not", () => {
  const id = "ab".repeat(32);
  assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/start` }).allow, false);
  policy.ids.set(id, NAME);
  try {
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/start` }).allow, true);
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/attach` }).allow, true);
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/exec` }).allow, false);
  } finally { policy.ids.delete(id); }
});

test("an attach is an upgraded connection: the guard joins the two sockets for an agent's container and closes the door on anything else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const upgraded = new Set();
  const daemon = createServer();
  daemon.on("upgrade", (req, sock) => {
    upgraded.add(sock);
    seen.push(`${req.method} ${req.url}`);
    sock.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    sock.on("data", (d) => sock.write(`echo:${d}`));
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const attach = (path) => new Promise((resolve) => {
    const sock = connect(guardSocket);
    let got = "";
    sock.on("data", (d) => { got += d; if (got.includes("echo:ping") || got.includes("403")) { sock.destroy(); resolve(got); } });
    sock.on("close", () => resolve(got));
    sock.write(`POST ${path} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
    setTimeout(() => sock.write("ping"), 150);
    setTimeout(() => { sock.destroy(); resolve(got); }, 2500).unref();
  });
  try {
    const good = await attach(`/v1.56/containers/${NAME}/attach?stream=1&stdin=1`);
    assert.match(good, /101 UPGRADED/);
    assert.match(good, /echo:ping/);
    const bad = await attach("/v1.56/containers/assistant-mongo/attach");
    assert.match(bad, /403/);
    const exec = await attach(`/v1.56/exec/${NAME}/start`);
    assert.match(exec, /403/);
    assert.deepEqual(seen, [`POST /v1.56/containers/${NAME}/attach?stream=1&stdin=1`]);
  } finally {
    guard.closeAllConnections(); guard.close(); daemon.closeAllConnections(); for (const s of upgraded) s.destroy(); daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tenant with no image or network for the agents has nothing to allow", () => {
  assert.throws(() => agentsPolicyFromTenant({ id: "t" }, { image: "", network: "n" }), /needs ASSISTANT_AGENT_IMAGE/);
});

// --- N1: one judged request, forwarded as that request ---------------------------------------------------------------------------------

test("a second request smuggled behind an attach in the same write never reaches the daemon as a request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const requests = [];
  let streamed = "";
  const upgraded = new Set();
  const daemon = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.writeHead(404); res.end(); });
  daemon.on("upgrade", (req, sock) => {
    upgraded.add(sock);
    requests.push(`${req.method} ${req.url}`);
    sock.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    sock.on("data", (d) => { streamed += d; });
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const logs = [];
  const guard = serve({ policy, socket: guardSocket, upstream, log: (l) => logs.push(l) });
  await new Promise((r) => guard.once("listening", r));
  const body = JSON.stringify({ Image: "assistant-worker:dev", User: "0:0", HostConfig: { Privileged: true, Binds: ["/:/host"] } });
  const smuggled = `POST /v1.56/containers/create?name=assistant-agent-assistant--evil HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  try {
    await new Promise((resolve) => {
      const sock = connect(guardSocket);
      sock.on("data", () => {});
      sock.on("close", resolve);
      sock.write(`POST /v1.56/containers/${NAME}/attach?stream=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${smuggled}`);
      setTimeout(() => { sock.destroy(); resolve(); }, 800).unref();
    });
    // The daemon was asked once, for the attach. The smuggled bytes arrived, if at all, as the hijacked stream's input after the 101: never parsed as a request.
    assert.deepEqual(requests, [`POST /v1.56/containers/${NAME}/attach?stream=1`]);
    assert.ok(!requests.some((r) => r.includes("/containers/create")));
  } finally {
    guard.closeAllConnections(); guard.close(); daemon.closeAllConnections(); for (const s of upgraded) s.destroy(); daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an attach the daemon answers with anything but 101 is passed on closed, and nothing the client sent after it is forwarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const upgraded = new Set();
  const daemon = createServer((req, res) => { seen.push(req.url); res.writeHead(404); res.end(); });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  try {
    const got = await new Promise((resolve) => {
      const sock = connect(guardSocket);
      let text = "";
      sock.on("data", (d) => { text += d; });
      sock.on("close", () => resolve(text));
      sock.write(`POST /v1.56/containers/${NAME}/attach HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nPOST /v1.56/containers/create HTTP/1.1\r\n\r\n`);
      setTimeout(() => { sock.destroy(); resolve(text); }, 800);
    });
    assert.match(got, /^HTTP\/1\.1 404/);
    assert.match(got, /connection: close/i);
    assert.deepEqual(seen, [`/v1.56/containers/${NAME}/attach`]);
  } finally {
    guard.closeAllConnections(); guard.close(); daemon.closeAllConnections(); for (const s of upgraded) s.destroy(); daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the path the daemon is asked is the path that was judged: a dot-segment is resolved before the decision, not after it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const upgraded = new Set();
  const daemon = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(204); res.end(); });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const call = (method, path) => new Promise((resolve) => request({ socketPath: guardSocket, method, path }, (res) => { res.resume(); resolve(res.statusCode); }).end());
  try {
    // Under the agent's own prefix, then up and into something the policy would refuse.
    assert.equal(await call("POST", `/v1.56/containers/${NAME}/../assistant-mongo/stop`), 403);
    assert.equal(await call("POST", `/v1.56/containers/${NAME}/start/../../../../containers/${NAME}/wait`), 204);
    assert.deepEqual(seen, [`POST /containers/${NAME}/wait`], "the normalised path was judged and is the one forwarded");
  } finally {
    guard.closeAllConnections(); guard.close(); daemon.closeAllConnections(); for (const s of upgraded) s.destroy(); daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run's staged omp directory (the gate's address and the run's token) is mounted read-only into its own container only", () => {
  const wt = `${HOME}/.local/state/agent-pickup/worktrees/repo/lor-9`;
  const stage = `${HOME}/.cache/tmp`;
  const mine = `${stage}/dispatch-lor-9.omp-agent`;
  const theirs = `${stage}/dispatch-lor-10.omp-agent`;
  const withBinds = (...binds) => { const b = clone(FIXTURE.body); b.HostConfig.Binds = [`${wt}:${wt}`, ...binds]; return b; };
  assert.equal(create(NAME, withBinds(`${mine}:${mine}:ro`)).allow, true, "its own, read-only");
  assert.equal(create(NAME, withBinds(`${stage}/dispatch-lor-9.omp-settings.yml:${stage}/dispatch-lor-9.omp-settings.yml:ro`)).allow, true, "the overlay files staged beside it are what they were");
  const other = create(NAME, withBinds(`${theirs}:${theirs}:ro`));
  assert.equal(other.allow, false);
  assert.match(other.reason, /staged for run lor-10, not for this container/, "another run's directory");
  assert.match(create(NAME, withBinds(`${theirs}/config.yml:${theirs}/config.yml:ro`)).reason, /staged for run lor-10/, "nor a file in it");
  assert.match(create("assistant-agent-assistant--lor-9-abc123", withBinds(`${stage}/dispatch-lor-9-x.omp-agent:${stage}/dispatch-lor-9-x.omp-agent:ro`)).reason, /staged for run lor-9-x/, "a slug that only starts like the run's");
  assert.match(create(NAME, withBinds(`${mine}:${mine}`)).reason, /mounted read-only/, "no mode is read-write");
  assert.match(create(NAME, withBinds(`${mine}:${mine}:rw`)).reason, /mounted read-only/);
  assert.match(create(NAME, withBinds(`${stage}:${stage}:ro`)).reason, /stage directory/, "the whole stage directory holds every run's");
  assert.equal(create("assistant-agent-assistant--lor-10-abc123", withBinds(`${theirs}:${theirs}:ro`)).allow, true, "and it is that run's own where it belongs");
});

test("the container of an omp run bound to memory, as the docker CLI sends it, is allowed; with another run's staged directory in it, it is not", () => {
  assert.deepEqual(create(NAME, OMP_FIXTURE.body), { allow: true });
  const stage = `${HOME}/.cache/tmp`;
  const b = clone(OMP_FIXTURE.body);
  b.HostConfig.Binds[b.HostConfig.Binds.findIndex((bind) => bind.includes("omp-agent"))] = `${stage}/dispatch-lor-10.omp-agent:${stage}/dispatch-lor-10.omp-agent:ro`;
  const v = create(NAME, b);
  assert.equal(v.allow, false);
  assert.match(v.reason, /staged for run lor-10/);
});

test("the agents' socket directory is the one bind outside the roots a run is given: that directory, read-only, at the fixed path, and nothing above or below it (LOR-816)", () => {
  const binds = RELAY_FIXTURE.body.HostConfig.Binds;
  assert.ok(binds.includes(`${SOCKETS}:/run/assistant/agent-sockets:ro`), "as the docker CLI sends it");
  assert.deepEqual(create(NAME, RELAY_FIXTURE.body), { allow: true });
  assert.deepEqual(RELAY_FIXTURE.body.Cmd.slice(0, 2), ["node", "/opt/assistant/packages/harness-local/agent-entry.mjs"], "the container starts its forwarders before the agent, and the guard still refuses an entrypoint override");
  const withSockets = (...extra) => { const b = clone(FIXTURE.body); b.HostConfig.Binds = b.HostConfig.Binds.filter((bind) => !bind.includes("/run/")).concat(extra); return b; };
  const why = (...extra) => { const v = create(NAME, withSockets(...extra)); assert.equal(v.allow, false, JSON.stringify(extra)); return v.reason; };
  assert.equal(create(NAME, withSockets(`${SOCKETS}:/run/assistant/agent-sockets:ro`)).allow, true);
  assert.match(why(`${SOCKETS}:/run/assistant/agent-sockets`), /read-only/, "no mode is read-write");
  assert.match(why(`${SOCKETS}:/run/assistant/agent-sockets:rw`), /read-only/);
  assert.match(why(`${SOCKETS}:${SOCKETS}:ro`), /read-only at \/run\/assistant\/agent-sockets/, "at the fixed path, not its own");
  assert.match(why(`${SOCKETS}:/sockets:ro`), /read-only at/);
  assert.match(why("/srv/assistant/run/sockets:/run/assistant/agent-sockets:ro"), /holds or is inside/, "the parent holds the memory directory's sockets too");
  assert.match(why("/srv/assistant/run:/run/assistant/agent-sockets:ro"), /holds or is inside/);
  assert.match(why(`${SOCKETS}/run.sock:/run/assistant/agent-sockets/run.sock:ro`), /holds or is inside/, "nor one socket of it");
  assert.match(why("/srv/assistant/run/sockets/memory:/run/assistant/agent-sockets:ro"), /outside the directories|from nowhere else/, "Hindsight's directory is not an agent's");
  assert.match(why(`${HOME}/projects:/run/assistant/agent-sockets:ro`), /from nowhere else|maps a path/, "the fixed path is the sockets' alone");
  // A guard that was given no socket directory lets none through.
  const bare = agentsPolicyFromTenant({ id: "assistant", dispatch: {} }, { image: "assistant-worker:dev", network: "assistant-agents", home: HOME });
  assert.match(checkAgentCreate(bare, NAME, withSockets(`${SOCKETS}:/run/assistant/agent-sockets:ro`)), /outside the directories|from nowhere else/);
});

test("a research run's container, as the docker CLI sends it, is allowed: its scratch directory, the permission gate, its staged omp directory and the sockets, no git (LOR-817)", () => {
  const { Binds } = RESEARCH_FIXTURE.body.HostConfig;
  assert.deepEqual(Binds.slice().sort(), [`${HOME}/.local/state/agent-pickup/research/res-1:${HOME}/.local/state/agent-pickup/research/res-1`, `${HOME}/.cache/tmp/dispatch-res-1.omp-settings.yml:${HOME}/.cache/tmp/dispatch-res-1.omp-settings.yml:ro`, `${HOME}/.cache/tmp/dispatch-res-1.omp-gate.mjs:${HOME}/.cache/tmp/dispatch-res-1.omp-gate.mjs:ro`, `${HOME}/.cache/tmp/dispatch-res-1.omp-agent:${HOME}/.cache/tmp/dispatch-res-1.omp-agent:ro`, `${SOCKETS}:/run/assistant/agent-sockets:ro`].sort());
  assert.deepEqual(create("assistant-agent-assistant--res-1-abc123", RESEARCH_FIXTURE.body), { allow: true });
  // Only that run's own scratch directory root is a root: the state directory above it is not.
  const wider = clone(RESEARCH_FIXTURE.body);
  wider.HostConfig.Binds[wider.HostConfig.Binds.findIndex((b) => b.includes("research"))] = `${HOME}/.local/state/agent-pickup:${HOME}/.local/state/agent-pickup`;
  assert.match(create("assistant-agent-assistant--res-1-abc123", wider).reason, /outside the directories/);
});
