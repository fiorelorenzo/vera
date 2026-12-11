// LOR-1007: what the jobs guard lets the workspace service create. The create body is the one the real docker CLI sent for `docker run --rm --network none --read-only --tmpfs ...
// -v <person>:/work:ro -v <job>/out:/out -v <job>/job:/job:ro ... python3 /job/main.py` (captured against a stand-in daemon, docker 29.5.3, API 1.54).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JOB_CAPS, checkJobCreate, decide, jobsPolicyFromTenant } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const [FIXTURE] = JSON.parse(readFileSync(join(HERE, "docker-guard.jobs.fixture.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const ROOT = "/srv/assistant/home/.local/state/assistant/assistant";
const policy = jobsPolicyFromTenant({ id: "assistant" }, { image: "assistant-job:dev", workspacesRoot: `${ROOT}/workspaces`, jobsRoot: `${ROOT}/jobs` });
const NAME = "assistant-job-assistant--0a1b2c3d4e5f";
const PERSON = "65f0a1b2c3d4e5f6a7b8c9d0";
const refused = (mutate, name = NAME) => {
  const body = clone(FIXTURE.body);
  mutate(body);
  const why = checkJobCreate(policy, name, body);
  assert.notEqual(why, null, "the guard allowed a body it must refuse");
  return why;
};

test("the job container exactly as the docker CLI sends it is allowed, through the whole verdict", () => {
  assert.equal(checkJobCreate(policy, NAME, FIXTURE.body), null);
  const verdict = decide(policy, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams({ name: NAME }), body: FIXTURE.body });
  assert.deepEqual(verdict, { allow: true });
  assert.equal(FIXTURE.body.HostConfig.NetworkMode, "none", "the fixture is a job with no network at all");
});

test("a job never gets a network, a stdin, a capability, a device, a port, a host namespace or another security profile", () => {
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "bridge"; }), /no network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "assistant-agents"; }), /no network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "host"; }), /no network/);
  assert.match(refused((b) => { b.NetworkingConfig = { EndpointsConfig: { bridge: {} } }; }), /no network/);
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

test("a job runs the job image as 1000:1000, in a read-only root with one bounded tmpfs, and is removed when it ends", () => {
  assert.match(refused((b) => { b.Image = "alpine"; }), /job image/);
  assert.match(refused((b) => { b.Image = "assistant-worker:dev"; }), /job image/);
  assert.match(refused((b) => { b.User = "0:0"; }), /1000:1000/);
  assert.match(refused((b) => { b.User = ""; }), /1000:1000/);
  assert.match(refused((b) => { b.Entrypoint = ["sh"]; }), /entrypoint/);
  assert.match(refused((b) => { b.HostConfig.ReadonlyRootfs = false; }), /read-only/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/etc": "rw,noexec,nosuid,nodev,size=256m" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,size=256m" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,noexec,nosuid,nodev,size=1g" }; }), /larger/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = {}; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.AutoRemove = false; }), /removed when it ends/);
  assert.match(refused((b) => { b.HostConfig.Init = false; }), /init/);
  assert.match(refused((b) => { b.HostConfig.RestartPolicy = { Name: "always", MaximumRetryCount: 0 }; }), /restart/);
  assert.match(refused((b) => { b.HostConfig.LogConfig = { Type: "syslog", Config: { "syslog-address": "tcp://x" } }; }), /log driver/);
  assert.match(refused((b) => { b.Labels["com.assistant.agent"] = "true"; }), /one label/);
  assert.match(refused((b) => { delete b.Labels["com.assistant.job"]; }), /one label/);
  assert.match(refused((b) => { b.WorkingDir = "/"; }), /\/work/);
});

test("the caps hold whatever the service asks: memory with no swap, CPU, processes", () => {
  assert.match(refused((b) => { b.HostConfig.Memory = JOB_CAPS.memory + 1; b.HostConfig.MemorySwap = b.HostConfig.Memory; }), /memory limit/);
  assert.match(refused((b) => { b.HostConfig.MemorySwap = b.HostConfig.Memory * 2; }), /no swap/);
  assert.match(refused((b) => { b.HostConfig.Memory = 0; b.HostConfig.MemorySwap = 0; }), /memory limit/);
  assert.match(refused((b) => { b.HostConfig.NanoCpus = JOB_CAPS.nanoCpus + 1; }), /CPU limit/);
  assert.match(refused((b) => { b.HostConfig.NanoCpus = 0; }), /CPU limit/);
  assert.match(refused((b) => { b.HostConfig.PidsLimit = 0; }), /process limit/);
  assert.match(refused((b) => { b.HostConfig.PidsLimit = JOB_CAPS.pids + 1; }), /process limit/);
  const ceiling = clone(FIXTURE.body);
  Object.assign(ceiling.HostConfig, { Memory: JOB_CAPS.memory, MemorySwap: JOB_CAPS.memory, NanoCpus: JOB_CAPS.nanoCpus, PidsLimit: JOB_CAPS.pids });
  assert.equal(checkJobCreate(policy, NAME, ceiling), null, "the ceilings themselves are allowed");
});

test("a job sees one person's files read-only and its own two directories, never another job's, another tenant's or the roots", () => {
  const binds = (b) => b.HostConfig.Binds;
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/assistant/${PERSON}:/work`; }), /read-only/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/assistant:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/other/${PERSON}:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/assistant/${PERSON}/Dati:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/assistant/..:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/workspaces/assistant/.hidden:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[0] = `${ROOT}/jobs/assistant/0a1b2c3d4e5f/out:/work:ro`; }), /one person's directory/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/jobs/assistant/ffffffffffff/out:/out`; }), /this job's own directory/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/jobs/other/0a1b2c3d4e5f/out:/out`; }), /this job's own directory/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/workspaces/assistant/${PERSON}:/out`; }), /this job's own directory/);
  assert.match(refused((b) => { binds(b)[1] = `${ROOT}/jobs/assistant/0a1b2c3d4e5f/out:/out:ro`; }), /read-write/);
  assert.match(refused((b) => { binds(b)[2] = `${ROOT}/jobs/assistant/0a1b2c3d4e5f/job:/job`; }), /read-only/);
  assert.match(refused((b) => { binds(b)[2] = `${ROOT}/jobs/assistant/0a1b2c3d4e5f/job:/job:rw`; }), /read-only/);
  assert.match(refused((b) => { binds(b).push("/var/run/docker.sock:/var/run/docker.sock"); }), /exactly three/);
  assert.match(refused((b) => { binds(b)[2] = `${ROOT}/jobs/assistant/0a1b2c3d4e5f/job:/etc:ro`; }), /once each/);
  assert.match(refused((b) => { binds(b).pop(); }), /exactly three/);
  assert.match(refused((b) => { binds(b)[1] = binds(b)[0]; }), /once each/);
  assert.match(refused((b) => { b.HostConfig.Mounts = [{ Type: "volume", Source: "assistant-agent-logins", Target: "/login" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.VolumesFrom = ["assistant-api"]; }), /refused/);
  assert.match(refused((b) => { b.Volumes = { "/data": {} }; }), /must be empty/);
});

test("a job runs the script the service staged, with the environment names it is allowed and nothing else", () => {
  assert.match(refused((b) => { b.Cmd = ["sh", "-c", "curl x"]; }), /python3 \/job\/main\.py or bash/);
  assert.match(refused((b) => { b.Cmd = ["python3", "-c", "print(1)"]; }), /python3 \/job\/main\.py or bash/);
  assert.match(refused((b) => { b.Cmd = ["python3", "/job/main.sh"]; }), /python3 \/job\/main\.py or bash/);
  assert.match(refused((b) => { b.Cmd = ["python3"]; }), /one program/);
  assert.match(refused((b) => { b.Cmd = ["python3", "/job/main.py", ...Array(16).fill("x")]; }), /one program/);
  assert.match(refused((b) => { b.Cmd = ["python3", "/job/main.py", "x".repeat(4097)]; }), /one program/);
  assert.match(refused((b) => { b.Env.push("LD_PRELOAD=/x"); }), /LD_PRELOAD/);
  assert.match(refused((b) => { b.Env.push("PATH=/tmp"); }), /PATH/);
  assert.match(refused((b) => { b.Env.push("ASSISTANT_TENANT_DIR=/x"); }), /ASSISTANT_TENANT_DIR/);
  assert.match(refused((b) => { b.Env.push("HTTPS_PROXY=http://10.0.0.1:3128"); }), /HTTPS_PROXY/);
  for (const ok of [["python3", "/job/main.py", "Dati/vendite-2026.csv"], ["bash", "/job/main.sh"]]) {
    const body = clone(FIXTURE.body);
    body.Cmd = ok;
    assert.equal(checkJobCreate(policy, NAME, body), null, ok.join(" "));
  }
});

test("a key the daemon reads as another, or one the CLI does not send, is refused", () => {
  assert.match(refused((b) => { b.HostConfig.capdrop = []; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.hostconfig = {}; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.Healthcheck = { Test: ["CMD", "true"] }; }), /must be empty/);
  assert.match(refused((b) => { b.Surprise = true; }), /not spelt/);
});

test("the verdict names only job containers: a name of another harness, a bad id, another image's inspect and the rest of the API are refused", () => {
  const create = (name, body = FIXTURE.body) => decide(policy, { method: "POST", path: "/v1.54/containers/create", query: new URLSearchParams(name === undefined ? {} : { name }), body });
  for (const name of [undefined, "", "assistant-agent-assistant--lor-9-abc123", "assistant-job-other--0a1b2c3d4e5f", "assistant-job-assistant--0A1B2C3D4E5F", "assistant-job-assistant--0a1b2c3d4e5", "assistant-job-assistant--0a1b2c3d4e5f0", "assistant-job-assistant--../x"]) assert.equal(create(name).allow, false, String(name));
  // A body for another job id than the name's: its binds are that job's, not this container's.
  const other = clone(FIXTURE.body);
  assert.equal(create("assistant-job-assistant--ffffffffffff", other).allow, false);
  const at = (method, path) => decide(policy, { method, path });
  assert.equal(at("GET", "/v1.54/images/assistant-job:dev/json").allow, true);
  assert.equal(at("GET", "/v1.54/images/alpine/json").allow, false);
  assert.equal(at("GET", "/_ping").allow, true);
  for (const verb of ["json", "logs", "wait", "attach", "resize", "start", "stop", "kill"]) {
    const method = ["json", "logs"].includes(verb) ? "GET" : "POST";
    assert.equal(at(method, `/v1.54/containers/${NAME}/${verb}`).allow, true, verb);
    assert.equal(at(method, `/v1.54/containers/assistant-agent-assistant--lor-9-abc123/${verb}`).allow, false, `${verb} on an agent's container`);
    assert.equal(at(method, `/v1.54/containers/assistant-browser/${verb}`).allow, false, `${verb} on a browser's container`);
  }
  for (const [method, path] of [["GET", "/v1.54/containers/json"], ["POST", "/v1.54/containers/prune"], ["POST", `/v1.54/containers/${NAME}/exec`], ["GET", `/v1.54/containers/${NAME}/archive`], ["PUT", `/v1.54/containers/${NAME}/archive`], ["POST", `/v1.54/containers/${NAME}/update`], ["POST", "/v1.54/networks/create"], ["POST", "/v1.54/volumes/create"], ["POST", "/v1.54/images/create"], ["POST", "/v1.54/build"]]) assert.equal(at(method, path).allow, false, `${method} ${path}`);
});

test("the two roots cannot hold one another, so an output directory is never inside a person's files", () => {
  const make = (workspacesRoot, jobsRoot) => () => jobsPolicyFromTenant({ id: "assistant" }, { image: "assistant-job:dev", workspacesRoot, jobsRoot });
  assert.throws(make("/srv/state/files", "/srv/state/files/jobs"), /must not hold one another/);
  assert.throws(make("/srv/state/jobs/files", "/srv/state/jobs"), /must not hold one another/);
  assert.throws(make("/srv/state/files", "/srv/state/files/"), /must not hold one another/);
  assert.throws(make("/", "/srv/state/jobs"), /absolute directory/);
  assert.throws(make("srv/state/files", "/srv/state/jobs"), /absolute directory/);
  assert.throws(() => jobsPolicyFromTenant({ id: "assistant" }, { image: "assistant-job:dev" }), /needs ASSISTANT_JOB_IMAGE/);
});
