// What the sandbox guard lets the workspace service create: the body `sandboxCreateBody` builds (the one definition the service uses), and nothing that strays from it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSandboxCreate, decide, sandboxPolicyFromTenant } from "./docker-guard.mjs";
import { SANDBOX_PREFIX, capsOf, sandboxBinds, sandboxCreateBody } from "../services/workspace/sandbox-shape.mjs";
import { desktopCreateBody, desktopName } from "../services/workspace/desktop-shape.mjs";

const clone = (x) => JSON.parse(JSON.stringify(x));
const ROOT = "/srv/vera/data/workspace";
const IMAGE = "ghcr.io/example/vera-sandbox@sha256:" + "a".repeat(64);
const JOBS = { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 4096 };
const tenant = (jobs = JOBS) => ({ id: "vera", workspace: { jobs } });
const policy = sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT });
const NAME = `${SANDBOX_PREFIX("vera")}0a1b2c3d4e5f`;
const PERSON = "65f0a1b2c3d4e5f6a7b8c9d0";
const bodyFor = (runtime = "python", code = "print(1)", jobs = JOBS) => sandboxCreateBody({ image: IMAGE, runtime, code, binds: sandboxBinds(ROOT, PERSON, "chat"), caps: capsOf(jobs) });
const BODY = bodyFor();
const refused = (mutate, name = NAME) => {
  const body = clone(BODY);
  mutate(body);
  const why = checkSandboxCreate(policy, name, body);
  assert.notEqual(why, null, "the guard allowed a body it must refuse");
  return why;
};

test("the container the service builds is allowed, for each runtime, through the whole verdict", () => {
  for (const [runtime, code] of [["python", "print(1)"], ["node", "console.log(1)"], ["shell", "ls -la | head"]]) {
    const body = bodyFor(runtime, code);
    assert.equal(checkSandboxCreate(policy, NAME, body), null, runtime);
    assert.deepEqual(decide(policy, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams({ name: NAME }), body }), { allow: true });
  }
  assert.equal(BODY.HostConfig.NetworkMode, "none", "no network interface: a policy with no egress root has no socket in this shape either");
  assert.equal(BODY.HostConfig.Binds.length, 2);
});

test("a run never gets a network, a stdin, a capability, a device, a port, a host namespace or another security profile", () => {
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "bridge"; }), /no network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "vera-agents"; }), /no network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "host"; }), /no network/);
  assert.match(refused((b) => { b.NetworkingConfig = { EndpointsConfig: { bridge: {} } }; }), /not one a run sends/);
  assert.match(refused((b) => { b.HostConfig.Dns = ["10.0.0.1"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.ExtraHosts = ["metadata:169.254.169.254"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.PortBindings = { "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "22" }] }; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(refused((b) => { b.HostConfig.CapAdd = ["NET_RAW"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.CapDrop = []; }), /capability/);
  assert.match(refused((b) => { b.HostConfig.PidMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.IpcMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/sda" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Runtime = "runc"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.SecurityOpt = ["no-new-privileges:true", "seccomp=unconfined"]; }), /seccomp/);
  assert.match(refused((b) => { b.HostConfig.SecurityOpt = ["no-new-privileges:true", "apparmor=unconfined"]; }), /seccomp/);
  assert.match(refused((b) => { b.HostConfig.SecurityOpt = []; }), /no-new-privileges/);
  assert.match(refused((b) => { b.OpenStdin = true; }), /stdin/);
  assert.match(refused((b) => { b.Tty = true; }), /stdin/);
});

test("a run uses the sandbox image as 1000:1000, in a read-only root with one bounded tmpfs, and is removed by the service, not the daemon", () => {
  assert.match(refused((b) => { b.Image = "alpine"; }), /sandbox image/);
  assert.match(refused((b) => { b.Image = "vera-worker:dev"; }), /sandbox image/);
  assert.match(refused((b) => { b.User = "0:0"; }), /1000:1000/);
  assert.match(refused((b) => { b.User = ""; }), /1000:1000/);
  assert.match(refused((b) => { b.Entrypoint = ["sh"]; }), /entrypoint/);
  assert.match(refused((b) => { b.HostConfig.ReadonlyRootfs = false; }), /read-only/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/etc": "rw,nosuid,nodev,size=512m" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,size=512m" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,nosuid,nodev,size=8g" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = {}; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.AutoRemove = true; }), /AutoRemove/);
  assert.match(refused((b) => { b.HostConfig.Init = false; }), /init/);
  assert.match(refused((b) => { b.HostConfig.RestartPolicy = { Name: "always", MaximumRetryCount: 0 }; }), /restart/);
  assert.match(refused((b) => { b.HostConfig.LogConfig = { Type: "syslog", Config: { "syslog-address": "tcp://x" } }; }), /log/);
  assert.match(refused((b) => { b.HostConfig.LogConfig = { Type: "json-file", Config: { "max-size": "100m", "max-file": "1", "labels": "x" } }; }), /log/);
  assert.match(refused((b) => { delete b.HostConfig.LogConfig; }), /log/);
  assert.match(refused((b) => { b.Labels["com.vera.agent"] = "true"; }), /one label/);
  assert.match(refused((b) => { delete b.Labels["com.vera.sandbox"]; }), /one label/);
  assert.match(refused((b) => { b.WorkingDir = "/"; }), /\/work/);
});

test("the caps are the tenant's, whatever the service asks: memory with no swap, CPU, processes, log", () => {
  assert.match(refused((b) => { b.HostConfig.Memory += 1; b.HostConfig.MemorySwap = b.HostConfig.Memory; }), /memory limit/);
  assert.match(refused((b) => { b.HostConfig.MemorySwap = b.HostConfig.Memory * 2; }), /no swap/);
  assert.match(refused((b) => { b.HostConfig.Memory = 0; b.HostConfig.MemorySwap = 0; }), /memory limit/);
  assert.match(refused((b) => { b.HostConfig.NanoCpus += 1; }), /CPU limit/);
  assert.match(refused((b) => { b.HostConfig.NanoCpus = 0; }), /CPU limit/);
  assert.match(refused((b) => { b.HostConfig.PidsLimit = 0; }), /process limit/);
  assert.match(refused((b) => { b.HostConfig.PidsLimit += 1; }), /process limit/);
  assert.match(refused((b) => { b.HostConfig.LogConfig.Config["max-size"] = "501m"; }), /log is at most/);
  assert.match(refused((b) => { b.HostConfig.LogConfig.Config["max-file"] = "5"; }), /log/);
  // A tenant that lowered a cap lowers what the guard allows; a service built with the default caps is then refused.
  const lowered = { ...JOBS, memoryMb: 1024, cpus: 1, outputMb: 100 };
  const small = sandboxPolicyFromTenant(tenant(lowered), { image: IMAGE, workspaceRoot: ROOT });
  assert.match(checkSandboxCreate(small, NAME, { ...clone(BODY), HostConfig: { ...clone(BODY.HostConfig), LogConfig: clone(bodyFor("python", "x", lowered).HostConfig.LogConfig) } }), /memory limit/);
  assert.match(checkSandboxCreate(small, NAME, BODY), /log is at most/);
  assert.equal(checkSandboxCreate(small, NAME, bodyFor("python", "print(1)", lowered)), null, "the lowered caps themselves are allowed");
});

test("a run sees one voice's folder and that voice's home of one person, read-write, and nothing else", () => {
  const binds = (b) => b.HostConfig.Binds;
  const person = `${ROOT}/people/u-${PERSON}`;
  assert.match(refused((b) => { binds(b)[0] = `${person}/files/chat:/work:ro`; }), /read-write/);
  assert.match(refused((b) => { binds(b)[1] = `${person}/home/chat:/home/sandbox:ro`; }), /read-write/);
  assert.match(refused((b) => { binds(b)[0] = `${person}/files:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/people:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}:/work`; }), /one voice's folder/);
  // A desktop's way in is never a run's to mount.
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/desktops/u-${PERSON}/chat/${"d".repeat(32)}:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${person}/trash/chat:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${person}/files/chat/Dati:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${person}/files/..:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `${person}/files/.hidden:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[0] = `/srv/other/people/u-${PERSON}/files/chat:/work`; }), /one voice's folder/);
  assert.match(refused((b) => { binds(b)[1] = `${person}/files/chat:/home/sandbox`; }), /one voice's home/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/people/u-${PERSON}/home:/home/sandbox`; }), /one voice's home/);
  // The folder of one voice with the home of another, or of another person, is not one run's.
  assert.match(refused((b) => { binds(b)[1] = `${person}/home/mail:/home/sandbox`; }), /one person and one voice/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/people/u-65f0a1b2c3d4e5f6a7b8c9d1/home/chat:/home/sandbox`; }), /one person and one voice/);
  assert.match(refused((b) => { binds(b).push("/var/run/docker.sock:/var/run/docker.sock"); }), /exactly two/);
  assert.match(refused((b) => { binds(b).pop(); }), /exactly two/);
  assert.match(refused((b) => { binds(b)[1] = binds(b)[0]; }), /once each/);
  assert.match(refused((b) => { binds(b)[1] = `${person}/home/chat:/etc`; }), /once each/);
  assert.match(refused((b) => { b.HostConfig.Mounts = [{ Type: "volume", Source: "vera-agent-logins", Target: "/login" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.VolumesFrom = ["vera-api"]; }), /refused/);
  assert.match(refused((b) => { b.Volumes = { "/data": {} }; }), /not one a run sends/);
});

test("a run is one of three interpreters given code, with the environment names it is allowed and nothing else", () => {
  assert.match(refused((b) => { b.Cmd = ["sh", "-c", "curl x"]; }), /python3 -c, node -e or bash -c/);
  assert.match(refused((b) => { b.Cmd = ["python3", "-m", "http.server"]; }), /python3 -c, node -e or bash -c/);
  assert.match(refused((b) => { b.Cmd = ["python3", "-e", "print(1)"]; }), /python3 -c, node -e or bash -c/);
  assert.match(refused((b) => { b.Cmd = ["python3", "-c"]; }), /interpreter, its flag and the code/);
  assert.match(refused((b) => { b.Cmd = ["python3", "-c", "print(1)", "extra"]; }), /interpreter, its flag and the code/);
  assert.match(refused((b) => { b.Cmd[2] = "x".repeat(100 * 1024 + 1); }), /at most/);
  assert.match(refused((b) => { b.Env.push("LD_PRELOAD=/x"); }), /LD_PRELOAD/);
  assert.match(refused((b) => { b.Env.push("PATH=/tmp"); }), /PATH/);
  assert.match(refused((b) => { b.Env.push("VERA_TENANT_DIR=/x"); }), /VERA_TENANT_DIR/);
  assert.match(refused((b) => { b.Env.push("HTTPS_PROXY=http://10.0.0.1:3128"); }), /HTTPS_PROXY/);
  assert.match(refused((b) => { b.Env[0] = "HOME=/"; }), /HOME/);
});

test("a run is exactly the keys the service sends: a path list of the daemon's own, a mount or a zero value of anything else is refused, set or empty", () => {
  for (const key of ["MaskedPaths", "ReadonlyPaths"]) {
    for (const value of [[], null, ["/proc/kcore"]]) assert.match(refused((b) => { b.HostConfig[key] = value; }), /is refused/, `${key} ${JSON.stringify(value)}`);
    assert.equal(key in BODY.HostConfig, false, "the service sends neither, so the daemon's defaults apply");
  }
  for (const [key, value] of [["Mounts", []], ["Dns", []], ["CapAdd", null], ["Devices", []], ["PortBindings", {}], ["UsernsMode", ""], ["RestartPolicy", { Name: "no" }]]) {
    assert.match(refused((b) => { b.HostConfig[key] = value; }), /is refused/, `${key} empty`);
  }
  for (const key of ["Entrypoint", "Volumes", "NetworkingConfig", "Hostname", "ExposedPorts", "OpenStdin"]) assert.match(refused((b) => { b[key] = null; }), /not one a run sends/, `${key} null`);
  assert.match(refused((b) => { delete b.HostConfig.AutoRemove; }), /AutoRemove/, "what the service sends is required, not only allowed");
});

test("a key the daemon reads as another, or one the service does not send, is refused", () => {
  assert.match(refused((b) => { b.HostConfig.capdrop = []; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.hostconfig = {}; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.Healthcheck = { Test: ["CMD", "true"] }; }), /not one a run sends/);
  assert.match(refused((b) => { b.Surprise = true; }), /not one a run sends/);
});

test("the verdict names only sandbox containers: a name of another harness, a bad id, another image's inspect, the list of anything but the label, and the rest of the API are refused", () => {
  const create = (name, body = BODY) => decide(policy, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams(name === undefined ? {} : { name }), body });
  for (const name of [undefined, "", "vera-agent-vera--eng-9-abc123", "vera-job-vera--0a1b2c3d4e5f", "vera-sandbox-other--0a1b2c3d4e5f", `${SANDBOX_PREFIX("vera")}0A1B2C3D4E5F`, `${SANDBOX_PREFIX("vera")}0a1b2c3d4e5`, `${SANDBOX_PREFIX("vera")}0a1b2c3d4e5f0`, `${SANDBOX_PREFIX("vera")}../x`]) assert.equal(create(name).allow, false, String(name));
  const at = (method, path, query) => decide(policy, { method, path, query: new URLSearchParams(query) });
  assert.equal(at("GET", `/v1.54/images/${encodeURIComponent(IMAGE)}/json`).allow, true);
  assert.equal(at("GET", "/v1.54/images/alpine/json").allow, false);
  assert.equal(at("GET", "/_ping").allow, true);
  for (const verb of ["json", "logs", "wait", "attach", "resize", "start", "stop", "kill"]) {
    const method = ["json", "logs"].includes(verb) ? "GET" : "POST";
    assert.equal(at(method, `/v1.54/containers/${NAME}/${verb}`).allow, true, verb);
    assert.equal(at(method, `/v1.54/containers/vera-agent-vera--eng-9-abc123/${verb}`).allow, false, `${verb} on an agent's container`);
    assert.equal(at(method, `/v1.54/containers/vera-browser/${verb}`).allow, false, `${verb} on a browser's container`);
  }
  assert.equal(at("DELETE", `/v1.54/containers/${NAME}`).allow, true, "removal of a run");
  assert.equal(at("DELETE", "/v1.54/containers/vera-librechat").allow, false);
  const label = JSON.stringify({ label: ["com.vera.sandbox=true"] });
  assert.equal(at("GET", "/v1.54/containers/json", { all: "1", filters: label }).allow, true, "the sweep's list");
  assert.equal(at("GET", "/v1.54/containers/json").allow, false);
  assert.equal(at("GET", "/v1.54/containers/json", { filters: JSON.stringify({ label: ["com.vera.agent=true"] }) }).allow, false);
  assert.equal(at("GET", "/v1.54/containers/json", { filters: JSON.stringify({ label: ["com.vera.sandbox=true"], name: ["vera"] }) }).allow, false);
  assert.equal(at("GET", "/v1.54/containers/json", { filters: "{" }).allow, false);
  for (const [method, path] of [["POST", "/v1.54/containers/prune"], ["POST", `/v1.54/containers/${NAME}/exec`], ["GET", `/v1.54/containers/${NAME}/archive`], ["PUT", `/v1.54/containers/${NAME}/archive`], ["POST", `/v1.54/containers/${NAME}/update`], ["POST", "/v1.54/networks/create"], ["POST", "/v1.54/volumes/create"], ["POST", "/v1.54/images/create"], ["POST", "/v1.54/build"]]) assert.equal(at(method, path).allow, false, `${method} ${path}`);
});

test("a guard with no sandbox image starts and allows no run", () => {
  const none = sandboxPolicyFromTenant(tenant(), { image: "", workspaceRoot: ROOT });
  assert.match(checkSandboxCreate(none, NAME, BODY), /no sandbox image/);
  assert.equal(decide(none, { method: "GET", path: `/v1.54/images/${encodeURIComponent(IMAGE)}/json` }).allow, false);
});

test("the policy needs the workspace directory (absolute) and the tenant's caps", () => {
  assert.throws(() => sandboxPolicyFromTenant(tenant(), { image: IMAGE }), /VERA_WORKSPACE_HOST_DIR/);
  assert.throws(() => sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: "srv/workspace" }), /absolute directory/);
  assert.throws(() => sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: "/" }), /absolute directory/);
  assert.throws(() => sandboxPolicyFromTenant({ id: "vera" }, { image: IMAGE, workspaceRoot: ROOT }), /workspace\.jobs/);
});

// --- the egress socket: the one bind more, of the one person ----------------------------------------------------------------------------------------------------------------------------

const SOCKETS = "/srv/vera/run/sockets/sandbox";
const egressPolicy = sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT, egressRoot: SOCKETS });
const egressBody = (runtime = "python", code = "print(1)", person = PERSON) => sandboxCreateBody({ image: IMAGE, runtime, code, binds: sandboxBinds(ROOT, person, "chat", SOCKETS), caps: capsOf(JOBS) });
const EGRESS_BODY = egressBody();
const refusedWithEgress = (mutate) => {
  const body = clone(EGRESS_BODY);
  mutate(body);
  const why = checkSandboxCreate(egressPolicy, NAME, body);
  assert.notEqual(why, null, "the guard allowed a body it must refuse");
  return why;
};

test("with an egress root a run may be given its own person's socket directory, read-only, and its network is still none: the container the service builds is allowed, for each runtime, through the whole verdict", () => {
  for (const [runtime, code] of [["python", "print(1)"], ["node", "console.log(1)"], ["shell", "curl https://example.com"]]) {
    const body = egressBody(runtime, code);
    assert.equal(checkSandboxCreate(egressPolicy, NAME, body), null, runtime);
    assert.deepEqual(decide(egressPolicy, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams({ name: NAME }), body }), { allow: true });
  }
  assert.deepEqual(EGRESS_BODY.HostConfig.Binds, [`${ROOT}/people/u-${PERSON}/files/chat:/work`, `${ROOT}/people/u-${PERSON}/home/chat:/home/sandbox`, `${SOCKETS}/u-${PERSON}:/run/vera/egress:ro`]);
  assert.equal(EGRESS_BODY.HostConfig.NetworkMode, "none", "the socket is the only way out: the container itself has no interface");
  assert.equal(checkSandboxCreate(egressPolicy, NAME, BODY), null, "a run the service made no socket for (the egress service did not answer) is a run with two binds, and is allowed");
  assert.match(refused((b) => { b.HostConfig.Binds.push(`${SOCKETS}/u-${PERSON}:/run/vera/egress:ro`); }), /exactly two/, "a guard with no egress root allows no third bind, whatever it is");
});

test("the socket a run is given is its person's and nobody else's: another person's directory, the root, the control socket, a stray path and a writable mount are refused", () => {
  const other = "65f0a1b2c3d4e5f6a7b8c9d1";
  const binds = (b) => b.HostConfig.Binds;
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${other}:/run/vera/egress:ro`; }), /egress socket of a run is its own person's/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/control.sock:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}/egress.sock:/run/vera/egress/egress.sock:ro`; }), /once each, and nothing else/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}/..:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}/../u-${other}:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `/srv/other/u-${PERSON}:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${ROOT}/people/u-${PERSON}/files/chat:/run/vera/egress:ro`; }), /one person's egress socket directory/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}:/run/vera/egress`; }), /read-only/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}:/run/vera/egress:rw`; }), /read-only/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}:/etc:ro`; }), /once each, and nothing else/);
  assert.match(refusedWithEgress((b) => { binds(b)[2] = `${SOCKETS}/u-${PERSON}:/work/net:ro`; }), /once each, and nothing else/);
  // The person is the folder's and the home's: the socket of a person other than the run's is the one thing the service must never be able to ask for.
  assert.match(refusedWithEgress((b) => { b.HostConfig.Binds = sandboxBinds(ROOT, PERSON, "chat", SOCKETS).slice(0, 2).concat(`${SOCKETS}/u-${other}:/run/vera/egress:ro`); }), /its own person's/);
  assert.match(refusedWithEgress((b) => { b.HostConfig.Binds = sandboxBinds(ROOT, other, "chat", SOCKETS).slice(0, 2).concat(`${SOCKETS}/u-${PERSON}:/run/vera/egress:ro`); }), /its own person's/);
});

test("the socket is the one bind more: a fourth bind, a second socket, the Docker socket, a run with no folder and a network of any other kind are still refused", () => {
  const binds = (b) => b.HostConfig.Binds;
  assert.match(refusedWithEgress((b) => { binds(b).push("/var/run/docker.sock:/var/run/docker.sock"); }), /nothing else/);
  assert.match(refusedWithEgress((b) => { binds(b).push(`${SOCKETS}/u-${PERSON}:/run/vera/egress:ro`); }), /nothing else/);
  assert.match(refusedWithEgress((b) => { binds(b).splice(0, 1); }), /folder|once each/);
  assert.match(refusedWithEgress((b) => { binds(b).splice(0, 2); }), /exactly|nothing else/);
  assert.match(refusedWithEgress((b) => { b.HostConfig.NetworkMode = "bridge"; }), /no network/);
  assert.match(refusedWithEgress((b) => { b.HostConfig.NetworkMode = "container:vera-sandbox-egress"; }), /no network/);
  assert.match(refusedWithEgress((b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: SOCKETS, Target: "/run/vera/egress" }]; }), /refused/);
  assert.match(refusedWithEgress((b) => { b.Env.push("HTTPS_PROXY=http://127.0.0.1:3128"); }), /HTTPS_PROXY/, "the image's entry sets the proxy, the service never does");
  assert.match(refusedWithEgress((b) => { b.HostConfig.ExtraHosts = ["host.docker.internal:host-gateway"]; }), /refused/);
});

test("the egress root is a directory of its own, apart from the workspace directory, and absolute", () => {
  for (const egressRoot of ["run/sockets/sandbox", "/", ROOT, `${ROOT}/sockets`, "/srv/vera"]) {
    assert.throws(() => sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT, egressRoot }), /apart from the workspace directory/, egressRoot);
  }
  assert.equal(sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT, egressRoot: `${SOCKETS}/` }).egress, SOCKETS);
  assert.equal(sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT }).egress, null);
});

// --- a run's lease token: the one value of the environment that is not fixed -------------------------------------------------------------------------------------------------------

const TOKEN = `jt_${"ab12".repeat(16)}`;
const tokenBody = (token = TOKEN, binds = sandboxBinds(ROOT, PERSON, "chat", SOCKETS)) => sandboxCreateBody({ image: IMAGE, runtime: "shell", code: "vera-lease list", binds, caps: capsOf(JOBS), leaseToken: token });

test("a run that holds a lease token is allowed where it has its person's socket directory, with the token of the shape the broker mints, once", () => {
  assert.equal(checkSandboxCreate(egressPolicy, NAME, tokenBody()), null);
  assert.ok(tokenBody().Env.includes(`VERA_LEASE_TOKEN=${TOKEN}`));
  // Without the directory the lease socket is in, a token is a credential carried for nothing: refused, with or without an egress root on the guard.
  const noSocket = sandboxBinds(ROOT, PERSON, "chat");
  assert.match(checkSandboxCreate(egressPolicy, NAME, tokenBody(TOKEN, noSocket)) ?? "", /VERA_LEASE_TOKEN is for a run that has/);
  assert.match(checkSandboxCreate(policy, NAME, tokenBody(TOKEN, noSocket)) ?? "", /VERA_LEASE_TOKEN is for a run that has/);
  // Only a token as the broker mints it: not a word, not another prefix, not a run key, not a second one, not another variable that carries one.
  for (const bad of ["x", "jt_short", `jt_${"A".repeat(64)}`, `Bearer ${TOKEN}`, `${TOKEN} `, `${TOKEN}\n`, `jt_${"a".repeat(65)}`]) {
    assert.match(checkSandboxCreate(egressPolicy, NAME, tokenBody(bad)) ?? "", /environment VERA_LEASE_TOKEN is not one a run may set/, JSON.stringify(bad));
  }
  const twice = tokenBody();
  twice.Env.push(`VERA_LEASE_TOKEN=jt_${"cd34".repeat(16)}`);
  assert.match(checkSandboxCreate(egressPolicy, NAME, twice) ?? "", /one VERA_LEASE_TOKEN/);
  for (const other of [`VERA_RUN_KEY=${TOKEN}`, `VERA_RUN_CHANNEL=http://127.0.0.1:3129`, `VERA_LEASE_TOKEN2=${TOKEN}`]) {
    const body = tokenBody();
    body.Env.push(other);
    assert.match(checkSandboxCreate(egressPolicy, NAME, body) ?? "", /is not one a run may set/, other);
  }
});

test("an offline run is given one directory of its own, and no folder, home, socket or key", () => {
  const way = sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT, egressRoot: "/run/vera/sockets" });
  const own = `${ROOT}/scratch/${"a".repeat(32)}:/work`;
  const body = (extra) => sandboxCreateBody({ image: IMAGE, runtime: "shell", code: "true", binds: [own], caps: capsOf(JOBS), offline: true, ...extra });
  assert.equal(checkSandboxCreate(way, NAME, body()), null);
  for (const binds of [sandboxBinds(ROOT, PERSON, "chat"), [own, `/run/vera/sockets/u-${PERSON}:/run/vera/egress:ro`], [`${ROOT}/people/u-${PERSON}/files/chat:/work`], [`${ROOT}/scratch/${"a".repeat(32)}/..:/work`], [`${ROOT}:/work`]]) {
    assert.match(checkSandboxCreate(way, NAME, body({ binds })), /one directory of its own/, binds.join(" "));
  }
  const keyed = body();
  keyed.Env.push(`VERA_LEASE_TOKEN=jt_${"a".repeat(64)}`);
  assert.match(checkSandboxCreate(way, NAME, keyed), /no key/);
  const online = sandboxCreateBody({ image: IMAGE, runtime: "shell", code: "true", binds: [own], caps: capsOf(JOBS) });
  assert.notEqual(checkSandboxCreate(way, NAME, online), null);
});

test("a project's check is given its own directory and at most the registries' socket: nothing of a person's, and no key", () => {
  const sockets = "/srv/vera/run/sockets/sandbox";
  const withEgress = sandboxPolicyFromTenant(tenant(), { image: IMAGE, workspaceRoot: ROOT, egressRoot: sockets });
  const own = `${ROOT}/scratch/${"0".repeat(32)}:/work`;
  const registries = `${sockets}/r-${"b".repeat(12)}:/run/vera/egress:ro`;
  const body = (extra) => sandboxCreateBody({ image: IMAGE, runtime: "shell", code: "true", binds: [own, registries], caps: capsOf(JOBS), check: true, ...extra });
  const why = (mutate, from = withEgress) => {
    const made = body();
    mutate(made);
    return checkSandboxCreate(from, NAME, made);
  };
  assert.equal(checkSandboxCreate(withEgress, NAME, body()), null);
  assert.equal(checkSandboxCreate(withEgress, NAME, body({ binds: [own] })), null, "with no egress service it has no way out");
  const [folder, home] = sandboxBinds(ROOT, PERSON, "chat");
  for (const extra of [home, folder, `${sockets}/u-${PERSON}:/run/vera/egress:ro`, registries.replace(/:ro$/, ""), `${sockets}/r-short:/run/vera/egress:ro`, `${sockets}:/run/vera/egress:ro`]) {
    assert.match(why((b) => (b.HostConfig.Binds = [own, extra])), /one directory of its own/, extra);
  }
  assert.match(why((b) => (b.HostConfig.Binds = [own, registries, home])), /one directory of its own/);
  assert.match(why((b) => (b.HostConfig.Binds = [folder, registries])), /one directory of its own/);
  assert.match(why((b) => b.Env.push(`VERA_LEASE_TOKEN=jt_${"a".repeat(64)}`)), /no key/);
  assert.match(why((b) => (b.HostConfig.NetworkMode = "host")), /no network/);
  assert.match(why((b) => (b.Labels["com.vera.sandbox.offline"] = "true")), /one label/);
  assert.match(why(() => {}, policy), /one directory of its own/, "a guard with no egress root allows no socket");
  // A person's own run is never given the registries' socket in place of its person's.
  const run = sandboxCreateBody({ image: IMAGE, runtime: "shell", code: "true", binds: [...sandboxBinds(ROOT, PERSON, "chat"), registries], caps: capsOf(JOBS) });
  assert.match(checkSandboxCreate(withEgress, NAME, run), /egress socket directory/);
});

// --- desktops: the other shape the workspace service may create ------------------------------------------------------------------------------------------------------------------------

const DESKTOP_IMAGE = "vera-desktop:test";
const ID = "c".repeat(32);
const OTHER = "65f0a1b2c3d4e5f6a7b8c9d1";
const withDesktops = (settings = {}, options = {}) =>
  sandboxPolicyFromTenant({ id: "vera", workspace: { jobs: JOBS }, features: { desktop: true }, desktop: { memoryMb: 1536 }, ...settings }, { image: IMAGE, desktopImage: DESKTOP_IMAGE, workspaceRoot: ROOT, egressRoot: SOCKETS, ...options });
const desktopPolicy = withDesktops();
const desktopBody = (extra = {}) => desktopCreateBody({ image: DESKTOP_IMAGE, tenant: "vera", person: PERSON, voice: "chat", id: ID, hostRoot: ROOT, token: "d".repeat(64), memory: 1536 * 1024 ** 2, ...extra });
const DESKTOP = desktopName({ tenant: "vera", person: PERSON, voice: "chat", id: ID });
const createOf = (policyUsed, name, body) => decide(policyUsed, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams({ name }), body });
const refusedDesktop = (mutate, name = DESKTOP) => {
  const body = clone(desktopBody());
  mutate(body);
  const verdict = createOf(desktopPolicy, name, body);
  assert.equal(verdict.allow, false, "the guard allowed a desktop it must refuse");
  return verdict.reason;
};

test("the desktop the service builds is allowed, also with less memory than the tenant gives, and nothing of the host is writable in it", () => {
  assert.deepEqual(createOf(desktopPolicy, DESKTOP, desktopBody()), { allow: true });
  assert.deepEqual(desktopBody().HostConfig.Binds, [`${ROOT}/desktops/u-${PERSON}/chat/${ID}:/run/desktop:ro`]);
  assert.deepEqual(createOf(desktopPolicy, DESKTOP, desktopBody({ memory: 1024 ** 3 })), { allow: true });
  assert.equal(desktopBody().HostConfig.NetworkMode, "none");
});

test("with the feature off, no desktop image, or the sandbox image for one, no desktop is made or started; this tenant's leftovers may still be listed, inspected and removed", () => {
  const list = (label) => ({ method: "GET", path: "/v1.54/containers/json", query: new URLSearchParams({ filters: JSON.stringify({ label }) }) });
  for (const off of [withDesktops({ features: {} }), withDesktops({}, { desktopImage: "" }), withDesktops({}, { desktopImage: IMAGE }), policy]) {
    assert.equal(createOf(off, DESKTOP, desktopBody()).allow, false);
    for (const [method, verb] of [["POST", "/start"], ["GET", "/logs"]]) assert.equal(decide(off, { method, path: `/v1.54/containers/${DESKTOP}${verb}` }).allow, false, verb);
    for (const [method, verb] of [["GET", "/json"], ["DELETE", ""]]) assert.equal(decide(off, { method, path: `/v1.54/containers/${DESKTOP}${verb}` }).allow, true, `${method} ${verb}`);
    assert.equal(decide(off, list(["com.vera.desktop=true", "com.vera.desktop.tenant=vera"])).allow, true);
    assert.equal(decide(off, list(["com.vera.desktop=true", "com.vera.desktop.tenant=other"])).allow, false);
  }
});

test("a desktop is exactly the confined shape: image, user, no network, no capability, no command of its own, the tenant's caps", () => {
  assert.match(refusedDesktop((b) => (b.Image = IMAGE)), /desktop image/);
  assert.match(refusedDesktop((b) => (b.Image = "alpine")), /desktop image/);
  assert.match(refusedDesktop((b) => (b.User = "0:0")), /1000:1000/);
  assert.match(refusedDesktop((b) => (b.Cmd = ["sh"])), /not one a desktop sends/);
  assert.match(refusedDesktop((b) => (b.Entrypoint = ["sh"])), /not one a desktop sends/);
  assert.match(refusedDesktop((b) => (b.NetworkingConfig = {})), /not one a desktop sends/);
  assert.match(refusedDesktop((b) => (b.HostConfig.NetworkMode = "bridge")), /NetworkMode/);
  assert.match(refusedDesktop((b) => (b.HostConfig.NetworkMode = "host")), /NetworkMode/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Privileged = true)), /privileged/);
  assert.match(refusedDesktop((b) => (b.HostConfig.CapAdd = ["SYS_ADMIN"])), /refused/);
  assert.match(refusedDesktop((b) => (b.HostConfig.CapDrop = [])), /CapDrop/);
  assert.match(refusedDesktop((b) => (b.HostConfig.SecurityOpt = ["no-new-privileges:true", "seccomp=unconfined"])), /SecurityOpt/);
  assert.match(refusedDesktop((b) => (b.HostConfig.ReadonlyRootfs = false)), /ReadonlyRootfs/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Init = false)), /Init/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Tmpfs = { "/tmp": "rw,size=8g" })), /Tmpfs/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Tmpfs["/data/documents"] = "rw")), /Tmpfs/);
  assert.match(refusedDesktop((b) => delete b.HostConfig.Tmpfs["/data/documents"]), /Tmpfs/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Ulimits = [])), /Ulimits/);
  assert.match(refusedDesktop((b) => (b.HostConfig.LogConfig.Config["max-size"] = "1g")), /LogConfig/);
  assert.match(refusedDesktop((b) => (b.HostConfig.PortBindings = { "8932/tcp": [{ HostPort: "8932" }] })), /refused/);
  assert.match(refusedDesktop((b) => (b.HostConfig.Mounts = [])), /refused/);
  assert.match(refusedDesktop((b) => ((b.HostConfig.Memory += 1), (b.HostConfig.MemorySwap += 1))), /memory limit/);
  assert.match(refusedDesktop((b) => (b.HostConfig.MemorySwap = b.HostConfig.Memory * 2)), /no swap/);
  assert.match(refusedDesktop((b) => (b.HostConfig.PidsLimit = 100_000)), /process limit/);
  assert.match(refusedDesktop((b) => (b.HostConfig.NanoCpus = 0)), /CPU limit/);
  assert.match(refusedDesktop((b) => b.Env.push("LD_PRELOAD=/x")), /environment/);
  assert.match(refusedDesktop((b) => (b.Env[0] = "DESKTOP_TOKEN=short")), /environment/);
  assert.match(refusedDesktop((b) => b.Env.push("NODE_OPTIONS=--require=/x")), /environment/);
});

test("the one directory of a desktop is read-only and of ONE person, voice and desktop, which are the ones its labels and its name say", () => {
  const dir = `${ROOT}/desktops/u-${PERSON}/chat/${ID}`;
  const binds = (b) => b.HostConfig.Binds;
  for (const source of [
    `${ROOT}/desktops/u-${OTHER}/chat/${ID}:/run/desktop:ro`,
    `${ROOT}/desktops/u-${PERSON}/studio/${ID}:/run/desktop:ro`,
    `${ROOT}/desktops/u-${PERSON}/chat/${"e".repeat(32)}:/run/desktop:ro`,
    `${ROOT}/desktops/u-${PERSON}:/run/desktop:ro`,
    `${ROOT}/people/u-${PERSON}/files/chat:/run/desktop:ro`,
    `${SOCKETS}/u-${PERSON}:/run/desktop:ro`,
    "/var/run/docker.sock:/run/desktop:ro",
    `${dir}:/run/desktop`,
    `${dir}:/run/desktop:rw`,
    `${dir}:/data/documents:ro`,
  ]) {
    assert.match(refusedDesktop((b) => (binds(b)[0] = source)), /Binds/, source);
  }
  assert.match(refusedDesktop((b) => binds(b).push(`${dir}:/data/documents`)), /Binds/);
  assert.match(refusedDesktop((b) => binds(b).pop()), /Binds/);
  // Another person's labels with their own directories is another desktop's: the name must say the same, and the tenant is this one's only.
  const theirs = desktopBody({ person: OTHER });
  assert.equal(createOf(desktopPolicy, DESKTOP, theirs).allow, false);
  assert.match(refusedDesktop((b) => (b.Labels["com.vera.desktop.tenant"] = "other")), /labelled with this tenant/);
  assert.match(refusedDesktop((b) => (b.Labels["com.vera.sandbox"] = "true")), /labelled with this tenant/);
  assert.match(refusedDesktop((b) => (b.Labels["com.vera.desktop.person"] = "../..")), /labelled with this tenant/);
  assert.equal(createOf(desktopPolicy, desktopName({ tenant: "other", person: PERSON, voice: "chat", id: ID }), desktopBody({ tenant: "other" })).allow, false);
});

test("a file run can use neither the desktop image nor a desktop's directory, and a desktop no voice's folder", () => {
  assert.match(checkSandboxCreate(desktopPolicy, NAME, { ...clone(BODY), Image: DESKTOP_IMAGE }), /sandbox image/);
  const run = clone(BODY);
  run.HostConfig.Binds[0] = `${ROOT}/desktops/u-${PERSON}/chat/${ID}:/work`;
  assert.match(checkSandboxCreate(desktopPolicy, NAME, run), /one voice's folder/);
  assert.equal(createOf(desktopPolicy, NAME, desktopBody()).allow, false, "a desktop under a run's name is judged as a run");
  assert.equal(createOf(desktopPolicy, DESKTOP, BODY).allow, false, "a run under a desktop's name is judged as a desktop");
});

test("on a desktop the service may only look, start and remove, on one its own tenant made", () => {
  const owns = { kind: "container", name: DESKTOP, label: ["com.vera.desktop.tenant", "vera"] };
  for (const [method, verb] of [["GET", "/json"], ["GET", "/logs"], ["POST", "/start"], ["DELETE", ""]]) {
    assert.deepEqual(decide(desktopPolicy, { method, path: `/v1.54/containers/${DESKTOP}${verb}` }), { allow: true, owns }, `${method} ${verb}`);
  }
  for (const [method, verb] of [["POST", "/attach"], ["POST", "/kill"], ["POST", "/exec"], ["GET", "/archive"], ["PUT", "/archive"]]) {
    assert.equal(decide(desktopPolicy, { method, path: `/v1.54/containers/${DESKTOP}${verb}` }).allow, false, `${method} ${verb}`);
  }
  assert.equal(decide(desktopPolicy, { method: "GET", path: `/v1.54/containers/${desktopName({ tenant: "other", person: PERSON, voice: "chat", id: ID })}/json` }).allow, false);
  const list = (label) => decide(desktopPolicy, { method: "GET", path: "/v1.54/containers/json", query: new URLSearchParams({ filters: JSON.stringify({ label }) }) }).allow;
  assert.equal(list(["com.vera.desktop=true", "com.vera.desktop.tenant=vera"]), true);
  assert.equal(list(["com.vera.desktop=true", "com.vera.desktop.tenant=other"]), false);
  assert.equal(list(["com.vera.desktop=true"]), false);
});
