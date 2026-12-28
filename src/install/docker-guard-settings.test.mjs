import { test } from "node:test";
import { POSTGRES_CLIENT_IMAGE, lookDatabaseArgs } from "./backup/outside-db.mjs";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContainerBrowserSchema } from "../browsers/config.mjs";
import { checkProjectCreate, decide, settingsOptionsFromEnv, settingsPolicyFromTenant, serve } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// What the real `docker compose` (the one in the services image, v5.6) and the `docker` CLI sent to a recording proxy in front of a daemon, from the Settings
// container's own `up`, `restart`, `stop`, `rm` and `exec`: the bodies are the CLI's, the environment values are replaced.
const FIXTURE = JSON.parse(readFileSync(join(HERE, "docker-guard.settings.fixture.json"), "utf8"));
const [, , MADE_VOLUME, VOLUME_LIST] = JSON.parse(readFileSync(join(HERE, "docker-guard.fixture.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const fixture = (label) => clone(FIXTURE.find((f) => f.label === label));

const STATE = "/srv/vera/admin/.local/state/vera/vera";
const DOOR_IMAGE = "caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d";
const ENV = {
  DOCKER_GUARD_PROJECT: "vera",
  DOCKER_GUARD_IMAGES: `vera-services:latest,vera-worker:latest,mongo:8.0.20,${DOOR_IMAGE}`,
  DOCKER_GUARD_HEAD_IMAGE: "vera-librechat:proof",
  DOCKER_GUARD_BIND_ROOTS: `/srv/vera/admin:/srv/vera/home:/srv/vera/product:${STATE}/data`,
};
const config = ContainerBrowserSchema.parse({ secretFile: "m", voices: { chat: { port: 9391, egress: ["example.com"] } } });
const tenant = { id: "vera", containerBrowser: config };
const policy = settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV));
// The CLI names a container it did not just create by its id; the guard resolves the id to a name at the daemon before it judges, so a policy under test is given the names.
const knowIds = (p) => {
  for (const item of FIXTURE) {
    const id = new URL(item.url, "http://docker").pathname.match(/^\/v[\d.]+\/containers\/([0-9a-f]{64})(?:\/|$)/)?.[1];
    if (id) p.ids.set(id, "vera-pages");
  }
  return p;
};
knowIds(policy);

const judge = (item, p = policy) => {
  const url = new URL(item.url, "http://docker");
  return decide(p, { method: item.method, path: url.pathname, query: url.searchParams, body: item.body });
};
const created = (label, mutate) => {
  const item = fixture(label);
  mutate?.(item.body);
  return judge(item);
};
const refusal = (verdict) => {
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  return verdict.reason;
};

test("every call the compose CLI made for an up, a recreate, a restart, a stop, a remove and an exec is allowed, exactly as it sent it", () => {
  const p = settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV));
  knowIds(p);
  for (const item of FIXTURE) {
    if (item.label === "exec start") p.execs.add(new URL(item.url, "http://docker").pathname.split("/")[3]);
    assert.equal(judge(item, p).allow, true, `${item.label}: ${JSON.stringify(judge(item, p))}`);
  }
});

test("the browser harness's own calls from Settings are the browser policy: the made profile's volume create and list, and the start and stop of its containers", () => {
  assert.equal(judge({ method: MADE_VOLUME.method, url: MADE_VOLUME.url, body: MADE_VOLUME.body }).allow, true);
  assert.equal(judge({ method: VOLUME_LIST.method, url: VOLUME_LIST.url }).allow, true);
  for (const verb of ["start", "stop"]) {
    assert.deepEqual(judge({ method: "POST", url: `/v1.56/containers/vera-browser-vera--shop/${verb}` }), { allow: true, owns: { kind: "container", name: "vera-browser-vera--shop" } });
    assert.deepEqual(judge({ method: "POST", url: `/v1.56/containers/vera-browser-vera--shop--egress/${verb}` }), { allow: true, owns: { kind: "container", name: "vera-browser-vera--shop--egress" } });
  }
});

test("removing a made profile: its containers, network and both volumes are allowed, and only that profile's; a voice's, another tenant's and the project's are not", () => {
  const del = (kind, name) => judge({ method: "DELETE", url: `/v1.56/${kind}/${name}${kind === "containers" ? "?force=1" : ""}` });
  const ours = "vera-browser-vera--shop";
  for (const [kind, name] of [["containers", ours], ["containers", `${ours}--egress`], ["networks", `${ours}--net`], ["volumes", `${ours}--profile`], ["volumes", `${ours}--workspace`]]) {
    assert.equal(del(kind, name).allow, true, `${kind} ${name}`);
  }
  // The tenant file's voice is "chat": the operator's, through every one of its objects.
  const voice = "vera-browser-vera--chat";
  for (const [kind, name] of [["containers", voice], ["containers", `${voice}--egress`], ["networks", `${voice}--net`], ["volumes", `${voice}--profile`], ["volumes", `${voice}--workspace`]]) {
    assert.match(refusal(del(kind, name)), /tenant file names/, `${kind} ${name}`);
  }
  assert.match(refusal(del("volumes", "vera-browser-other--shop--profile")), /not one of this project's|not one of this harness's/);
  // A profile made here that merely starts like the voice's name is its own profile.
  assert.equal(del("volumes", "vera-browser-vera--chatty--profile").allow, true);
});

test("`docker run` of an arbitrary image is refused, whatever else the body says", () => {
  assert.match(refusal(created("create vera-pages", (b) => { b.Image = "alpine"; })), /image "alpine" is not one this install runs/);
  assert.match(refusal(created("create vera-pages", (b) => { b.Image = "attacker/vera-services:latest"; })), /not one this install runs/);
  // `docker run alpine` names no project label and a name of the caller's choosing: it never reaches the daemon's create.
  const run = { method: "POST", url: "/v1.56/containers/create?name=pwn", body: { Image: "alpine", Cmd: ["sh"], HostConfig: { Binds: ["/:/host"] } } };
  assert.match(refusal(judge(run)), /container name "pwn" is not one of this project's/);
  assert.match(refusal(judge({ ...run, url: "/v1.56/containers/create" })), /not one of this project's/);
  // A pull of an image the install does not run is refused too, so a refused create cannot be made to succeed by pulling its image first.
  assert.match(refusal(judge({ method: "POST", url: "/v1.56/images/create?fromImage=alpine&tag=latest" })), /pull: .*not one this install runs/);
  assert.equal(judge({ method: "POST", url: "/v1.56/images/create?fromImage=docker.io%2Flibrary%2Fmongo&tag=8.0.20" }).allow, true);
  // The head's image is the one whose tag a rebuild moves; a digest of another repository is not.
  assert.equal(judge({ method: "POST", url: "/v1.56/images/create?fromImage=vera-librechat&tag=v1-vera.7" }).allow, true);
  assert.match(refusal(judge({ method: "POST", url: "/v1.56/images/create?fromImage=vera-librechat-evil&tag=v1" })), /not one this install runs/);
});

test("an image the compose file pins by tag and digest can be pulled, as the CLI names it, so a part turned on later starts; another digest is not", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const p = settingsPolicyFromTenant(tenant, settingsOptionsFromEnv({ ...ENV, DOCKER_GUARD_IMAGES: `ghcr.io/owner/server:1.2.0@${digest},eceasy/proxy:v1@${digest}` }));
  const pull = (from, tag) => judge({ method: "POST", url: `/v1.56/images/create?fromImage=${encodeURIComponent(from)}&tag=${encodeURIComponent(tag)}` }, p);
  assert.equal(pull("ghcr.io/owner/server", digest).allow, true);
  assert.equal(pull("docker.io/eceasy/proxy", digest).allow, true);
  assert.match(refusal(pull("ghcr.io/owner/server", `sha256:${"b".repeat(64)}`)), /not one this install runs/);
  assert.match(refusal(pull("ghcr.io/owner/other", digest)), /not one this install runs/);
  assert.match(refusal(pull("ghcr.io/owner/server", "latest")), /not one this install runs/);
});

test("a bare container id is judged by the name the daemon gave it: an id nobody resolved is refused, and an id of a container that is not the project's is too", () => {
  const id = "ab".repeat(32);
  const verdict = (p) => judge({ method: "DELETE", url: `/v1.56/containers/${id}?force=1` }, p);
  const fresh = () => settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV));
  assert.match(refusal(verdict(fresh())), /bare id the guard could not resolve/);
  assert.match(refusal(judge({ method: "POST", url: `/v1.56/containers/${id.slice(0, 12)}/stop` }, fresh())), /bare id the guard could not resolve/);
  const browsers = fresh();
  browsers.ids.set(id, "vera-browser-vera--chat");
  assert.match(refusal(verdict(browsers)), /tenant file names/, "the id of a voice's browser is the voice's, whatever it is called by");
  const other = fresh();
  other.ids.set(id, "somebody-elses");
  assert.match(refusal(verdict(other)), /not one of this project's/);
  const ours = fresh();
  ours.ids.set(id, "vera-pages");
  assert.equal(verdict(ours).allow, true);
});

test("at the daemon: the guard asks for the name of a bare id before it judges, and a daemon that cannot say refuses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-id-"));
  const upstream = join(dir, "daemon.sock");
  const id = "cd".repeat(32);
  const names = { [id]: "vera-browser-vera--chat", [`ef${"01".repeat(31)}`]: "vera-pages" };
  const seen = [];
  const daemon = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const key = req.url.match(/^\/containers\/([^/]+)\/json$/)?.[1];
    if (key) {
      res.writeHead(names[key] ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(names[key] ? { Name: `/${names[key]}`, Config: { Labels: { "com.docker.compose.project": "vera" } } } : { message: "no such container" }));
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy: settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV)), socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const call = (method, path) => new Promise((resolve, reject) => {
    const req = request({ socketPath: guardSocket, method, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  try {
    assert.equal(await call("DELETE", `/v1.56/containers/${id}?force=1`), 403, "a voice's container, by its id");
    assert.equal(await call("DELETE", `/v1.56/containers/${"ef" + "01".repeat(31)}?force=1`), 204, "a project container, by its id");
    assert.equal(await call("DELETE", `/v1.56/containers/${"12".repeat(32)}?force=1`), 403, "an id the daemon does not know");
    assert.ok(seen.includes(`GET /containers/${id}/json`), "the name was asked of the daemon");
    assert.ok(!seen.some((l) => l.startsWith("DELETE") && l.includes(id)), "the voice's container was never deleted");
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("at the daemon: a container may join another's network only when the daemon says the other is this project's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-netns-"));
  const upstream = join(dir, "daemon.sock");
  const ours = "ab".repeat(32);
  const theirs = "cd".repeat(32);
  const projects = { [ours]: "vera", [theirs]: "other" };
  const daemon = createServer((req, res) => {
    const key = req.url.match(/^\/containers\/([^/]+)\/json$/)?.[1];
    res.writeHead(key ? (projects[key] ? 200 : 404) : 201, { "content-type": "application/json" });
    res.end(JSON.stringify(projects[key] ? { Name: `/x-${key.slice(0, 4)}`, Config: { Labels: { "com.docker.compose.project": projects[key] } } } : {}));
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy: settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV)), socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const item = fixture("create vera-pages");
  const create = (id) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ ...item.body, HostConfig: { ...item.body.HostConfig, NetworkMode: `container:${id}` }, NetworkingConfig: undefined });
    const req = request({ socketPath: guardSocket, method: "POST", path: item.url, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(body);
  });
  try {
    assert.equal(await create(ours), 201);
    assert.equal(await create(theirs), 403);
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("at the daemon: the registry login of a pull goes with it, and with no other call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-pull-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const daemon = createServer((req, res) => {
    seen.push([req.url, req.headers["x-registry-auth"]]);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy: settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV)), socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const ask = (method, path) => new Promise((resolve, reject) => {
    request({ socketPath: guardSocket, method, path, headers: { "x-registry-auth": "example-login" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }).on("error", reject).end();
  });
  const pull = "/v1.56/images/create?fromImage=docker.io%2Flibrary%2Fmongo&tag=8.0.20";
  try {
    assert.equal(await ask("POST", pull), 200);
    assert.equal(await ask("GET", "/v1.56/version"), 200);
    assert.deepEqual(seen, [[pull, "example-login"], ["/v1.56/version", undefined]]);
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a container of another project or tenant, or one not named like the install's, is refused", () => {
  assert.match(refusal(created("create vera-pages", (b) => { b.Labels["com.docker.compose.project"] = "other"; })), /not labelled com\.docker\.compose\.project=vera/);
  assert.match(refusal(created("create vera-pages", (b) => { delete b.Labels["com.docker.compose.project"]; })), /not labelled/);
  const item = fixture("create vera-pages");
  assert.match(refusal(judge({ ...item, url: "/v1.56/containers/create?name=other-pages" })), /not one of this project's/);
  assert.match(refusal(judge({ ...item, url: "/v1.56/containers/create?name=vera-pages;rm" })), /not one of this project's/);
  // Another tenant's browser is not this tenant's, as a browser call or as a project one.
  assert.equal(judge({ method: "POST", url: "/v1.56/containers/vera-browser-other--chat/stop" }).allow, true, "named like a project container: the daemon's label read decides");
  assert.match(refusal(judge({ method: "POST", url: "/v1.56/containers/other-thing/stop" })), /not one of this project's/);
  assert.match(refusal(judge({ method: "POST", url: "/v1.56/volumes/create", body: { Name: "vera-browser-other--x--profile", Labels: { "com.docker.compose.project": "vera" } } })), /not one of this project's|not one of this harness's/);
  assert.match(refusal(judge({ method: "DELETE", url: "/v1.56/volumes/postgres_data" })), /not one of this project's/);
  assert.match(refusal(judge({ method: "GET", url: "/v1.56/containers/json" })), /filtered to this project's label/);
  assert.match(refusal(judge({ method: "GET", url: `/v1.56/containers/json?filters=${encodeURIComponent('{"label":["com.docker.compose.project=other"]}')}` })), /filtered to this project's label/);
});

// 2026-12-17 (LOR-1403): a render from Settings made compose 5.6 recreate the door, and the guard refused the create with "capability CAP_NET_BIND_SERVICE is refused": the daemon spells
// the capability with the prefix, and the rule knew only the short name. The door's own create is allowed as it is sent, and nothing wider than its capability is.
test("the door's recreate is allowed with the capability spelled as the daemon spells it, and no other capability, image or name comes with it", () => {
  const label = "create cebc77d7eaeb_vera-head-switch (a recreate of the door: compose 5.6 sends the capability as the daemon spells it)";
  assert.equal(created(label).allow, true);
  assert.equal(created(label, (b) => { b.HostConfig.CapAdd = ["NET_BIND_SERVICE"]; }).allow, true, "compose 5.1's short spelling");
  assert.match(refusal(created(label, (b) => { b.HostConfig.CapAdd = ["CAP_NET_BIND_SERVICE", "CAP_SYS_ADMIN"]; })), /capability CAP_SYS_ADMIN/);
  assert.match(refusal(created(label, (b) => { b.HostConfig.CapAdd = ["CAP_NET_RAW"]; })), /capability CAP_NET_RAW/);
  assert.match(refusal(created(label, (b) => { b.Image = "caddy:2.10-alpine"; })), /image .* is not one this install runs/);
  assert.match(refusal(created(label, (b) => { b.Image = "alpine:3"; })), /image .* is not one this install runs/);
  assert.match(refusal(created(label, (b) => { b.HostConfig.Privileged = true; })), /privileged/);
  assert.match(refusal(created(label, (b) => { b.HostConfig.Binds = ["/etc:/etc/caddy:ro"]; })), /outside the install's own directories/);
});

test("a project container cannot be given privilege, a host namespace, a device, a host path outside the install's or the daemon's socket", () => {
  const bad = (mutate, label = "create vera-pages") => refusal(created(label, mutate));
  assert.match(bad((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(bad((b) => { b.HostConfig.PidMode = "host"; }), /pid mode/);
  assert.match(bad((b) => { b.HostConfig.IpcMode = "host"; }), /ipc mode/);
  assert.match(bad((b) => { b.HostConfig.UsernsMode = "host"; }), /refused/);
  assert.match(bad((b) => { b.HostConfig.UTSMode = "host"; }), /refused/);
  assert.match(bad((b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }), /capability SYS_ADMIN/);
  assert.match(bad((b) => { b.HostConfig.SecurityOpt = ["seccomp=unconfined"]; }), /security option/);
  assert.match(bad((b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda", CgroupPermissions: "rwm" }]; }), /refused/);
  assert.match(bad((b) => { b.HostConfig.Sysctls = { "net.ipv4.ip_forward": "1" }; }), /refused/);
  assert.match(bad((b) => { b.HostConfig.Runtime = "nvidia"; }), /refused/);
  assert.match(bad((b) => { b.HostConfig.NetworkMode = "container:abc"; }), /network/);
  assert.match(bad((b) => { b.HostConfig.Binds = ["/:/host"]; }), /outside the install's own directories/);
  assert.match(bad((b) => { b.HostConfig.Binds = ["/etc:/etc:ro"]; }), /outside/);
  assert.match(bad((b) => { b.HostConfig.Binds = ["/srv/vera/admin/../../etc:/x"]; }), /clean absolute path/);
  assert.match(bad((b) => { b.HostConfig.Binds = ["/srv/vera/adminX:/x"]; }), /outside/, "a sibling that shares a prefix");
  assert.match(bad((b) => { b.HostConfig.Binds = ["/var/run/docker.sock:/var/run/docker.sock"]; }), /daemon's socket is mounted by the guards and by no other/);
  assert.match(bad((b) => { b.HostConfig.Binds = ["browser-profile-volume:/x"]; }), /not one of this project's/);
  assert.match(bad((b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: "/", Target: "/h" }]; }), /outside/);
  assert.match(bad((b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: "/var/run/docker.sock", Target: "/s" }]; }), /daemon's socket/);
  assert.match(bad((b) => { b.HostConfig.Mounts = [{ Type: "volume", Source: "vera_x", Target: "/v", VolumeOptions: { DriverConfig: { Name: "local", Options: { device: "/", o: "bind" } } } }]; }), /volume driver option/);
  assert.match(bad((b) => { b.HostConfig.Mounts = [{ Type: "npipe", Source: "x", Target: "/n" }]; }), /mount type/);
  assert.match(bad((b) => { b.Entrypoint = ["sh"]; b.Image = "x"; }), /not one this install runs/);
  assert.match(bad((b) => { b.capdrop = []; }), /not one compose sets/);
});

test("only a guard container may hold the daemon's socket, and only to run the guard", () => {
  assert.equal(created("create vera-docker-guard").allow, true, "the recorded guard create, which mounts the socket");
  assert.match(refusal(created("create vera-docker-guard", (b) => { b.Cmd = ["sh", "-c", "docker run -v /:/host alpine"]; })), /runs the guard and nothing else/);
  assert.match(refusal(created("create vera-docker-guard", (b) => { b.Entrypoint = ["sh"]; })), /runs the guard and nothing else/);
  // The same body under another name is not a guard.
  const item = fixture("create vera-docker-guard");
  assert.match(refusal(judge({ ...item, url: "/v1.56/containers/create?name=vera-pages" })), /daemon's socket is mounted by the guards/);
  // The installation's check has a guard of its own: the project may recreate it, with the socket, as the guard's own command.
  assert.equal(judge({ ...item, url: "/v1.56/containers/create?name=vera-docker-guard-monitor" }).allow, true);
  // The settings guard itself is the installer's: it is not recreated, stopped or removed by the service it confines.
  assert.match(refusal(judge({ ...item, url: "/v1.56/containers/create?name=vera-docker-guard-settings" })), /recreated by the installer/);
  assert.match(refusal(judge({ ...item, url: "/v1.56/containers/create?name=0123456789ab_vera-docker-guard-settings" })), /recreated by the installer/);
});

test("an exec is only on a project container, never privileged, and its start is only for an exec the guard saw made", () => {
  const exec = fixture("exec create");
  assert.deepEqual(judge(exec).allow, true);
  const privileged = clone(exec);
  privileged.body.Privileged = true;
  assert.match(refusal(judge(privileged)), /exec: field Privileged must be empty/);
  const stray = clone(exec);
  stray.body.Binds = ["/:/h"];
  assert.match(refusal(judge(stray)), /exec: field Binds is not/);
  const start = fixture("exec start");
  const id = new URL(start.url, "http://docker").pathname.split("/")[3];
  assert.match(refusal(judge(start, knowIds(settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV))))), /did not see created/);
  const p = settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV));
  p.execs.add(id);
  assert.equal(judge(start, p).allow, true);
  assert.match(refusal(judge({ ...start, body: { Detach: false, Tty: false, Cmd: ["id"] } }, p)), /exec start/);
});

test("an exec's start is an upgraded request with a body: the guard reads the body from the request, joins the sockets, and refuses a start it did not see made", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const upgraded = new Set();
  const daemon = createServer();
  const heads = [];
  daemon.on("upgrade", (req, sock, head) => {
    upgraded.add(sock);
    heads.push(String(head));
    seen.push(`${req.method} ${req.url}`);
    sock.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    sock.on("data", (d) => sock.write(`echo:${d}`));
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const p = settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV));
  const known = "a".repeat(64);
  p.execs.add(known);
  // The wait for a body is shortened so the test does not wait the default ten seconds.
  const guard = serve({ policy: p, socket: guardSocket, upstream, log: () => {}, bodyTimeoutMs: 300 });
  await new Promise((r) => guard.once("listening", r));
  const body = JSON.stringify({ Detach: false, Tty: false });
  const headers = (id, length) => `POST /v1.56/exec/${id}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${length}\r\n\r\n`;
  // What the client sees until the guard answers 403, the daemon's echo shows, or the connection ends; the 2.5 s is only a bound for a hang. The docker CLI writes the headers and
  // the body together and then waits for the 101; `split` sends them apart, as a slower client would; `after` is stream input that follows the body in the same write; the stream
  // is probed with "ping" once the 101 is read.
  const start = (id, { split = false, payload = body, after = "" } = {}) => new Promise((resolve) => {
    const sock = connect(guardSocket);
    let got = "";
    let pinged = after !== "";
    sock.on("data", (d) => {
      got += d;
      if (got.includes("101") && !pinged) { pinged = true; sock.write("ping"); }
      if (got.includes("echo:") || got.includes("403")) { sock.destroy(); resolve(got); }
    });
    sock.on("close", () => resolve(got));
    if (split) sock.write(headers(id, payload.length), () => setImmediate(() => sock.write(payload)));
    else sock.write(headers(id, payload.length) + payload + after);
    setTimeout(() => { sock.destroy(); resolve(got); }, 2500).unref();
  });
  try {
    for (const split of [false, true]) {
      const good = await start(known, { split });
      assert.match(good, /101 UPGRADED/, `split=${split}: the daemon was never asked, the start hung`);
      assert.match(good, /echo:ping/);
    }
    assert.match(await start("b".repeat(64)), /403/);
    assert.match(await start(known, { payload: "{\"Detach\":false,\"Tty\":false,\"Cmd\":[\"id\"]}" }), /403/);
    assert.match(await start(known, { payload: "not json" }), /403/);
    // The most a body may carry is 1 KiB, and one byte over is refused before the daemon is asked.
    assert.match(await start(known, { payload: `{${" ".repeat(1023)}}` }), /403/);
    assert.equal(seen.length, 2);
    // Bytes that follow the body in the same write are the stream's input and nothing else: they reach the daemon after its 101, never as part of a request.
    const extra = await start(known, { after: "ping" });
    assert.match(extra, /101 UPGRADED/);
    assert.match(extra, /echo:ping/);
    assert.deepEqual(heads, ["", "", ""]);
    // A client that sends upgrade headers and then stalls in the middle of its body is refused and dropped, and one that hangs up mid-body is forgotten; the guard goes on serving.
    const stalled = await new Promise((resolve) => {
      const sock = connect(guardSocket);
      let got = "";
      sock.on("data", (d) => { got += d; });
      sock.on("error", () => {});
      sock.on("close", () => resolve(got));
      sock.write(headers(known, 100) + "{}");
      setTimeout(() => { sock.destroy(); resolve("hung"); }, 2500).unref();
    });
    assert.match(stalled, /403/, "a stalled body was not refused");
    await new Promise((resolve) => { const sock = connect(guardSocket); sock.on("error", () => {}); sock.write(headers(known, 100) + "{}", () => { sock.destroy(); resolve(); }); });
    assert.match(await start(known), /echo:ping/, "the guard stopped serving after a client stalled on its body");
    assert.equal(seen.length, 4);
    assert.ok(seen.every((line) => line === `POST /v1.56/exec/${known}/start`));
  } finally {
    guard.closeAllConnections(); guard.close(); daemon.closeAllConnections(); for (const s of upgraded) s.destroy(); daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project network and volume are the project's: a name, a label, the bridge driver, no driver options", () => {
  const network = fixture("network create");
  const net = (mutate) => { const n = clone(network); mutate(n.body); return judge(n); };
  assert.match(refusal(net((b) => { b.Name = "bridge"; })), /not one of this project's/);
  assert.match(refusal(net((b) => { b.Labels = {}; })), /not labelled/);
  assert.match(refusal(net((b) => { b.Driver = "host"; })), /bridge/);
  assert.match(refusal(net((b) => { b.Options = { "com.docker.network.bridge.name": "docker0" }; })), /field Options must be empty/);
  const volume = fixture("volume create");
  const vol = (mutate) => { const v = clone(volume); mutate(v.body); return judge(v); };
  assert.match(refusal(vol((b) => { b.Name = "other_data"; })), /not one of this project's/);
  assert.match(refusal(vol((b) => { b.Labels = {}; })), /not labelled/);
  assert.match(refusal(vol((b) => { b.DriverOpts = { type: "none", o: "bind", device: "/" }; })), /DriverOpts must be empty/);
  assert.match(refusal(vol((b) => { b.Driver = "nfs"; })), /local volume driver/);
  assert.match(refusal(judge({ method: "POST", url: "/v1.56/networks/vera_default/connect", body: { Container: "x", Stray: 1 } })), /network connect/);
});

test("the rest of the API is not a call Settings makes: build, swarm, plugins, exec of a foreign container, prune, events of everything", () => {
  for (const [method, path] of [["POST", "/v1.56/build"], ["GET", "/v1.56/secrets"], ["POST", "/v1.56/containers/prune"], ["POST", "/v1.56/volumes/prune"], ["POST", "/v1.56/images/load"], ["GET", "/v1.56/images/json"], ["POST", "/v1.56/commit"], ["POST", "/v1.56/plugins/pull"], ["GET", "/v1.56/events"], ["POST", "/v1.56/containers/abc/attach"], ["POST", "/v1.56/containers/abc/update"], ["POST", "/v1.56/containers/abc/pause"]]) {
    assert.equal(judge({ method, url: path }).allow, false, `${method} ${path}`);
  }
});

test("the policy is built from the guard's environment and refuses a project name it cannot trust", () => {
  assert.deepEqual(settingsOptionsFromEnv(ENV).imageRepos, ["vera-librechat"]);
  assert.throws(() => settingsPolicyFromTenant(tenant, { project: "Bad Name" }), /not a compose project name/);
  assert.equal(checkProjectCreate(policy, "vera-x", null), "the create body is not an object");
  assert.deepEqual(policy.project.roots, ["/srv/vera/admin", "/srv/vera/home", "/srv/vera/product", `${STATE}/data`]);
});

test("at the daemon: a verb on a container that is not the project's, or is the settings guard, is refused before it is sent; what is allowed is logged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const labels = { "vera-pages": "vera", "vera-other": "other-project", "vera-docker-guard-settings": "vera" };
  const daemon = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const m = req.url.match(/^\/containers\/([^/]+)\/json$/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      res.writeHead(labels[key] ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(labels[key] ? { Name: `/${key}`, Config: { Labels: { "com.docker.compose.project": labels[key] } } } : { message: "no such container" }));
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const logs = [];
  const guard = serve({ policy: settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(ENV)), socket: guardSocket, upstream, log: (l) => logs.push(l) });
  await new Promise((r) => guard.once("listening", r));
  const call = (method, path) => new Promise((resolve, reject) => {
    const req = request({ socketPath: guardSocket, method, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  try {
    assert.equal(await call("POST", "/v1.56/containers/vera-pages/restart"), 204);
    assert.ok(logs.some((l) => /allowed POST \/v1\.56\/containers\/vera-pages\/restart/.test(l)));
    const before = seen.length;
    assert.equal(await call("POST", "/v1.56/containers/vera-other/restart"), 403, "another project's container");
    assert.equal(await call("POST", "/v1.56/containers/vera-docker-guard-settings/stop"), 403, "the settings guard itself");
    assert.ok(logs.some((l) => /vera-docker-guard-settings is the guard this service is confined by/.test(l)));
    assert.equal(await call("DELETE", "/v1.56/containers/vera-docker-guard-settings?force=1"), 403);
    assert.deepEqual(seen.slice(before), ["GET /containers/vera-other/json", "GET /containers/vera-docker-guard-settings/json", "GET /containers/vera-docker-guard-settings/json"], "only the label reads reached the daemon");
    assert.ok(logs.some((l) => /refused POST .*vera-other\/restart: container vera-other was not made by this harness/.test(l)));
    assert.equal(await call("POST", "/v1.56/containers/create?name=pwn"), 403);
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// LOR-1405: a Settings apply restarts the head behind the door the way an update replaces it (`src/cli/lib/head-roll.mjs`), so this policy has to let the service start the
// next head (`api-next`, container `vera-librechat-next`, from the head's own image) and run the two commands the roll execs: the door's reload and the head's end of its streams.
test("the next head's create and the two execs of a head roll are allowed, and the next head is no way around the image and privilege rules", () => {
  const nextCreate = fixture("create vera-librechat-next (the head beside the head: derived from the create of `api`, for what compose.yml changes in `api-next`: name, service label, port, scheduler off)");
  assert.equal(judge(nextCreate).allow, true, JSON.stringify(judge(nextCreate)));
  const next = (mutate) => {
    const item = clone(nextCreate);
    mutate(item.body);
    return judge(item);
  };
  assert.match(refusal(next((b) => { b.Image = "vera-librechat-evil:1"; })), /not one this install runs/);
  assert.match(refusal(next((b) => { b.HostConfig.Privileged = true; })), /privileged/);
  assert.match(refusal(next((b) => { b.HostConfig.Binds.push("/etc:/host:ro"); })), /outside the install's own directories/);
  for (const container of ["vera-head-switch", "vera-librechat", "vera-librechat-next"]) {
    for (const label of ["exec create: the door reloads its configuration (docker exec, no stdin)", "exec create: a head is asked to end its subscription streams (docker exec, no stdin)"]) {
      const item = fixture(label);
      item.url = `/v1.56/containers/${container}/exec`;
      const verdict = judge(item);
      assert.equal(verdict.allow, true, `${container}: ${JSON.stringify(verdict)}`);
      assert.equal(verdict.execFor, container);
    }
  }
});

// LOR-1718: a head whose environment changed is made again by `up -d --no-deps --force-recreate api` behind the next head. Compose creates it under a temporary name and renames it.
test("the head's recreate under compose's temporary name is allowed, and holds to the same image and privilege rules", () => {
  const create = fixture("create vera-librechat");
  create.url = create.url.replace("name=vera-librechat", "name=e597d02787d3_vera-librechat");
  assert.equal(judge(create).allow, true, JSON.stringify(judge(create)));
  create.body.HostConfig.Privileged = true;
  assert.match(refusal(judge(create)), /privileged/);
});

// What `docker compose up --dry-run -d --no-deps api` asks the daemon, recorded through a logging socket from Compose 5.1.4 and 5.6.0 (the services image): reads only.
test("the calls of the dry run that asks whether the head would be recreated are allowed, on both Compose versions", () => {
  const project = encodeURIComponent(`{"label":{"com.docker.compose.project=vera":true}}`);
  const listed = encodeURIComponent(`{"label":{"com.docker.compose.config-hash":true,"com.docker.compose.project=vera":true}}`);
  const containers = `/v1.54/containers/json?all=1&filters=${listed}`;
  const calls = {
    "5.1.4": ["/_ping", "/v1.54/images/vera-librechat:proof/json", containers, "/v1.54/containers/vera-librechat/json"],
    "5.6.0": ["/_ping", "/v1.54/images/vera-librechat:proof/json?manifests=1", containers, `/v1.54/networks?filters=${project}`, `/v1.54/volumes?filters=${project}`, "/v1.54/containers/vera-librechat/json"],
  };
  for (const [version, urls] of Object.entries(calls)) {
    for (const url of urls) {
      const method = url === "/_ping" ? "HEAD" : "GET";
      const verdict = judge({ method, url });
      assert.equal(verdict.allow, true, `${version}: ${method} ${url} ${JSON.stringify(verdict)}`);
    }
  }
});

test("the doctor's look at an outside memory database, run from Settings, is a container the guard admits: named, of the pinned client, on Hindsight's bridge", () => {
  const args = lookDatabaseArgs({ name: "vera-memory-check-0123456789ab", project: "vera" });
  const after = (flag) => args[args.indexOf(flag) + 1];
  const at = args.indexOf(POSTGRES_CLIENT_IMAGE);
  const body = {
    Image: POSTGRES_CLIENT_IMAGE, Entrypoint: [after("--entrypoint")], Cmd: args.slice(at + 1), User: after("--user"), Env: ["PGHOST=db.example.test"],
    Labels: Object.fromEntries([after("--label").split("=")]), HostConfig: { NetworkMode: after("--network"), CapDrop: [after("--cap-drop")], SecurityOpt: [after("--security-opt")] },
  };
  const policy = () => settingsPolicyFromTenant(tenant, settingsOptionsFromEnv({ ...ENV, DOCKER_GUARD_IMAGES: `${ENV.DOCKER_GUARD_IMAGES},${POSTGRES_CLIENT_IMAGE}` }));
  const create = (name) => judge({ method: "POST", url: `/v1.56/containers/create${name ? `?name=${name}` : ""}`, body }, policy());
  assert.ok(args.includes("-d") && !args.includes("--rm"));
  assert.equal(create(after("--name")).allow, true, JSON.stringify(create(after("--name"))));
  assert.equal(create(null).allow, false, "an unnamed one is nobody's");
});
