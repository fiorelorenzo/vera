import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerBrowserSchema } from "./config.mjs";
import { createBrowserProfiles } from "./index.mjs";
import { DockerError, OWNER_LABEL, SPEC_LABEL } from "./docker.mjs";
import { deriveToken } from "./token.mjs";

const MASTER = "m".repeat(40);
const config = ContainerBrowserSchema.parse({
  secretFile: "browser-master",
  prefix: "t-",
  image: "img:1",
  voices: { alpha: { port: 19601 }, beta: { port: 19602 } },
});

/** An in-memory stand-in for the docker CLI wrapper: the same method surface, a real state machine. */
function fakeDocker({ imageId = "sha256:aaa" } = {}) {
  const state = { containers: new Map(), volumes: new Map(), networks: new Map(), isolatedNetworks: new Set(), engineIsolates: true, runs: [], removed: [], started: [], stopped: [], createdVolumes: [], removedVolumes: [], createdNetworks: [], removedNetworks: [], connected: [], imageId, exitedOnStart: false };
  return {
    state,
    async imageId() {
      return state.imageId;
    },
    async inspectContainer(name) {
      return state.containers.get(name) ?? null;
    },
    async volumeLabels(name) {
      return state.volumes.get(name) ?? null;
    },
    async listVolumes(labels) {
      return [...state.volumes].filter(([, l]) => Object.entries(labels).every(([k, v]) => l[k] === v)).map(([name]) => name);
    },
    async createVolume(name, labels) {
      state.createdVolumes.push(name);
      state.volumes.set(name, labels);
    },
    async removeVolume(name) {
      state.removedVolumes.push(name);
      state.volumes.delete(name);
    },
    async inspectNetwork(name) {
      const labels = state.networks.get(name);
      return labels ? { labels, holdsHost: !state.isolatedNetworks.has(name) } : null;
    },
    async canIsolate() {
      return state.engineIsolates;
    },
    async createInternalNetwork(name, labels, { isolated }) {
      state.createdNetworks.push(name);
      state.networks.set(name, labels);
      if (isolated) state.isolatedNetworks.add(name);
    },
    async connectNetwork(network, container) {
      state.connected.push([network, container]);
    },
    async removeNetwork(name) {
      state.removedNetworks.push(name);
      state.networks.delete(name);
      state.isolatedNetworks.delete(name);
    },
    async run(args, { token } = {}) {
      const name = args[args.indexOf("--name") + 1];
      if (state.containers.has(name)) throw new DockerError("name in use", { stderr: "Conflict. The container name is already in use" });
      const labels = {};
      args.forEach((a, i) => {
        if (a === "--label") {
          const [k, ...v] = args[i + 1].split("=");
          labels[k] = v.join("=");
        }
      });
      state.runs.push({ name, args, token });
      state.containers.set(name, { running: !state.exitedOnStart, status: "running", labels });
    },
    async start(name) {
      state.started.push(name);
      state.containers.get(name).running = true;
    },
    async stop(name) {
      state.stopped.push(name);
      state.containers.get(name).running = false;
    },
    async remove(name) {
      state.removed.push(name);
      state.containers.delete(name);
    },
    async logsTail() {
      return "chrome: boom\n";
    },
  };
}

const opts = (docker, extra = {}) => ({
  tenantId: "acme",
  config,
  masterSecret: () => MASTER,
  docker,
  // The instance "answers" once the fake has a running container for the port's profile.
  fetchImpl: async (url) => {
    const port = Number(new URL(url).port);
    const profile = Object.entries(config.voices).find(([, v]) => v.port === port)[0];
    const c = docker.state.containers.get(`t-acme--${profile}`);
    const p = docker.state.containers.get(`t-acme--${profile}--egress`);
    return { ok: Boolean(c?.running && p?.running) };
  },
  sleep: async () => {},
  ...extra,
});

const flag = (args, name) => args[args.indexOf(name) + 1];
const flags = (args, name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const runOf = (docker, name) => docker.state.runs.filter((r) => r.name === name);

test("up starts a hardened browser on an internal network, with the derived bearer passed by name, never in argv", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  const result = await profiles.up({ name: "alpha" });

  assert.deepEqual(result, { name: "alpha", cdpUrl: "http://127.0.0.1:19601" });
  const [browser] = runOf(docker, "t-acme--alpha");
  const args = browser.args;
  assert.equal(browser.token, deriveToken(MASTER, { tenantId: "acme", profile: "alpha" }));
  assert.ok(!args.join(" ").includes(browser.token), "the bearer must not appear in the docker argv");
  assert.ok(!args.join(" ").includes(MASTER), "the master must not appear in the docker argv");
  assert.ok(flags(args, "-e").includes("BROWSER_TOKEN"));
  assert.equal(flag(args, "--cap-drop"), "ALL");
  assert.equal(flag(args, "--security-opt"), "no-new-privileges:true");
  assert.ok(args.includes("--read-only"));
  assert.equal(flag(args, "--pids-limit"), "512");
  assert.equal(flag(args, "--memory"), "2g");
  assert.ok(!args.includes("--runtime"), "no runtime unless the tenant names one");
  assert.ok(!args.includes("-p"), "the browser publishes nothing itself: the sidecar owns the loopback port");
  assert.equal(flag(args, "--network"), "t-acme--alpha--net", "the browser's only network is the internal one");
  assert.equal(args.filter((a) => a === "--network").length, 1);
  assert.deepEqual([...docker.state.networks.keys()], ["t-acme--alpha--net"]);
  assert.deepEqual([...docker.state.volumes.keys()].sort(), ["t-acme--alpha--profile", "t-acme--alpha--workspace"]);
  assert.ok(flags(args, "-e").includes("BROWSER_PROXY_SERVER=http://t-acme--alpha--egress:3128"));
});

test("the sidecar is the one thing published on loopback and the one thing on the bridge, then joins the internal network", async () => {
  const docker = fakeDocker();
  await createBrowserProfiles(opts(docker)).up({ name: "alpha" });
  const [proxy] = runOf(docker, "t-acme--alpha--egress");
  assert.equal(flag(proxy.args, "-p"), "127.0.0.1:19601:8931");
  assert.equal(flag(proxy.args, "--network"), "bridge");
  assert.equal(flag(proxy.args, "--cap-drop"), "ALL");
  assert.ok(proxy.args.includes("--read-only"));
  assert.deepEqual(docker.state.connected, [["t-acme--alpha--net", "t-acme--alpha--egress"]]);
  assert.ok(flags(proxy.args, "-e").includes("FRONT_UPSTREAM=t-acme--alpha:8931"));
  assert.ok(docker.state.runs.indexOf(proxy) < docker.state.runs.indexOf(runOf(docker, "t-acme--alpha")[0]), "the door out exists before the browser starts");
});

test("the tenant's egress list reaches the sidecar and nothing else carries it; an empty list is an empty allowlist", async () => {
  const docker = fakeDocker();
  const cfg = ContainerBrowserSchema.parse({ secretFile: "s", prefix: "t-", image: "img:1", voices: { alpha: { port: 19601, egress: ["Example.com", "*.corp.example", "api.example.net:8443"] }, beta: { port: 19602 } } });
  const profiles = createBrowserProfiles(opts(docker, { config: cfg }));
  await profiles.up({ name: "alpha" });
  await profiles.up({ name: "beta" });
  assert.ok(flags(runOf(docker, "t-acme--alpha--egress")[0].args, "-e").includes("EGRESS_ALLOW=example.com,*.corp.example,api.example.net:8443"));
  assert.ok(flags(runOf(docker, "t-acme--beta--egress")[0].args, "-e").includes("EGRESS_ALLOW="), "default deny: no entry, nothing allowed");
  assert.ok(!runOf(docker, "t-acme--alpha")[0].args.join(" ").includes("example.com"), "the browser container never sees the list");
});

test("egress: public reaches the sidecar as a mode and no list, for a voice and for a profile made in Settings; every other voice stays on its list", async () => {
  const docker = fakeDocker();
  const cfg = ContainerBrowserSchema.parse({ secretFile: "s", prefix: "t-", image: "img:1", voices: { alpha: { port: 19601, egress: "public" }, beta: { port: 19602, egress: ["example.com"] } }, created: { egress: "public", portFrom: 19610, portTo: 19619 } });
  const profiles = createBrowserProfiles(opts(docker, { config: cfg }));
  await profiles.up({ name: "alpha" });
  await profiles.up({ name: "beta" });
  const env = (voice) => flags(runOf(docker, `t-acme--${voice}--egress`)[0].args, "-e");
  assert.ok(env("alpha").includes("EGRESS_MODE=public"));
  assert.ok(!env("alpha").some((e) => e.startsWith("EGRESS_ALLOW")), "a public sidecar is given no list to read");
  assert.ok(env("beta").includes("EGRESS_ALLOW=example.com") && !env("beta").some((e) => e.startsWith("EGRESS_MODE")));
  assert.ok(!runOf(docker, "t-acme--alpha")[0].args.join(" ").includes("EGRESS_MODE"), "the browser container never sees the mode");
});

test("a network the host is still on is replaced on the next start, its containers with it and never a disk, once the engine can keep the host off", async () => {
  const docker = fakeDocker();
  docker.state.engineIsolates = false;
  const browser = createBrowserProfiles(opts(docker));
  await browser.up({ name: "alpha" });
  await browser.up({ name: "alpha" });
  assert.deepEqual([docker.state.createdNetworks.length, docker.state.removed.length], [1, 0], "an older engine keeps the network it has");

  docker.state.engineIsolates = true;
  await browser.up({ name: "alpha" });
  assert.ok(docker.state.isolatedNetworks.has("t-acme--alpha--net"));
  assert.deepEqual(docker.state.stopped, ["t-acme--alpha"], "Chrome closes before its container goes");
  assert.deepEqual(docker.state.removed.sort(), ["t-acme--alpha", "t-acme--alpha--egress"]);
  assert.deepEqual(docker.state.connected.at(-1), ["t-acme--alpha--net", "t-acme--alpha--egress"], "the new sidecar joins the new network");
  assert.deepEqual(docker.state.removedVolumes, []);
  await browser.up({ name: "alpha" });
  assert.equal(docker.state.createdNetworks.length, 2, "and it is done once");
});

test("two voices of one tenant get different bearers, containers, sidecars and networks", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  await profiles.up({ name: "alpha" });
  await profiles.up({ name: "beta" });
  assert.notEqual(runOf(docker, "t-acme--alpha")[0].token, runOf(docker, "t-acme--beta")[0].token);
  assert.deepEqual([...docker.state.containers.keys()].sort(), ["t-acme--alpha", "t-acme--alpha--egress", "t-acme--beta", "t-acme--beta--egress"]);
  assert.deepEqual([...docker.state.networks.keys()].sort(), ["t-acme--alpha--net", "t-acme--beta--net"]);
});

test("runtime and cpu limits from the tenant reach the browser's run line, and the runtime reaches the sidecar", async () => {
  const docker = fakeDocker();
  const gv = ContainerBrowserSchema.parse({ secretFile: "s", prefix: "t-", runtime: "runsc", cpus: 1.5, memory: "512m", voices: { alpha: { port: 19601 } } });
  await createBrowserProfiles(opts(docker, { config: gv })).up({ name: "alpha" });
  const [{ args }] = runOf(docker, "t-acme--alpha");
  assert.equal(flag(args, "--runtime"), "runsc");
  assert.equal(flag(args, "--cpus"), "1.5");
  assert.equal(flag(args, "--memory"), "512m");
  assert.equal(flag(runOf(docker, "t-acme--alpha--egress")[0].args, "--runtime"), "runsc");
});

test("up is idempotent: running matching containers are left alone, stopped ones are started, never recreated", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  await profiles.up({ name: "alpha" });
  await profiles.up({ name: "alpha" });
  assert.equal(docker.state.runs.length, 2);
  assert.deepEqual(docker.state.started, []);

  await profiles.stop({ name: "alpha" });
  assert.deepEqual(docker.state.stopped.sort(), ["t-acme--alpha", "t-acme--alpha--egress"], "stop takes the whole instance down");
  await profiles.up({ name: "alpha" });
  assert.equal(docker.state.runs.length, 2, "a stopped instance keeps its containers");
  assert.deepEqual(docker.state.started.sort(), ["t-acme--alpha", "t-acme--alpha--egress"]);
});

test("a rotated master or a rebuilt image replaces the browser but keeps the volumes and the network", async () => {
  const docker = fakeDocker();
  await createBrowserProfiles(opts(docker)).up({ name: "alpha" });
  const volumesBefore = [...docker.state.createdVolumes];

  await createBrowserProfiles(opts(docker, { masterSecret: () => "n".repeat(40) })).up({ name: "alpha" });
  assert.equal(runOf(docker, "t-acme--alpha").length, 2);
  assert.equal(runOf(docker, "t-acme--alpha--egress").length, 1, "a new credential does not touch the sidecar");
  assert.deepEqual(docker.state.removed, ["t-acme--alpha"]);
  assert.notEqual(runOf(docker, "t-acme--alpha")[1].token, runOf(docker, "t-acme--alpha")[0].token);

  docker.state.imageId = "sha256:bbb";
  await createBrowserProfiles(opts(docker, { masterSecret: () => "n".repeat(40) })).up({ name: "alpha" });
  assert.equal(runOf(docker, "t-acme--alpha").length, 3);
  assert.equal(runOf(docker, "t-acme--alpha--egress").length, 2, "a new image replaces the sidecar too");
  assert.deepEqual(docker.state.createdVolumes, volumesBefore, "no volume is created or removed by a replacement");
  assert.deepEqual(docker.state.removedVolumes, []);
  assert.deepEqual(docker.state.createdNetworks, ["t-acme--alpha--net"]);
});

test("changing the allowlist replaces the sidecar and recreates the browser behind it, volumes kept", async () => {
  const docker = fakeDocker();
  const voices = (egress) => ContainerBrowserSchema.parse({ secretFile: "s", prefix: "t-", image: "img:1", voices: { alpha: { port: 19601, egress }, beta: { port: 19602 } } });
  await createBrowserProfiles(opts(docker, { config: voices(["a.example"]) })).up({ name: "alpha" });
  await createBrowserProfiles(opts(docker, { config: voices(["a.example", "b.example"]) })).up({ name: "alpha" });
  assert.equal(runOf(docker, "t-acme--alpha--egress").length, 2);
  assert.ok(flags(runOf(docker, "t-acme--alpha--egress")[1].args, "-e").includes("EGRESS_ALLOW=a.example,b.example"));
  assert.equal(runOf(docker, "t-acme--alpha").length, 2, "the browser keeps no stale proxy address");
  assert.deepEqual(docker.state.removedVolumes, []);
});

test("a container with our name that we did not make is never adopted, started or removed", async () => {
  const docker = fakeDocker();
  docker.state.containers.set("t-acme--alpha", { running: true, status: "running", labels: {} });
  const profiles = createBrowserProfiles(opts(docker));
  await assert.rejects(profiles.up({ name: "alpha" }), /not made by this product/);
  await assert.rejects(profiles.reset({ name: "alpha" }), /not made by this product/);
  await assert.rejects(profiles.stop({ name: "alpha" }), /not made by this product/);
  assert.deepEqual(docker.state.removed, []);
  assert.deepEqual(docker.state.stopped, []);
  assert.equal(docker.state.runs.length, 0);
});

test("a foreign sidecar or network under our names is refused before anything is created", async () => {
  const sidecar = fakeDocker();
  sidecar.state.containers.set("t-acme--alpha--egress", { running: true, status: "running", labels: {} });
  await assert.rejects(createBrowserProfiles(opts(sidecar)).up({ name: "alpha" }), /not made by this product/);
  assert.equal(sidecar.state.runs.length, 0);
  assert.deepEqual(sidecar.state.createdNetworks, []);

  const net = fakeDocker();
  net.state.networks.set("t-acme--alpha--net", { somebody: "else" });
  await assert.rejects(createBrowserProfiles(opts(net)).up({ name: "alpha" }), /network named t-acme--alpha--net exists and was not made/);
  assert.equal(net.state.runs.length, 0);
  await createBrowserProfiles(opts(net)).reset({ name: "alpha" });
  assert.deepEqual(net.state.removedNetworks, [], "a network this product did not label is never removed");
});

test("reset removes the container and the profile volume, keeps the workspace, and the next up is a fresh profile", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  await profiles.up({ name: "alpha" });

  const r = await profiles.reset({ name: "alpha" });
  assert.deepEqual(r, { name: "alpha", container: true, profileVolume: true });
  assert.ok(!docker.state.containers.has("t-acme--alpha"));
  assert.ok(!docker.state.containers.has("t-acme--alpha--egress"), "the sidecar goes with it");
  assert.ok(!docker.state.networks.has("t-acme--alpha--net"), "and the network");
  assert.ok(!docker.state.volumes.has("t-acme--alpha--profile"));
  assert.ok(docker.state.volumes.has("t-acme--alpha--workspace"));

  await profiles.up({ name: "alpha" });
  assert.equal(docker.state.createdVolumes.filter((v) => v === "t-acme--alpha--profile").length, 2, "the profile volume was created again, empty");
});

test("reset on an instance that never started reports what was absent instead of failing", async () => {
  const docker = fakeDocker();
  assert.deepEqual(await createBrowserProfiles(opts(docker)).reset({ name: "beta" }), { name: "beta", container: false, profileVolume: false });
});

test("reset refuses to delete a volume it did not label", async () => {
  const docker = fakeDocker();
  docker.state.volumes.set("t-acme--alpha--profile", { somebody: "else" });
  await assert.rejects(createBrowserProfiles(opts(docker)).reset({ name: "alpha" }), /not made by this product/);
  assert.deepEqual(docker.state.removedVolumes, []);
});

test("a profile the tenant does not configure is refused before anything reaches docker", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  for (const name of ["gamma", "../alpha", "alpha; rm", ""]) {
    await assert.rejects(profiles.up({ name }), /no profile/);
    await assert.rejects(profiles.reset({ name }), /no profile/);
  }
  assert.equal(docker.state.runs.length, 0);
  assert.deepEqual(docker.state.removed, []);
});

test("list reports each configured profile with its loopback url and whether it answers", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  await profiles.up({ name: "alpha" });
  assert.deepEqual(await profiles.list(), {
    profiles: [
      { name: "alpha", up: true, cdpUrl: "http://127.0.0.1:19601" },
      { name: "beta", up: false, cdpUrl: "http://127.0.0.1:19602" },
    ],
  });
});

test("a container that dies while starting fails with what it logged, not a timeout", async () => {
  const docker = fakeDocker();
  docker.state.exitedOnStart = true;
  await assert.rejects(createBrowserProfiles(opts(docker)).up({ name: "alpha" }), /exited while starting: chrome: boom/);
});

test("a container that never answers fails after the start timeout and names the port", async () => {
  const docker = fakeDocker();
  await assert.rejects(
    createBrowserProfiles(opts(docker, { fetchImpl: async () => ({ ok: false }), startTimeoutMs: 20, sleep: () => new Promise((r) => setTimeout(r, 5)) })).up({ name: "alpha" }),
    /did not answer on 127.0.0.1:19601/,
  );
});

test("losing a start race to a concurrent up retries once and adopts the winner's container", async () => {
  const docker = fakeDocker();
  const realRun = docker.run.bind(docker);
  let first = true;
  docker.run = async (args, o) => {
    if (first) {
      first = false;
      // The other caller wins between our inspect and our run.
      await realRun(args, o);
      throw new DockerError("name in use", { stderr: "Conflict. The container name is already in use" });
    }
    return realRun(args, o);
  };
  const result = await createBrowserProfiles(opts(docker)).up({ name: "alpha" });
  assert.equal(result.name, "alpha");
  assert.equal(docker.state.containers.size, 2, "the browser and its sidecar, once each");
});

/** `opts` whose front answers `/screen` and `/cdp` through `door`, and records every call with its bearer. */
function withDoor(docker, door) {
  const calls = [];
  const base = opts(docker);
  return {
    calls,
    options: {
      ...base,
      fetchImpl: async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === "/health") return base.fetchImpl(url, init);
        const body = JSON.parse(init.body);
        calls.push({ path, body, authorization: init.headers.authorization });
        const out = await door(path, body);
        return { ok: out.status === 200, status: out.status, json: async () => out.body };
      },
    },
  };
}

test("handoff opens the screen of a running profile with the profile's own bearer and names only the loopback port; a stopped one has none to hand over", async () => {
  const docker = fakeDocker();
  const { calls, options } = withDoor(docker, async () => ({ status: 200, body: { ok: true, open: true } }));
  const profiles = createBrowserProfiles(options);
  await assert.rejects(profiles.handoff({ profile: "alpha", reason: "log in" }), /not running, so there is no screen/);
  assert.deepEqual(calls, []);
  await profiles.up({ name: "alpha" });
  const out = await profiles.handoff({ profile: "alpha", reason: "log in", url: "https://example.com/login" });
  assert.equal(out.url, "http://127.0.0.1:19601/websockify");
  assert.equal(docker.state.runs.filter((r) => r.name === "t-acme--alpha").length, 1, "the handoff started nothing: the escalation service holds no Docker");
  assert.deepEqual(calls.map((c) => [c.path, c.body.action, c.body.url]), [["/screen", "open", "https://example.com/login"]]);
  assert.equal(calls[0].authorization, `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "alpha" })}`);
  await assert.rejects(profiles.handoff({ profile: "nobody", reason: "x" }), /no profile "nobody"/);
});

test("a browser image from before the screen says to rebuild, and an unknown answer is an error, never a handoff", async () => {
  const docker = fakeDocker();
  let status = 404;
  const { options } = withDoor(docker, async () => ({ status, body: {} }));
  const profiles = createBrowserProfiles(options);
  await profiles.up({ name: "alpha" });
  await assert.rejects(profiles.handoff({ profile: "alpha", reason: "x" }), /image has no screen: rebuild the image/);
  status = 500;
  await assert.rejects(profiles.handoff({ profile: "alpha", reason: "x" }), /answered 500/);
});

test("handoffEnd shuts the screen; a browser that is not running has nothing to shut, and a refusal leaves the handoff open for the reaper", async () => {
  const docker = fakeDocker();
  let status = 200;
  const { calls, options } = withDoor(docker, async () => ({ status, body: { ok: true } }));
  const profiles = createBrowserProfiles(options);
  await profiles.handoffEnd({ profile: "alpha" });
  assert.deepEqual(calls, [], "nothing is running: no call is made");
  await profiles.up({ name: "alpha" });
  await profiles.handoffEnd({ profile: "alpha" });
  assert.deepEqual(calls.map((c) => c.body.action), ["close"]);
  status = 500;
  await assert.rejects(profiles.handoffEnd({ profile: "alpha" }), /answered 500/);
});

test("the owner and spec labels are on every container", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker));
  await profiles.up({ name: "alpha" });
  const labels = docker.state.containers.get("t-acme--alpha").labels;
  assert.equal(labels[OWNER_LABEL], "true");
  assert.match(labels[SPEC_LABEL], /^[0-9a-f]{32}$/);
});

test("isPinned keeps the idle sweep off a profile whose screen is open or watched, and pins nothing it cannot ask", async () => {
  const docker = fakeDocker();
  let answer = { ok: true, open: true, clients: 1 };
  const { options } = withDoor(docker, async () => ({ status: 200, body: answer }));
  const profiles = createBrowserProfiles(options);
  assert.deepEqual(await profiles.isPinned({ name: "alpha" }), { pinned: true, reason: "screen-open clients=1" });
  answer = { ok: true, open: false, clients: 0 };
  assert.deepEqual(await profiles.isPinned({ name: "alpha" }), { pinned: false });
  const refusing = createBrowserProfiles(opts(fakeDocker(), { fetchImpl: async () => { throw new Error("down"); } }));
  assert.deepEqual(await refusing.isPinned({ name: "alpha" }), { pinned: false });
});

test("screenDriver carries the fit's xrandr and window commands to the front, reads errors back, and says the display is gone when the browser is", async () => {
  const docker = fakeDocker();
  const { calls, options } = withDoor(docker, async (path, body) => {
    if (path === "/screen") return body.args[0] === "--bad" ? { status: 502, body: { error: "xrandr: cannot find mode" } } : { status: 200, body: { stdout: "VNC-0 connected\n" } };
    return body.method === "Browser.setWindowBounds" ? { status: 200, body: { error: { message: "no such window" } } } : { status: 200, body: { result: { targetInfos: [] } } };
  });
  const profiles = createBrowserProfiles(options);
  assert.equal(await profiles.screenDriver("nobody"), null);
  const driver = await profiles.screenDriver("alpha");
  assert.equal(await driver.xrandr([]), "VNC-0 connected\n");
  await assert.rejects(driver.xrandr(["--bad"]), /cannot find mode/);
  const cdp = await driver.openCdp();
  assert.deepEqual(await cdp.send("Target.getTargets"), { targetInfos: [] });
  await assert.rejects(cdp.send("Browser.setWindowBounds", { windowId: 1 }), /no such window/);
  assert.ok(calls.every((c) => c.authorization.startsWith("Bearer ")));

  const down = await createBrowserProfiles(opts(fakeDocker(), { fetchImpl: async () => { throw new Error("refused"); } })).screenDriver("alpha");
  await assert.rejects(down.xrandr([]), /unable to open display/);
  await assert.rejects((await down.openCdp()).send("Target.getTargets"), /unable to open display/);
});

test("a profile's screen is asked for with that profile's own bearer: alpha's never opens beta's, and a name the harness lacks has none", async () => {
  const profiles = createBrowserProfiles(opts(fakeDocker()));
  const alpha = await profiles.screenHeaders("alpha");
  const beta = await profiles.screenHeaders("beta");
  assert.equal(alpha.authorization, `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "alpha" })}`);
  assert.equal(beta.authorization, `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "beta" })}`);
  assert.notEqual(alpha.authorization, beta.authorization);
  assert.equal(await profiles.screenHeaders("nobody"), null);
});

test("the bearer for a port is the bearer of the profile that answers there, and a port nobody answers on has none", async () => {
  const profiles = createBrowserProfiles(opts(fakeDocker()));
  assert.equal(await profiles.authorizationForPort(19601), `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "alpha" })}`);
  assert.equal(await profiles.authorizationForPort("19602"), `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "beta" })}`);
  assert.equal(await profiles.authorizationForPort(19999), null);
});

test("the master secret is read lazily: loading and listing work before it is provisioned, up and token fail naming nothing secret", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(opts(docker, { masterSecret: () => { throw new Error("master file missing"); } }));
  assert.equal((await profiles.list()).profiles.length, 2);
  await assert.rejects(profiles.up({ name: "alpha" }), /master file missing/);
  await assert.rejects(profiles.token("alpha"), /master file missing/);
  assert.equal(docker.state.runs.length, 0);
});

test("a master shorter than 24 characters is refused rather than used", async () => {
  const profiles = createBrowserProfiles(opts(fakeDocker(), { masterSecret: () => "short" }));
  await assert.rejects(profiles.up({ name: "alpha" }), /at least 24 characters/);
});

// ---- profiles made from Settings ------------------------------------------------------------------------------------

import { CREATED_LABEL, PORT_LABEL, PROFILE_LABEL, PURPOSE_LABEL, TENANT_LABEL } from "./docker.mjs";
import { ProfileExistsError, ProfileNameError } from "./profiles.mjs";

const madeConfig = ContainerBrowserSchema.parse({
  secretFile: "browser-master",
  prefix: "t-",
  image: "img:1",
  voices: { alpha: { port: 19601 } },
  created: { egress: ["app.example.com"], portFrom: 19610, portTo: 19612 },
});

/** The cookie door of a browser container, in memory: `/cdp` answers the two commands over a store, and `/health` says whether the sidecar and browser run. */
function madeOpts(docker, extra = {}) {
  const doors = [];
  const store = new Map();
  return {
    doors,
    store,
    ...opts(docker, {
      config: madeConfig,
      fetchImpl: async (url, init = {}) => {
        const { port, pathname } = new URL(url);
        const names = [...docker.state.containers.keys()].filter((n) => !n.endsWith("--egress"));
        const running = names.some((n) => docker.state.containers.get(n).running && docker.state.containers.get(`${n}--egress`)?.running && docker.state.runs.find((r) => r.name === `${n}--egress`)?.args.includes(`127.0.0.1:${port}:8931`));
        if (pathname === "/health") return { ok: running };
        if (pathname !== "/cdp") return { ok: false, status: 404 };
        const call = JSON.parse(init.body);
        doors.push({ authorization: init.headers.authorization, method: call.method, running });
        if (extra.doorStatus) return { ok: false, status: extra.doorStatus };
        if (call.method === "Storage.setCookies") for (const c of call.params.cookies) store.set(`${c.domain ?? new URL(c.url).hostname}|${c.name}|${c.path}`, c);
        return { ok: true, status: 200, json: async () => (call.method === "Storage.getCookies" ? { result: { cookies: [...store.values()].map((c) => ({ ...c, domain: c.domain ?? new URL(c.url).hostname })) } } : { result: {} }) };
      },
      ...extra.deps,
    }),
  };
}

const cookie = (over = {}) => ({ name: "sid", value: "v", domain: "app.example.com", path: "/", secure: true, httpOnly: true, ...over });

test("create makes the profile volume, labelled with its port and purpose, and starts nothing", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  const result = await profiles.create({ name: "shop", purpose: "orders\nfor  the shop" });

  assert.deepEqual(result, { name: "shop", cdpUrl: "http://127.0.0.1:19610" });
  assert.deepEqual(docker.state.createdVolumes, ["t-acme--shop--profile"]);
  const labels = docker.state.volumes.get("t-acme--shop--profile");
  assert.equal(labels[OWNER_LABEL], "true");
  assert.equal(labels[TENANT_LABEL], "acme");
  assert.equal(labels[PROFILE_LABEL], "shop");
  assert.equal(labels[CREATED_LABEL], "true");
  assert.equal(labels[PORT_LABEL], "19610");
  assert.equal(labels[PURPOSE_LABEL], "orders for  the shop", "a line break is not carried into a label");
  assert.equal(docker.state.runs.length, 0, "an empty profile costs a volume until somebody uses it");
  assert.equal(docker.state.networks.size, 0);

  const listed = (await profiles.list()).profiles;
  assert.deepEqual(listed.map((p) => [p.name, p.up, p.cdpUrl]), [["alpha", false, "http://127.0.0.1:19601"], ["shop", false, "http://127.0.0.1:19610"]]);
  assert.equal(listed[1].purpose, "orders for  the shop");
});

test("a made profile takes the first free port of its range, never a voice's or another made profile's, and says so when the range is full", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  assert.equal((await profiles.create({ name: "one-a" })).cdpUrl, "http://127.0.0.1:19610");
  assert.equal((await profiles.create({ name: "one-b" })).cdpUrl, "http://127.0.0.1:19611");
  assert.equal((await profiles.create({ name: "one-c" })).cdpUrl, "http://127.0.0.1:19612");
  await assert.rejects(profiles.create({ name: "one-d" }), /every port from 19610 to 19612 is taken/);
  assert.ok(!docker.state.volumes.has("t-acme--one-d--profile"));

  const voiceInRange = createBrowserProfiles(opts(fakeDocker(), { config: ContainerBrowserSchema.parse({ secretFile: "s", prefix: "t-", image: "img:1", voices: { alpha: { port: 9600 } } }) }));
  assert.equal((await voiceInRange.create({ name: "extra" })).cdpUrl, "http://127.0.0.1:9601", "the default range skips a voice that sits in it");
});

test("create refuses a name that is taken, a voice's, or one the product's own names cannot be built from", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await profiles.create({ name: "shop" });
  await assert.rejects(profiles.create({ name: "shop" }), ProfileExistsError);
  await assert.rejects(profiles.create({ name: "alpha" }), ProfileExistsError, "a voice of the tenant file keeps its name");
  for (const name of ["Shop", "s", "1shop", "a--b", "a_b", "", undefined]) await assert.rejects(profiles.create({ name }), ProfileNameError, String(name));
  const longPrefix = createBrowserProfiles(madeOpts(docker, { deps: { config: ContainerBrowserSchema.parse({ secretFile: "s", prefix: "p".repeat(20), image: "img:1", voices: { alpha: { port: 19601 } } }) } }));
  await assert.rejects(longPrefix.create({ name: "x".repeat(32) }), (err) => err instanceof ProfileNameError && /does not fit in a container name/.test(err.message), "the sidecar's name is a DNS label of at most 63 characters");
  assert.deepEqual(docker.state.createdVolumes, ["t-acme--shop--profile"], "only the one that was allowed");
});

test("two makers racing for one name: the volume's own port says who won, and the loser is told the name exists", async () => {
  const docker = fakeDocker();
  const realCreate = docker.createVolume.bind(docker);
  docker.createVolume = async (name, labels) => {
    // The other maker's volume lands first; `docker volume create` of an existing name is silent and keeps the first one's labels.
    docker.state.volumes.set(name, { ...labels, [PORT_LABEL]: "19611" });
    await realCreate(name, { ...labels, [PORT_LABEL]: "19611" });
  };
  await assert.rejects(createBrowserProfiles(madeOpts(docker)).create({ name: "shop" }), ProfileExistsError);
});

test("a volume that only looks like a made profile is not one: another tenant's, a mismatched name, a port that is not a port", async () => {
  const docker = fakeDocker();
  const labels = (over) => ({ [OWNER_LABEL]: "true", [TENANT_LABEL]: "acme", [PROFILE_LABEL]: "shop", [CREATED_LABEL]: "true", [PORT_LABEL]: "19610", ...over });
  docker.state.volumes.set("t-acme--shop--profile", labels({ [PROFILE_LABEL]: "other" }));
  docker.state.volumes.set("t-acme--bad-port--profile", labels({ [PROFILE_LABEL]: "bad-port", [PORT_LABEL]: "80" }));
  docker.state.volumes.set("t-acme--alpha--profile", labels({ [PROFILE_LABEL]: "alpha", [PORT_LABEL]: "19611" }));
  docker.state.volumes.set("t-zeta--shop--profile", labels({ [TENANT_LABEL]: "zeta" }));
  assert.deepEqual((await createBrowserProfiles(madeOpts(docker)).list()).profiles.map((p) => p.name), ["alpha"], "a voice's name is never shadowed by a volume");
});

test("a made profile starts like a voice, on its own port, behind the hosts the tenant lists for made profiles, with its own bearer", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await profiles.create({ name: "shop" });
  assert.deepEqual(await profiles.up({ name: "shop" }), { name: "shop", cdpUrl: "http://127.0.0.1:19610" });
  assert.equal(flag(runOf(docker, "t-acme--shop--egress")[0].args, "-p"), "127.0.0.1:19610:8931");
  assert.ok(flags(runOf(docker, "t-acme--shop--egress")[0].args, "-e").includes("EGRESS_ALLOW=app.example.com"));
  assert.equal(runOf(docker, "t-acme--shop")[0].token, deriveToken(MASTER, { tenantId: "acme", profile: "shop" }));
  assert.equal(await profiles.token("shop"), deriveToken(MASTER, { tenantId: "acme", profile: "shop" }));
  assert.equal(docker.state.createdVolumes.filter((v) => v === "t-acme--shop--profile").length, 1, "the profile volume made by create is the one it runs on");
  assert.deepEqual(docker.state.createdVolumes.sort(), ["t-acme--shop--profile", "t-acme--shop--workspace"]);

  await profiles.stop({ name: "shop" });
  assert.deepEqual(docker.state.stopped.sort(), ["t-acme--shop", "t-acme--shop--egress"]);
  assert.equal(await profiles.has("shop"), true);
  assert.equal(await profiles.has("ghost"), false);
  assert.equal(await profiles.has("alpha"), true);
});

test("a volume still labelled with the retired Google sign-in egress is listed, started and removed like any made profile, reaching the tenant's list and nothing more", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await profiles.create({ name: "shop" });
  const allow = (name) => flags(runOf(docker, `t-acme--${name}--egress`)[0].args, "-e").filter((e) => e.startsWith("EGRESS_"));
  assert.equal(docker.state.volumes.get("t-acme--shop--profile")["com.vera.browser.egress"], undefined, "create writes no egress label");
  for (const [name, port, kind] of [["old-google", "19612", "google-sign-in"], ["odd", "19613", "public"]]) {
    docker.state.volumes.set(`t-acme--${name}--profile`, { ...docker.state.volumes.get("t-acme--shop--profile"), "com.vera.browser.profile": name, "com.vera.browser.port": port, "com.vera.browser.egress": kind });
    await profiles.up({ name });
    assert.deepEqual(allow(name), ["EGRESS_ALLOW=app.example.com"], `${kind}: the tenant's list`);
  }
  assert.deepEqual((await profiles.listMade()).map((p) => p.name), ["shop", "old-google", "odd"]);
  assert.deepEqual(await profiles.remove({ name: "old-google" }), { name: "old-google", removed: true });
});

test("reset on a made profile empties it and keeps it: it is its volume, so the volume comes back with the same labels", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await profiles.create({ name: "shop", purpose: "orders" });
  await profiles.up({ name: "shop" });
  const before = { ...docker.state.volumes.get("t-acme--shop--profile") };

  assert.deepEqual(await profiles.reset({ name: "shop" }), { name: "shop", container: true, profileVolume: true });
  assert.deepEqual(docker.state.removedVolumes, ["t-acme--shop--profile"]);
  assert.deepEqual(docker.state.volumes.get("t-acme--shop--profile"), before);
  assert.deepEqual((await profiles.list()).profiles.map((p) => p.name), ["alpha", "shop"], "the profile is still there");
});

test("remove on a made profile deletes its containers, network and both volumes, and it is gone from the list; a voice of the tenant file is refused and untouched", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await profiles.create({ name: "shop" });
  await profiles.create({ name: "keep" });
  await profiles.up({ name: "shop" });
  await profiles.up({ name: "alpha" });

  assert.deepEqual(await profiles.remove({ name: "shop" }), { name: "shop", removed: true });
  assert.deepEqual(docker.state.removed.sort(), ["t-acme--shop", "t-acme--shop--egress"]);
  assert.deepEqual(docker.state.removedVolumes.sort(), ["t-acme--shop--profile", "t-acme--shop--workspace"]);
  assert.deepEqual(docker.state.removedNetworks, ["t-acme--shop--net"]);
  assert.deepEqual((await profiles.list()).profiles.map((p) => p.name), ["alpha", "keep"]);
  assert.equal(docker.state.volumes.has("t-acme--keep--profile"), true, "another made profile's volume is not touched");
  assert.deepEqual(await profiles.remove({ name: "shop" }), { name: "shop", removed: false });

  docker.state.removed.length = 0;
  docker.state.removedVolumes.length = 0;
  await assert.rejects(profiles.remove({ name: "alpha" }), (err) => err.code === "not_removable");
  await assert.rejects(profiles.remove({ name: "Bad Name" }), (err) => err.code === "bad_name");
  assert.deepEqual([docker.state.removed, docker.state.removedVolumes], [[], []]);
});

test("remove never deletes a volume of that name this product did not make as a profile", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  docker.state.volumes.set("t-acme--other--profile", { somebody: "else" });
  assert.deepEqual(await profiles.remove({ name: "other" }), { name: "other", removed: false });
  assert.deepEqual(docker.state.removedVolumes, []);
});

test("a profile another process made a moment ago is found when asked for by name, not only after the list refreshes", async () => {
  const docker = fakeDocker();
  let at = 0;
  const profiles = createBrowserProfiles(madeOpts(docker, { deps: { now: () => at } }));
  assert.equal((await profiles.list()).profiles.length, 1, "the broker's list is cached for a moment");
  docker.state.volumes.set("t-acme--late--profile", { [OWNER_LABEL]: "true", [TENANT_LABEL]: "acme", [PROFILE_LABEL]: "late", [CREATED_LABEL]: "true", [PORT_LABEL]: "19611" });
  assert.equal((await profiles.list()).profiles.length, 1);
  assert.deepEqual(await profiles.up({ name: "late" }), { name: "late", cdpUrl: "http://127.0.0.1:19611" });
});

test("a daemon that cannot be asked leaves the tenant's voices listed, and the made profiles it last reported", async () => {
  const docker = fakeDocker();
  let at = 0;
  const profiles = createBrowserProfiles(madeOpts(docker, { deps: { now: () => at } }));
  await profiles.create({ name: "shop" });
  assert.equal((await profiles.list()).profiles.length, 2);
  docker.listVolumes = async () => {
    throw new DockerError("daemon is down", { stderr: "Cannot connect to the Docker daemon" });
  };
  at = 60_000;
  assert.deepEqual((await profiles.list()).profiles.map((p) => p.name), ["alpha", "shop"]);
  assert.deepEqual((await createBrowserProfiles(madeOpts(docker)).list()).profiles.map((p) => p.name), ["alpha"], "before any answer there are the voices only");
});

test("the made profiles' volumes are read side by side, not one after the other: each read is a docker process a person waits for", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  for (const name of ["shop", "mail", "docs"]) await profiles.create({ name });
  let inFlight = 0;
  let peak = 0;
  const labels = docker.volumeLabels;
  docker.volumeLabels = async (name) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return labels(name);
  };
  const listed = await createBrowserProfiles(madeOpts(docker)).list();
  assert.deepEqual(listed.profiles.map((p) => p.name).sort(), ["alpha", "docs", "mail", "shop"]);
  assert.equal(peak, 3, "all three volumes were asked at once");
});

test("a screen's headers for a made profile the process has listed do not ask the daemon again, however old the list is; an unknown profile still has none", async () => {
  const docker = fakeDocker();
  let at = 0;
  const profiles = createBrowserProfiles(madeOpts(docker, { deps: { now: () => at } }));
  await profiles.create({ name: "shop" });
  await profiles.list();
  let asked = 0;
  const listVolumes = docker.listVolumes;
  docker.listVolumes = async (l) => (asked++, listVolumes(l));
  at = 60_000;
  assert.match((await profiles.screenHeaders("shop")).authorization, /^Bearer /);
  assert.equal(asked, 0, "no read of the daemon");
  assert.equal(await profiles.screenHeaders("nobody"), null);
});

test("importCookies refuses cookies a browser could not be given, before anything starts and without naming a value", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker);
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });
  const bad = [
    ["not a list", { name: "x" }],
    ["is not an object", ["sid"]],
    ["no name as text", [cookie({ name: 5 })]],
    ["an empty name", [cookie({ name: "" })]],
    ["a control character", [cookie({ value: "line\nbreak-SECRET" })]],
    ["a domain that is not", [cookie({ domain: "not a host" })]],
    ["a path that does not", [cookie({ path: "relative" })]],
    ["whether it is secure", [cookie({ secure: "yes" })]],
    ["a sameSite", [cookie({ sameSite: "Sometimes" })]],
    ["an expiry", [cookie({ expires: Number.NaN })]],
    ["more than 5000", Array.from({ length: 5001 }, () => cookie())],
  ];
  for (const [what, cookies] of bad) {
    await assert.rejects(profiles.importCookies({ name: "shop", cookies }), (err) => err.code === "bad_cookies" && err.message.includes(what) && !err.message.includes("SECRET"), what);
  }
  assert.equal(docker.state.runs.length, 0, "nothing was started for a refused list");
  assert.deepEqual(door.doors, []);
});

test("importCookies on a profile that is down starts it, sends the cookies through its door with its bearer, reads them back, and stops it", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker);
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });

  const result = await profiles.importCookies({ name: "shop", cookies: [cookie(), cookie({ name: "pref", domain: ".example.com" })] });
  const { cookies: stored, ...counts } = result;
  assert.ok(stored.length > 0 && stored.every((c) => !("value" in c)), "the whole store comes back as names, domains and expiry, never a value");
  assert.deepEqual(counts, { total: 2, landed: 2, rejectedDomains: [], domains: [{ domain: "app.example.com", count: 1 }, { domain: "example.com", count: 1 }] });
  assert.deepEqual(door.doors.map((d) => d.method), ["Storage.setCookies", "Storage.getCookies"]);
  assert.ok(door.doors.every((d) => d.running), "the browser was running when the cookies were sent");
  assert.ok(door.doors.every((d) => d.authorization === `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "shop" })}`));
  assert.deepEqual(docker.state.stopped.sort(), ["t-acme--shop", "t-acme--shop--egress"], "a profile that was down is down again, its store written by Chrome's own close");
  assert.deepEqual(await (async () => (await profiles.list()).profiles.find((p) => p.name === "shop").up)(), false);
});

test("importCookies leaves a profile that is already up running, and says what the browser holds, not what was sent", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker);
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });
  await profiles.up({ name: "shop" });
  const runs = docker.state.runs.length;

  await profiles.importCookies({ name: "shop", cookies: [cookie()] });
  assert.equal(docker.state.runs.length, runs);
  assert.deepEqual(docker.state.stopped, [], "somebody may be using it");
  // A browser that stored one cookie of two: the answer counts the store, not the call.
  const picky = madeOpts(docker);
  const realFetch = picky.fetchImpl;
  picky.fetchImpl = async (url, init) => {
    const out = await realFetch(url, init);
    if (init?.body && JSON.parse(init.body).method === "Storage.getCookies") return { ok: true, status: 200, json: async () => ({ result: { cookies: [{ name: "sid", domain: "app.example.com", path: "/" }] } }) };
    return out;
  };
  const partial = await createBrowserProfiles(picky).importCookies({ name: "shop", cookies: [cookie(), cookie({ name: "dropped", domain: "other.example" })] });
  assert.equal(partial.landed, 1);
  assert.deepEqual(partial.rejectedDomains, ["other.example"]);
});

test("importCookies into a profile that does not exist is refused, and a browser image without the cookie door says to rebuild it", async () => {
  const docker = fakeDocker();
  const profiles = createBrowserProfiles(madeOpts(docker));
  await assert.rejects(profiles.importCookies({ name: "ghost", cookies: [cookie()] }), /no profile "ghost"/);

  const old = createBrowserProfiles(madeOpts(docker, { doorStatus: 404 }));
  await old.create({ name: "shop" });
  await assert.rejects(old.importCookies({ name: "shop", cookies: [cookie()] }), /older than the cookie import: rebuild the image/);
  assert.deepEqual(docker.state.stopped.sort(), ["t-acme--shop", "t-acme--shop--egress"], "a profile started for a failed import is stopped again");
});

test("importCookies keeps off a profile a person holds the screen of", async () => {
  const docker = fakeDocker();
  const { calls, options } = withDoor(docker, async (path) => ({ status: 200, body: path === "/screen" ? { ok: true, open: true, clients: 0 } : { result: {} } }));
  const profiles = createBrowserProfiles(options);
  await profiles.up({ name: "alpha" });
  await assert.rejects(profiles.importCookies({ name: "alpha", cookies: [{ name: "sid", value: "v", domain: "example.com", path: "/", secure: true, httpOnly: true }] }), { code: "profile_busy" });
  assert.ok(calls.every((c) => c.path === "/screen"), "nothing was sent into the browser");
});

/**
 * A process with no Docker access (the escalation service, the dispatch server on the compose profile): the daemon answers nothing, the browsers
 * answer on their loopback ports as they do for everyone, and the broker says which profiles were made.
 */
function withoutDocker({ made, running = [19610] }) {
  const docker = fakeDocker();
  const unreachable = async () => {
    throw new DockerError("docker volume failed: no such host", { stderr: "Cannot connect to the Docker daemon" });
  };
  docker.listVolumes = unreachable;
  docker.volumeLabels = unreachable;
  const calls = [];
  const asked = { broker: 0 };
  return {
    calls,
    asked,
    options: opts(docker, {
      config: madeConfig,
      madeViaBroker: async () => {
        asked.broker++;
        return typeof made === "function" ? made() : made;
      },
      fetchImpl: async (url, init = {}) => {
        const { port, pathname } = new URL(url);
        if (pathname === "/health") return { ok: running.includes(Number(port)) };
        calls.push({ port: Number(port), path: pathname, body: JSON.parse(init.body), authorization: init.headers.authorization });
        return { ok: true, status: 200, json: async () => ({ ok: true, open: true }) };
      },
    }),
  };
}

test("a made profile is handed off from a process that cannot reach Docker, through the broker's answer and the profile's own bearer", async () => {
  const { calls, options } = withoutDocker({ made: [{ name: "shop", port: 19610, purpose: "orders" }] });
  const profiles = createBrowserProfiles(options);
  assert.deepEqual((await profiles.list()).profiles.map((p) => [p.name, p.up]), [["alpha", false], ["shop", true]], "the made profile is listed beside the voices, and up");

  const out = await profiles.handoff({ profile: "shop", reason: "log in", url: "https://app.example.com/" });
  assert.equal(out.url, "http://127.0.0.1:19610/websockify");
  assert.deepEqual(calls.map((c) => [c.port, c.path, c.body.action]), [[19610, "/screen", "open"]]);
  assert.equal(calls[0].authorization, `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "shop" })}`);

  await profiles.handoffEnd({ profile: "shop" });
  assert.equal(calls[1].body.action, "close");
  assert.ok(await profiles.screenDriver("shop"), "the full-screen fit reaches a made profile too");
  assert.equal(await profiles.has("shop"), true);
});

test("a profile nobody made is still refused with the name, and a broker that cannot be asked is said so instead of reading as a missing profile", async () => {
  const { options } = withoutDocker({ made: [{ name: "shop", port: 19610 }] });
  await assert.rejects(createBrowserProfiles(options).handoff({ profile: "nobody", reason: "x" }), /no profile "nobody"/);

  const down = withoutDocker({ made: () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8322"); } });
  const profiles = createBrowserProfiles(down.options);
  await assert.rejects(profiles.handoff({ profile: "shop", reason: "x" }), /the browser broker could not be asked either \(connect ECONNREFUSED/);
  assert.deepEqual((await profiles.list()).profiles.map((p) => p.name), ["alpha"], "the voices stay listed with nothing to ask");
});

test("the broker's answer is held to the shape of a made profile: a voice's name, a bad port or a bad name add nothing", async () => {
  const { options } = withoutDocker({ made: [{ name: "alpha", port: 19699 }, { name: "bad name", port: 19611 }, { name: "low", port: 80 }, { name: "shop", port: 19610 }] });
  const profiles = createBrowserProfiles(options);
  assert.deepEqual((await profiles.list()).profiles.map((p) => [p.name, p.cdpUrl]), [["alpha", "http://127.0.0.1:19601"], ["shop", "http://127.0.0.1:19610"]]);
});

test("the broker is not asked while the daemon answers", async () => {
  const docker = fakeDocker();
  let asked = 0;
  const profiles = createBrowserProfiles(madeOpts(docker, { deps: { madeViaBroker: async () => { asked++; return [{ name: "ghost", port: 19611 }]; } } }));
  await profiles.create({ name: "shop" });
  assert.deepEqual((await profiles.list()).profiles.map((p) => p.name), ["alpha", "shop"]);
  assert.equal(asked, 0);
  assert.deepEqual(await profiles.listMade(), [{ name: "shop", port: 19610, purpose: "Created from Settings" }], "what the broker hands out is the daemon's own labels");
});

test("readSession does not start a profile that is down, and on one that is up reads names, domains and expiry through its door, never a value", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker);
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });
  assert.deepEqual(await profiles.readSession({ name: "shop" }), { up: false, cookies: [], pages: [] });
  assert.equal(docker.state.runs.length, 0, "nothing was started to look");
  assert.deepEqual(door.doors, []);

  await profiles.up({ name: "shop" });
  door.store.set("app.example.com|sid|/", cookie({ value: "SECRET-VALUE", expires: 1900000000 }));
  const read = await profiles.readSession({ name: "shop" });
  assert.equal(read.up, true);
  assert.deepEqual(read.cookies, [{ domain: "app.example.com", name: "sid", path: "/", secure: true, httpOnly: true, expires: 1900000000 }]);
  assert.ok(!JSON.stringify(read).includes("SECRET-VALUE"));
  assert.ok(door.doors.every((d) => d.authorization === `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "shop" })}`));
  await assert.rejects(profiles.readSession({ name: "ghost" }), /no profile "ghost"/);
});

test("closePages does not start a profile that is down, and on one that is up closes through its door only the tabs carrying the flow's state", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker);
  const state = "k3f9x0aB7q-Zr_1w";
  const tabs = [
    { targetId: "mine", type: "page", url: "https://example.com/" },
    { targetId: "redirect", type: "page", url: `http://localhost:8123/oauth2callback?state=${state}&code=x` },
    { targetId: "sign-in", type: "page", url: `https://accounts.google.com/v3/signin?continue=${encodeURIComponent(`https://accounts.google.com/o/oauth2/auth?state=${state}`)}` },
    { targetId: "chooser", type: "page", url: "https://accounts.google.com/AccountChooser" },
  ];
  const closed = [];
  const asked = [];
  const answer = door.fetchImpl;
  door.fetchImpl = async (url, init = {}) => {
    const call = new URL(url).pathname === "/cdp" ? JSON.parse(init.body) : null;
    if (call?.method === "Target.getTargets") return { ok: true, status: 200, json: async () => ({ result: { targetInfos: tabs } }) };
    if (call?.method === "Target.closeTarget") {
      asked.push(init.headers.authorization);
      closed.push(call.params.targetId);
      return { ok: true, status: 200, json: async () => ({ result: { success: true } }) };
    }
    return answer(url, init);
  };
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });
  assert.deepEqual(await profiles.closePages({ name: "shop", state }), { up: false, closed: 0 });
  assert.equal(docker.state.runs.length, 0, "nothing was started to close a tab");
  assert.deepEqual(closed, []);

  await profiles.up({ name: "shop" });
  assert.deepEqual(await profiles.closePages({ name: "shop", state }), { up: true, closed: 2 });
  assert.deepEqual(closed, ["redirect", "sign-in"]);
  assert.ok(asked.every((a) => a === `Bearer ${deriveToken(MASTER, { tenantId: "acme", profile: "shop" })}`));
  await assert.rejects(profiles.closePages({ name: "ghost", state }), /no profile "ghost"/);
});

test("closePages says to rebuild the image when the front refuses the command", async () => {
  const docker = fakeDocker();
  const door = madeOpts(docker, { doorStatus: 403 });
  const profiles = createBrowserProfiles(door);
  await profiles.create({ name: "shop" });
  await profiles.up({ name: "shop" });
  await assert.rejects(profiles.closePages({ name: "shop", state: "k3f9x0aB7q-Zr_1w" }), /rebuild the image/);
});

test("a profile listed in containerBrowser.headed starts with BROWSER_HEADED, one that is not does not, and flipping it replaces only the browser, keeping the volumes", async () => {
  const docker = fakeDocker();
  const plain = createBrowserProfiles(opts(docker));
  await plain.up({ name: "alpha" });
  assert.ok(!flags(runOf(docker, "t-acme--alpha")[0].args, "-e").includes("BROWSER_HEADED=1"));
  const volumes = [...docker.state.createdVolumes];

  await createBrowserProfiles(opts(docker, { config: { ...config, headed: ["alpha"] } })).up({ name: "alpha" });
  const runs = runOf(docker, "t-acme--alpha");
  assert.equal(runs.length, 2, "the setting is part of the container's spec");
  assert.ok(flags(runs[1].args, "-e").includes("BROWSER_HEADED=1"));
  assert.deepEqual(docker.state.removed, ["t-acme--alpha"]);
  assert.equal(runOf(docker, "t-acme--alpha--egress").length, 1, "the sidecar is not touched");
  assert.deepEqual([...docker.state.createdVolumes], volumes, "the profile's cookies stay");
});
