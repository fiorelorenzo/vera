import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContainerBrowserSchema } from "../browsers/config.mjs";
import { checkCreateBody, decide, foldCollision, foldKey, policyFromTenant, serve } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// What the real `docker` CLI sent, captured against a fake daemon: the two create bodies of `buildRunArgs` and `buildProxyRunArgs`, then the volume
// create of a profile made from Settings and the volume list that finds the made profiles again.
const [BROWSER, SIDECAR, MADE_VOLUME, VOLUME_LIST] = JSON.parse(readFileSync(join(HERE, "docker-guard.fixture.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));

const config = ContainerBrowserSchema.parse({ secretFile: "m", voices: { chat: { port: 9391, egress: ["example.com"] } } });
// The fixture is what the CLI sent for the browser image of the day it was captured; the image the guard holds is the config's, which a bump of Chrome or of chrome-devtools-mcp moves (deploy/pins), so the bodies carry that one.
for (const captured of [BROWSER, SIDECAR]) captured.body.Image = config.image;
const policy = policyFromTenant({ id: "vera", containerBrowser: config });
const NAME = "vera-browser-vera--chat";
const create = (name, body) => decide(policy, { method: "POST", path: "/v1.47/containers/create", query: new URLSearchParams({ name }), body });

test("the confined browser container and its egress sidecar, exactly as the CLI sends them, are allowed", () => {
  assert.equal(BROWSER.url.endsWith(NAME), true);
  assert.deepEqual(create(NAME, BROWSER.body), { allow: true });
  assert.deepEqual(create(`${NAME}--egress`, SIDECAR.body), { allow: true });
});

test("every way of widening the container is refused, naming the reason", () => {
  const refused = (mutate, name = NAME, base = BROWSER.body) => {
    const body = clone(base);
    mutate(body);
    const verdict = create(name, body);
    assert.equal(verdict.allow, false);
    return verdict.reason;
  };
  assert.match(refused((b) => { b.HostConfig.Privileged = true; }), /privileged/);
  assert.match(refused((b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.CapDrop = []; }), /capability/);
  assert.match(refused((b) => { b.HostConfig.SecurityOpt = ["no-new-privileges:true", "seccomp=unconfined"]; }), /no-new-privileges and no other/);
  assert.match(refused((b) => { b.HostConfig.ReadonlyRootfs = false; }), /read-only/);
  assert.match(refused((b) => { b.HostConfig.Binds = ["/:/host"]; }), /named volume/);
  assert.match(refused((b) => { b.HostConfig.Binds = ["/var/run/docker.sock:/data/profile"]; }), /named volume/);
  assert.match(refused((b) => { b.HostConfig.Binds = ["vera-browser-vera--chat--profile:/etc"]; }), /data path/);
  assert.match(refused((b) => { b.HostConfig.Binds = ["other-volume:/data/profile"]; }), /named volume/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "host"; }), /network/);
  assert.match(refused((b) => { b.HostConfig.NetworkMode = "bridge"; }), /network/, "a browser has only its internal network");
  assert.match(refused((b) => { b.HostConfig.PidMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.IpcMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.UsernsMode = "host"; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda", CgroupPermissions: "rwm" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Sysctls = { "net.ipv4.ip_forward": "1" }; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: "/", Target: "/h" }]; }), /refused/);
  assert.match(refused((b) => { b.HostConfig.PortBindings = { "8931/tcp": [{ HostIp: "127.0.0.1", HostPort: "9391" }] }; }), /publishes nothing/);
  assert.match(refused((b) => { b.HostConfig.Tmpfs = { "/etc": "rw" }; }), /tmpfs/);
  assert.match(refused((b) => { b.HostConfig.RestartPolicy = { Name: "always" }; }), /restart/);
  assert.match(refused((b) => { b.HostConfig.Runtime = "nvidia"; }), /runtime/);
  assert.match(refused((b) => { b.HostConfig.Memory = 0; }), /memory/);
  assert.match(refused((b) => { b.HostConfig.PidsLimit = 0; }), /process limit/);
  assert.match(refused((b) => { b.Image = "alpine"; }), /not the browser image/);
  assert.match(refused((b) => { b.User = "root"; }), /user override/);
  assert.match(refused((b) => { b.Entrypoint = ["sh"]; }), /entrypoint/);
  assert.match(refused((b) => { b.Env.push("LD_PRELOAD=/x"); }), /LD_PRELOAD/);
  assert.match(refused((b) => { delete b.Labels["com.vera.browser"]; }), /labelled/);
  assert.match(refused((b) => { b.CgroupParent = "/x"; }), /not spelt as one the browser harness sets|refused/);
});

test("the sidecar may publish the front's port on a tenant browser's loopback port only, and mounts nothing", () => {
  const sidecar = (mutate) => {
    const body = clone(SIDECAR.body);
    mutate(body);
    return create(`${NAME}--egress`, body);
  };
  assert.equal(SIDECAR.body.HostConfig.PortBindings["8931/tcp"][0].HostIp, "127.0.0.1");
  assert.equal(sidecar((b) => { b.HostConfig.PortBindings["8931/tcp"][0].HostIp = "0.0.0.0"; }).allow, false);
  assert.equal(sidecar((b) => { b.HostConfig.PortBindings["8931/tcp"][0].HostPort = "22"; }).allow, false);
  assert.equal(sidecar((b) => { b.HostConfig.PortBindings["22/tcp"] = [{ HostIp: "127.0.0.1", HostPort: "9391" }]; }).allow, false);
  assert.equal(sidecar((b) => { b.HostConfig.Binds = ["vera-browser-vera--chat--profile:/data/profile"]; }).allow, false);
  assert.equal(sidecar((b) => { b.Cmd = ["sh"]; }).allow, false, "the sidecar runs the egress proxy and nothing else");
  assert.equal(sidecar((b) => { b.HostConfig.NetworkMode = "host"; }).allow, false);
});

test("the sidecar's mode is the one word the harness sets, `public`: any other mode is an environment the guard refuses", () => {
  const sidecar = (mode) => {
    const body = clone(SIDECAR.body);
    body.Env = [...body.Env.filter((e) => !e.startsWith("EGRESS_ALLOW=")), mode];
    return create(`${NAME}--egress`, body);
  };
  assert.equal(sidecar("EGRESS_MODE=public").allow, true);
  for (const mode of ["EGRESS_MODE=off", "EGRESS_MODE=public ", "EGRESS_MODE=", "EGRESS_MODE=publicly"]) assert.equal(sidecar(mode).allow, false, mode);
});

test("a browser container may carry BROWSER_HEADED=1 and no other value of it", () => {
  const withEnv = (entry) => {
    const body = clone(BROWSER.body);
    body.Env = [...body.Env, entry];
    return create(NAME, body);
  };
  assert.equal(withEnv("BROWSER_HEADED=1").allow, true);
  for (const entry of ["BROWSER_HEADED=0", "BROWSER_HEADED=", "BROWSER_HEADED=1 ", "BROWSER_HEADED=true", "BROWSER_HEADLESS=1"]) assert.equal(withEnv(entry).allow, false, entry);
});

test("names outside this tenant's prefix are never allowed, for any object or verb", () => {
  for (const [method, path] of [
    ["GET", "/containers/vera-librechat/json"],
    ["POST", "/containers/vera-mongo/stop"],
    ["DELETE", "/containers/other"],
    ["DELETE", "/volumes/vera_librechat-data"],
    ["GET", "/volumes/vera-browser-other--chat--profile"],
    ["DELETE", "/networks/bridge"],
    ["POST", "/networks/bridge/connect"],
  ]) {
    assert.equal(decide(policy, { method, path, body: { Container: "vera-librechat" } }).allow, false, `${method} ${path}`);
  }
  assert.equal(create("vera-librechat", BROWSER.body).allow, false);
  assert.equal(create("vera-browser-vera--chat--x--net", BROWSER.body).allow, false, "a name tail outside the four kinds");
});

test("the calls the harness makes are allowed on its own objects, and nothing else of the API is", () => {
  const ok = (method, path, body) => decide(policy, { method, path, body }).allow;
  assert.equal(ok("GET", "/_ping"), true);
  assert.equal(ok("HEAD", "/_ping"), true);
  assert.equal(ok("GET", "/v1.47/version"), true);
  assert.equal(ok("GET", `/v1.47/images/${config.image}/json`), true);
  assert.equal(ok("GET", "/v1.47/images/alpine/json"), false);
  assert.equal(ok("GET", `/v1.47/containers/${NAME}/json`), true);
  assert.equal(ok("GET", `/v1.47/containers/${NAME}/logs`), true);
  assert.equal(ok("POST", `/v1.47/containers/${NAME}/start`), true);
  assert.equal(ok("POST", `/v1.47/containers/${NAME}/stop`), true);
  assert.equal(ok("POST", `/v1.47/containers/${NAME}/kill`), true, "the CLI forwards a signal with kill");
  assert.equal(ok("DELETE", `/v1.47/containers/${NAME}`), true);
  assert.equal(ok("POST", `/v1.47/containers/${NAME}/exec`), false, "no exec into a browser");
  assert.equal(ok("POST", `/v1.47/containers/${NAME}/attach`), false);
  assert.equal(ok("GET", "/v1.47/containers/json"), false, "no listing of the machine's containers");
  assert.equal(ok("POST", "/v1.47/images/create"), false, "no pulling");
  assert.equal(ok("POST", "/v1.47/build"), false);
  assert.equal(ok("GET", "/v1.47/info"), false);
  assert.equal(ok("POST", "/v1.47/volumes/create", { Name: `${NAME}--profile`, Labels: { "com.vera.browser": "true" } }), true);
  assert.equal(ok("POST", "/v1.47/volumes/create", { Name: `${NAME}--profile`, Labels: {}, }), false);
  assert.equal(ok("POST", "/v1.47/volumes/create", { Name: `${NAME}--profile`, Labels: { "com.vera.browser": "true" }, DriverOpts: { type: "none", o: "bind", device: "/" } }), false, "a volume that is a bind of the host");
  assert.equal(ok("POST", "/v1.47/networks/create", { Name: `${NAME}--net`, Internal: true, Labels: { "com.vera.browser": "true" } }), true);
  assert.equal(ok("POST", "/v1.47/networks/create", { Name: `${NAME}--net`, Internal: false, Labels: { "com.vera.browser": "true" } }), false, "the browser's network has no route out");
  assert.equal(ok("POST", `/v1.47/networks/${NAME}--net/connect`, { Container: `${NAME}--egress` }), true);
  assert.equal(ok("POST", `/v1.47/networks/${NAME}--net/connect`, { Container: "vera-mongo" }), false);
});

const volumeCreate = (body) => decide(policy, { method: "POST", path: "/v1.47/volumes/create", body });
const volumeList = (filters) => decide(policy, { method: "GET", path: "/v1.47/volumes", query: new URLSearchParams(filters === undefined ? {} : { filters: typeof filters === "string" ? filters : JSON.stringify(filters) }) });

test("a profile made from Settings: its volume create and the volume list that finds it, exactly as the CLI sends them, are allowed", () => {
  assert.equal(MADE_VOLUME.body.Labels["com.vera.browser.created"], "true");
  assert.deepEqual(volumeCreate(MADE_VOLUME.body), { allow: true });
  const url = new URL(VOLUME_LIST.url, "http://docker");
  assert.deepEqual(decide(policy, { method: "GET", path: url.pathname, query: url.searchParams }), { allow: true });
  // Its container shape is the confined one, on a port of the range made profiles take: nothing about the run widened.
  const sidecar = clone(SIDECAR.body);
  sidecar.HostConfig.PortBindings["8931/tcp"][0].HostPort = "9650";
  assert.deepEqual(create(`${NAME.replace("--chat", "--shop")}--egress`, sidecar), { allow: true });
});

test("a made profile's volume is refused when its labels are not what the harness writes: a port outside the range or a voice's, another tenant, another profile, a stray label", () => {
  const refused = (mutate, name = MADE_VOLUME.body.Name) => {
    const body = clone(MADE_VOLUME.body);
    body.Name = name;
    mutate(body);
    const verdict = volumeCreate(body);
    assert.equal(verdict.allow, false);
    return verdict.reason;
  };
  assert.match(refused((b) => { b.Labels["com.vera.browser.port"] = "22"; }), /port must be one in the range/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.port"] = "9391"; }), /port must be one in the range/, "a voice's port");
  assert.match(refused((b) => { b.Labels["com.vera.browser.port"] = "99999"; }), /port must be one in the range/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.tenant"] = "other"; }), /tenant other than vera/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.profile"] = "other"; }), /profile other than the one its name carries/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.created"] = "yes"; }), /made label true/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.purpose"] = "two\nlines"; }), /one line/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.egress"] = "public"; }), /not one the browser harness sets/, "a made profile cannot name its own way out");
  assert.match(refused((b) => { b.Labels["com.example.owner"] = "x"; }), /not one the browser harness sets/);
  assert.match(refused(() => {}, "vera-browser-vera--shop--workspace"), /only a profile volume carries the labels of a made profile/);
  assert.match(refused((b) => { b.Labels["com.vera.browser.profile"] = "chat"; }, "vera-browser-vera--chat--profile"), /agent of the tenant file/);
  assert.match(refused((b) => { delete b.Labels["com.vera.browser"]; }), /not labelled com.vera.browser=true/);
});

test("a volume list is only this tenant's own, by label: not every volume, not another tenant's, not by name or anything else", () => {
  const mine = { "com.vera.browser=true": true, "com.vera.browser.tenant=vera": true };
  assert.equal(volumeList({ label: mine }).allow, true);
  assert.equal(volumeList({ label: ["com.vera.browser=true", "com.vera.browser.tenant=vera", "com.vera.browser.created=true"] }).allow, true, "an older client's list form");
  assert.match(volumeList(undefined).reason, /names its filters/, "a bare list shows every volume on the machine");
  assert.match(volumeList({}).reason, /for com.vera.browser=true and this tenant/);
  assert.match(volumeList({ label: { "com.vera.browser=true": true } }).reason, /for com.vera.browser=true and this tenant/);
  assert.match(volumeList({ label: { ...mine, "com.vera.browser.tenant=other": true } }).reason, /own labels and this tenant only/);
  assert.match(volumeList({ label: { "com.vera.browser=true": true, "com.vera.browser.tenant=other": true } }).reason, /own labels and this tenant only/);
  assert.match(volumeList({ label: { ...mine, "backup=true": true } }).reason, /own labels/);
  assert.match(volumeList({ label: mine, name: { "vera": true } }).reason, /label and nothing else/);
  assert.match(volumeList({ label: { ...mine, "com.vera.browser=true": false } }).reason, /not a list of key=value/);
  assert.match(volumeList("not json").reason, /not JSON/);
  assert.equal(decide(policy, { method: "GET", path: "/v1.47/volumes", query: new URLSearchParams({ filters: JSON.stringify({ label: mine }), extra: "1" }) }).allow, false);
  assert.equal(decide(policy, { method: "DELETE", path: "/v1.47/volumes", query: new URLSearchParams({ filters: JSON.stringify({ label: mine }) }) }).allow, false, "no prune");
  assert.equal(decide(policy, { method: "POST", path: "/v1.47/volumes/prune" }).allow, false);
});

test("a made profile's port is only published inside its range, and a range the tenant narrows or moves is the one the guard holds", () => {
  const sidecar = (port, p = policy) => {
    const body = clone(SIDECAR.body);
    body.HostConfig.PortBindings["8931/tcp"][0].HostPort = String(port);
    return decide(p, { method: "POST", path: "/v1.47/containers/create", query: new URLSearchParams({ name: `${NAME}--egress` }), body }).allow;
  };
  assert.equal(sidecar(9600), true);
  assert.equal(sidecar(9699), true);
  assert.equal(sidecar(9700), false);
  assert.equal(sidecar(9599), false);
  const moved = policyFromTenant({ id: "vera", containerBrowser: ContainerBrowserSchema.parse({ secretFile: "m", voices: { chat: { port: 9391 } }, created: { portFrom: 9800, portTo: 9801 } }) });
  assert.equal(sidecar(9800, moved), true);
  assert.equal(sidecar(9600, moved), false);
  assert.equal(sidecar(9391, moved), true, "a voice keeps its own");
});

test("a verb that stops or removes an object is checked against the object's labels at the daemon, and refused for one this harness did not make", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const daemon = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === `/containers/${encodeURIComponent(NAME)}/json`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Config: { Labels: { "com.vera.browser": (globalThis.__labelled ?? "true") } } }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const logs = [];
  const guard = serve({ policy, socket: guardSocket, upstream, log: (l) => logs.push(l) });
  await new Promise((r) => guard.once("listening", r));
  const call = (method, path) => new Promise((resolve, reject) => {
    const req = request({ socketPath: guardSocket, method, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  try {
    globalThis.__labelled = "true";
    assert.equal(await call("POST", `/v1.47/containers/${NAME}/stop`), 204);
    globalThis.__labelled = undefined;
    // Not labelled by this harness: refused before the stop ever reaches the daemon.
    globalThis.__labelled = "false";
    const before = seen.length;
    assert.equal(await call("POST", `/v1.47/containers/${NAME}/stop`), 403);
    assert.deepEqual(seen.slice(before), [`GET /containers/${encodeURIComponent(NAME)}/json`], "only the label read reached the daemon");
    assert.equal(await call("GET", "/v1.47/containers/json"), 403);
    assert.ok(logs.some((l) => /refused POST .*stop: container .* was not made by this harness/.test(l)));
  } finally {
    delete globalThis.__labelled;
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tenant with no browser has nothing to allow Docker calls for", () => {
  assert.throws(() => policyFromTenant({ id: "vera" }), /no containerBrowser block/);
});

test("checkCreateBody refuses a body that is not an object", () => {
  assert.match(checkCreateBody(policy, NAME, null), /not an object/);
  assert.match(checkCreateBody(policy, NAME, []), /not an object/);
});

test("a container the guard saw created may be started and waited on by the id the daemon gave it, and no other id may", () => {
  const id = "96bdf13c31326745f5f18024dce2fdede0c8903da0567938c5c72824fcf9cf6e";
  assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/start` }).allow, false, "an id the guard did not see made");
  policy.ids.set(id, NAME);
  try {
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/start` }).allow, true);
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/wait` }).allow, true);
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${id}/exec` }).allow, false);
    assert.equal(decide(policy, { method: "POST", path: `/v1.56/containers/${"0".repeat(64)}/stop` }).allow, false);
  } finally {
    policy.ids.delete(id);
  }
});

test("an answer that has headers now and a body later reaches the client headers-first (docker run waits for it before it starts the container)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  let finish;
  const daemon = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders();
    finish = () => res.end("{}");
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  try {
    const got = await new Promise((resolve, reject) => {
      const req = request({ socketPath: guardSocket, method: "POST", path: `/v1.56/containers/${NAME}/wait` }, (res) => { resolve(res.statusCode); res.resume(); });
      req.on("error", reject);
      setTimeout(() => reject(new Error("headers were buffered until the body ended")), 3000).unref();
      req.end();
    });
    assert.equal(got, 200);
  } finally {
    finish?.();
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a client that hangs up on a long call after the headers is not a crash of the guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const daemon = createServer((req, res) => { res.writeHead(200); res.flushHeaders(); });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const crashed = [];
  const onCrash = (e) => crashed.push(e);
  process.on("unhandledRejection", onCrash);
  try {
    await new Promise((resolve) => {
      const req = request({ socketPath: guardSocket, method: "POST", path: `/v1.56/containers/${NAME}/wait` }, (res) => { res.destroy(); resolve(); });
      req.on("error", () => resolve());
      req.end();
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(crashed, []);
    assert.equal(await new Promise((resolve) => request({ socketPath: guardSocket, method: "GET", path: "/_ping" }, (res) => { res.resume(); resolve(res.statusCode); }).end()), 200, "still serving");
  } finally {
    process.off("unhandledRejection", onCrash);
    guard.closeAllConnections();
    daemon.closeAllConnections();
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the daemon reads JSON keys case-insensitively, with Unicode folding, and the last duplicate wins ---------------------------------

const KELVIN = "\u212A";
const LONG_S = "\u017F";

test("a lowercase or otherwise differently spelt twin of a checked key is refused, whatever its value (create)", () => {
  const refused = (mutate) => {
    const body = clone(BROWSER.body);
    mutate(body);
    const verdict = create(NAME, body);
    assert.equal(verdict.allow, false);
    return verdict.reason;
  };
  assert.match(refused((b) => { b.HostConfig.capdrop = []; }), /which the daemon reads as one|not spelt/);
  assert.match(refused((b) => { b.HostConfig.readonlyrootfs = false; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.HostConfig.securityopt = []; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.HostConfig.networkmode = ""; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.HostConfig.PRIVILEGED = true; }), /which the daemon reads as one|not spelt/);
  assert.match(refused((b) => { b.HostConfig[`${LONG_S}ecurityOpt`] = []; }), /which the daemon reads as one|not spelt/, "the long s folds to s");
  assert.match(refused((b) => { b.HostConfig[`Binds`] = b.HostConfig.Binds; b.HostConfig[`BINDS`] = ["/:/h"]; }), /which the daemon reads as one/);
  assert.match(refused((b) => { b.image = "alpine"; }), /which the daemon reads as one/, "a top-level twin");
  assert.match(refused((b) => { b.Labels["COM.vera.browser"] = "false"; }), /which the daemon reads as one/, "a map's keys fold too");
  assert.match(refused((b) => { b.hostconfig = { Privileged: true }; }), /which the daemon reads as one/);
  // A key that is not spelt as the allowlist spells it is refused even with no twin.
  assert.match(refused((b) => { delete b.HostConfig.CapDrop; b.HostConfig.capdrop = ["ALL"]; }), /not spelt/);
});

test("foldKey and foldCollision: ASCII, the long s and the Kelvin sign fold; nested objects and arrays are walked", () => {
  assert.equal(foldKey("CapDrop"), foldKey("capdrop"));
  assert.equal(foldKey(`Pids${LONG_S}Limit`.replace("Pids", "Pid")), foldKey("PidsLimit"));
  assert.equal(foldKey(`${KELVIN}ey`), foldKey("key"));
  assert.equal(foldCollision({ a: 1, b: 2 }), null);
  assert.match(foldCollision({ list: [{ x: 1, X: 2 }] }), /list\[0\]/);
  assert.match(foldCollision({ outer: { Inner: 1, inner: 2 } }), /outer/);
});

test("volume, network and connect bodies take a strict key list: a twin or a stray key is refused, DriverOpts and Internal:false cannot be smuggled", () => {
  const ok = (method, path, body) => decide(policy, { method, path, body });
  const vol = { Name: `${NAME}--profile`, Labels: { "com.vera.browser": "true" } };
  assert.equal(ok("POST", "/v1.47/volumes/create", vol).allow, true);
  assert.equal(ok("POST", "/v1.47/volumes/create", { ...vol, driveropts: { type: "none", o: "bind", device: "/" } }).allow, false, "the lowercase twin of DriverOpts");
  assert.equal(ok("POST", "/v1.47/volumes/create", { ...vol, DriverOpts: {}, driveropts: { o: "bind", device: "/" } }).allow, false);
  assert.equal(ok("POST", "/v1.47/volumes/create", { ...vol, driveropts: {} }).allow, false, "even an empty twin: not spelt as allowed");
  assert.equal(ok("POST", "/v1.47/volumes/create", { ...vol, Extra: 1 }).allow, false);
  assert.equal(ok("POST", "/v1.47/volumes/create", { ...vol, name: "x" }).allow, false);
  const net = { Name: `${NAME}--net`, Internal: true, Labels: { "com.vera.browser": "true" } };
  assert.equal(ok("POST", "/v1.47/networks/create", net).allow, true);
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, internal: false }).allow, false, "the twin of Internal");
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, Options: { "com.docker.network.bridge.name": "docker0" } }).allow, false);
  const mode = (value, extra = {}) => ({ ...net, Options: { "com.docker.network.bridge.gateway_mode_ipv4": value, "com.docker.network.bridge.gateway_mode_ipv6": value, ...extra } });
  assert.equal(ok("POST", "/v1.47/networks/create", mode("isolated")).allow, true, "the host has no address on it");
  assert.equal(ok("POST", "/v1.47/networks/create", mode("routed")).allow, false);
  assert.equal(ok("POST", "/v1.47/networks/create", mode("isolated", { "com.docker.network.bridge.name": "docker0" })).allow, false);
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, Attachable: true }).allow, false);
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, IPAM: { Config: [{ Subnet: "10.0.0.0/8" }] } }).allow, false);
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, IPAM: { Driver: "default" } }).allow, true, "what the CLI sends when it was given no address options");
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, IPAM: { Driver: "default", Config: [{ Subnet: "10.0.0.0/8" }] } }).allow, false);
  assert.equal(ok("POST", "/v1.47/networks/create", { ...net, IPAM: { Driver: "weave" } }).allow, false);
  const join = { Container: `${NAME}--egress` };
  assert.equal(ok("POST", `/v1.47/networks/${NAME}--net/connect`, join).allow, true);
  assert.equal(ok("POST", `/v1.47/networks/${NAME}--net/connect`, { ...join, container: "vera-mongo" }).allow, false);
  assert.equal(ok("POST", `/v1.47/networks/${NAME}--net/connect`, { ...join, EndpointConfig: { Aliases: ["vera-mongo"] } }).allow, false);
});

test("NetworkingConfig is nothing, or exactly the endpoint HostConfig.NetworkMode names with nothing set on it", () => {
  const withNc = (nc) => { const b = clone(BROWSER.body); b.NetworkingConfig = nc; return create(NAME, b); };
  assert.equal(withNc(undefined).allow, true);
  assert.equal(withNc(null).allow, true);
  assert.equal(withNc({ EndpointsConfig: {} }).allow, true);
  assert.equal(withNc({ EndpointsConfig: { [`${NAME}--net`]: {} } }).allow, true);
  assert.equal(withNc({ EndpointsConfig: { [`${NAME}--net`]: { IPAMConfig: null, Aliases: null } } }).allow, true);
  assert.equal(withNc({ EndpointsConfig: { bridge: {} } }).allow, false, "attached to a network HostConfig does not name");
  assert.equal(withNc({ EndpointsConfig: { [`${NAME}--net`]: {}, host: {} } }).allow, false);
  assert.equal(withNc({ EndpointsConfig: { [`${NAME}--net`]: { Aliases: ["vera-mongo"] } } }).allow, false);
  assert.equal(withNc({ EndpointsConfig: {}, extra: 1 }).allow, false);
  assert.equal(withNc({ endpointsconfig: { bridge: {} } }).allow, false);
});

test("a log driver other than json-file or local, or with options, is refused; the CLI's own empty one is not", () => {
  const withLog = (log) => { const b = clone(BROWSER.body); b.HostConfig.LogConfig = log; return create(NAME, b).allow; };
  assert.equal(withLog({ Type: "", Config: {} }), true);
  assert.equal(withLog({ Type: "json-file", Config: {} }), true);
  assert.equal(withLog({ Type: "local" }), true);
  assert.equal(withLog({ Type: "syslog", Config: { "syslog-address": "tcp://169.254.169.254:1" } }), false);
  assert.equal(withLog({ Type: "json-file", Config: { "max-size": "1m" } }), false);
  assert.equal(withLog({ Type: "fluentd" }), false);
});

test("a malformed percent-escape is a refusal, and the server answers it instead of crashing", async () => {
  assert.equal(decide(policy, { method: "GET", path: "/v1.47/containers/%zz/json" }).allow, false);
  assert.equal(decide(policy, { method: "GET", path: "/v1.47/containers/%E0%A4%A/json" }).allow, false);
  assert.match(decide(policy, { method: "GET", path: "/containers/%/json" }).reason, /percent-escape/);
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  const daemon = createServer((req, res) => { res.writeHead(204); res.end(); });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const call = (path) => new Promise((resolve) => request({ socketPath: guardSocket, method: "GET", path }, (res) => { res.resume(); resolve(res.statusCode); }).end());
  try {
    assert.equal(await call("/v1.47/containers/%zz/json"), 403);
    assert.equal(await call("/_ping"), 204, "still serving (the double answers 204)");
  } finally {
    guard.closeAllConnections();
    guard.close();
    daemon.closeAllConnections();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what is forwarded is the guard's own serialisation: a body with a duplicate key reaches the daemon with one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const upstream = join(dir, "daemon.sock");
  let seen = "";
  const daemon = createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { seen = b; res.writeHead(201, { "content-type": "application/json" }); res.end('{"Id":"abc"}'); }); });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const raw = JSON.stringify(BROWSER.body).replace('"ReadonlyRootfs":true', '"ReadonlyRootfs":false,"ReadonlyRootfs":true');
  assert.notEqual(raw, JSON.stringify(BROWSER.body), "the duplicate was written");
  try {
    const status = await new Promise((resolve) => { const r = request({ socketPath: guardSocket, method: "POST", path: `/v1.47/containers/create?name=${NAME}`, headers: { "content-type": "application/json" } }, (res) => { res.resume(); resolve(res.statusCode); }); r.end(raw); });
    assert.equal(status, 201);
    assert.equal(seen.match(/ReadonlyRootfs/g).length, 1);
    assert.equal(JSON.parse(seen).HostConfig.ReadonlyRootfs, true);
  } finally {
    guard.closeAllConnections();
    guard.close();
    daemon.closeAllConnections();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
