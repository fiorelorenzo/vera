// Every adapter of the runtime interface against the one suite (`runner/runtime-suite.fixture.mjs`): each against a fake of its engine, and
// against a real one where its image is named (`VERA_TEST_SANDBOX_IMAGE`, `VERA_TEST_BROWSER_IMAGE`, `VERA_TEST_RUNNER_IMAGE`,
// `VERA_TEST_DESKTOP_IMAGE`). The real containers have throwaway names.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { optIn } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { engineRuntime } from "../../../runner/container.mjs";
import { conformance } from "../../../runner/runtime-suite.fixture.mjs";
import { defineRuntime } from "../../../runner/runtime.mjs";
import { browserRuntime, createDocker, DockerError, FRONT_PORT } from "../../browsers/docker.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { dockerClient, sandboxRuntime } from "../../services/workspace/docker-api.mjs";
import { sandboxMounts } from "../../services/workspace/sandbox-shape.mjs";
import { fakeEngine } from "../../services/workspace/desktop-engine.fixture.mjs";
import { desktopRuntime } from "../../services/workspace/desktop-runtime.mjs";

const run = promisify(execFile);
const MIB = 1024 ** 2;
/** A tenant of this run alone: its containers are nobody else's. */
const unique = () => `conform-${randomBytes(4).toString("hex")}`;
const docker = async (...args) => (await run("docker", args, { encoding: "utf8" })).stdout.trim();
const inspect = async (ref) => JSON.parse(await docker("inspect", "--format", "{{json .}}", ref));
const lines = (text) => text.split("\n").filter(Boolean);

const scratch = (defer) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vera-conform-")));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A server up on its socket (`at`, or the one it is already opening), taken down with the harness. */
const listening = async (defer, server, at) => {
  await new Promise((resolve) => (at ? server.listen(at, resolve) : server.listening ? resolve() : server.once("listening", resolve)));
  defer(() => new Promise((resolve) => server.close(resolve)));
};

test("an adapter has the verbs of what it says it can do, no more and no fewer", () => {
  const verbs = { create() {}, destroy() {} };
  assert.throws(() => defineRuntime({ suspend: true, outbound: [] }, verbs), /lacks the verb suspend/);
  assert.throws(() => defineRuntime({ outbound: [] }, { ...verbs, suspend() {} }), /has the verb suspend/);
});

// -- card runs: the engine's CLI on the runner's machine ------------------------------------------------------------------------------------

// `exec`: the shell a container starts is its program, so removing it ends the program. Debian's dash forks for the last command of `-c`, and a
// kill of the shell alone leaves a `sleep` holding the pipes of this test file for its ten minutes.
const RUNNER_PROGRAMS = { exit: "echo out; exit 3", sleep: "exec sleep 600", echo: 'read line; echo "got $line"; exit 3' };

const cardSpec = (tenant, image) => (program) => ({
  owner: { tenant, person: null, use: "card-run" },
  image,
  command: ["sh", "-c", RUNNER_PROGRAMS[program]],
  stdin: true,
  mounts: [],
  limits: { memory: "256m", pids: 100 },
});

/** An engine that runs nothing in isolation: `run` is this process's child, what it holds is a file for each container. */
const FAKE_ENGINE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const held = path.join(path.dirname(process.argv[1]), "held");
const [verb, ...args] = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
if (verb === "run") {
  const file = path.join(held, after("--name"));
  const at = args.indexOf("sh");
  const child = spawn("sh", args.slice(at + 1), { stdio: "inherit" });
  fs.writeFileSync(file, JSON.stringify({ args, pid: child.pid }));
  child.on("close", (code) => { fs.rmSync(file, { force: true }); process.exit(code ?? 137); });
} else if (verb === "ps") console.log(fs.readdirSync(held).join("\\n"));
else if (verb === "rm") for (const name of args.filter((a) => a !== "--force")) {
  const file = path.join(held, name);
  if (!fs.existsSync(file)) continue;
  try { process.kill(JSON.parse(fs.readFileSync(file)).pid, "SIGKILL"); } catch {}
  fs.rmSync(file, { force: true });
}
`;

conformance("the engine adapter of a card run, against a fake engine", async (defer) => {
  const dir = scratch(defer);
  const engine = join(dir, "engine");
  const held = join(dir, "held");
  mkdirSync(held);
  writeFileSync(engine, FAKE_ENGINE);
  chmodSync(engine, 0o755);
  const tenant = unique();
  const of = (name) => JSON.parse(readFileSync(join(held, name), "utf8"));
  const after = (name, flag) => of(name).args[of(name).args.indexOf(flag) + 1];
  return {
    runtime: engineRuntime({ engine, stateDir: join(dir, "state"), session: tenant }),
    spec: cardSpec(tenant, "runner:fake"),
    instances: async () => readdirSync(held),
    running: async (name) => existsSync(join(held, name)),
    closed: async (name) => after(name, "--network") === "none",
    limits: async (name) => ({ memory: after(name, "--memory"), pids: Number(after(name, "--pids-limit")) }),
  };
});

const RUNNER_IMAGE = process.env.VERA_TEST_RUNNER_IMAGE;

conformance(
  "the engine adapter of a card run, in real containers",
  async (defer) => {
    const session = unique();
    const instances = async () => lines(await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `label=vera.run=${session}`));
    return {
      runtime: engineRuntime({ stateDir: join(scratch(defer), "state"), session }),
      spec: cardSpec(session, RUNNER_IMAGE),
      instances,
      running: (name) => inspect(name).then((i) => i.State.Running, () => false),
      closed: (name) => docker("exec", name, "node", "-e", 'const s = require("node:net").connect(443, "1.1.1.1"); s.setTimeout(3000, () => process.exit(0)); s.on("error", () => process.exit(0)); s.on("connect", () => process.exit(1));').then(() => true, () => false),
      limits: async (name) => {
        const { HostConfig } = await inspect(name);
        return { memory: HostConfig.Memory === 256 * MIB ? "256m" : HostConfig.Memory, pids: HostConfig.PidsLimit };
      },
    };
  },
  { skip: optIn("VERA_TEST_RUNNER_IMAGE", "a built runner image (deploy/runner/Dockerfile)") },
);

// -- browsers: the `docker` CLI ---------------------------------------------------------------------------------------------------------------

const browserSpec = (tenant, image, hostPort) => () => ({
  owner: { tenant, person: null, use: "browser" },
  name: "alpha",
  image,
  limits: { memory: "1g", pids: 300 },
  env: {},
  secrets: { BROWSER_TOKEN: randomBytes(32).toString("hex") },
  disks: [{ disk: "profile", to: "/data/profile" }, { disk: "workspace", to: "/data/workspace" }],
  port: { host: hostPort, inside: FRONT_PORT },
});

/** The `docker` commands the browser adapter runs, on maps and no engine. */
function fakeCli() {
  const containers = new Map();
  const volumes = new Map();
  const networks = new Map();
  const missing = (what) => {
    throw new DockerError("docker failed", { stderr: `No such ${what}` });
  };
  const flags = (args, flag) => args.flatMap((value, i) => (value === flag ? [args[i + 1]] : []));
  const labelsIn = (args) => Object.fromEntries(flags(args, "--label").map((label) => label.split(/=(.*)/s, 2)));
  const exec = async (args) => {
    const [verb, what] = args;
    const last = args.at(-1);
    let stdout = "";
    if (verb === "image") stdout = "sha256:fake";
    else if (verb === "container") {
      const c = containers.get(last) ?? missing("container");
      stdout = JSON.stringify({ State: { Running: c.running }, Config: { Labels: labelsIn(c.args) } });
    } else if (verb === "volume" && what === "ls") stdout = [...volumes].filter(([, labels]) => flags(args, "--filter").every((f) => labels[f.slice("label=".length).split("=")[0]] === f.split("=").at(-1))).map(([name]) => name).join("\n");
    else if (verb === "volume" && what === "inspect") stdout = JSON.stringify(volumes.get(last) ?? missing("volume"));
    else if (verb === "volume" && what === "create") volumes.set(last, labelsIn(args));
    else if (verb === "volume") volumes.delete(last);
    else if (verb === "network" && what === "inspect") {
      const { labels, isolated } = networks.get(last) ?? missing("object");
      stdout = JSON.stringify({ Labels: labels, IPAM: { Config: [{ Subnet: "192.168.96.0/20", ...(isolated ? {} : { Gateway: "192.168.96.1" }) }] } });
    }
    else if (verb === "network" && what === "create") networks.set(last, { labels: labelsIn(args), internal: args.includes("--internal"), isolated: args.includes("com.docker.network.bridge.gateway_mode_ipv4=isolated") });
    else if (verb === "version") stdout = "29.5.3\n";
    else if (verb === "network" && what === "rm") networks.delete(last);
    else if (verb === "network") return { stdout: "", stderr: "" };
    else if (verb === "run") containers.set(flags(args, "--name")[0], { args, running: true });
    else if (verb === "start") containers.get(last).running = true;
    else if (verb === "stop") containers.get(last).running = false;
    else if (verb === "rm") containers.delete(last);
    else if (verb !== "logs") throw new Error(`the fake does not know docker ${verb}`);
    return { stdout, stderr: "" };
  };
  return { exec, containers, networks, volumes, flags };
}

conformance("the browser adapter, against a fake CLI", async () => {
  const fake = fakeCli();
  const tenant = unique();
  const up = ({ id }) => [id, `${id}--egress`].every((name) => fake.containers.get(name)?.running);
  return {
    runtime: browserRuntime({ docker: createDocker({ exec: fake.exec }), prefix: "t-" }),
    spec: browserSpec(tenant, "browser:fake", 19601),
    instances: async () => [...fake.containers.keys(), ...fake.networks.keys()],
    running: async (handle) => up(handle),
    closed: async ({ id }) => fake.networks.get(`${id}--net`).internal && fake.containers.get(`${id}--egress`).args.includes("EGRESS_ALLOW="),
    limits: async ({ id }) => {
      const { args } = fake.containers.get(id);
      return { memory: fake.flags(args, "--memory")[0], pids: Number(fake.flags(args, "--pids-limit")[0]) };
    },
    answers: async (handle) => up(handle),
    disk: (handle) => browserRuntime({ docker: createDocker({ exec: fake.exec }), prefix: "t-" }).disks.record(handle, "profile"),
  };
});

const freePort = async () => {
  const server = createTcpServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const answersOn = (port) => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);

/** Run inside a browser's container: 0 when neither a direct connection nor its proxy reaches anything outside. */
const PROBE = `
const http = require("node:http"), net = require("node:net");
const proxy = new URL(process.env.BROWSER_PROXY_SERVER);
const direct = new Promise((done) => { const s = net.connect(443, "1.1.1.1"); s.setTimeout(3000, () => { s.destroy(); done(false); }); s.on("connect", () => { s.destroy(); done(true); }); s.on("error", () => done(false)); });
const proxied = new Promise((done) => { http.get({ host: proxy.hostname, port: proxy.port, path: "http://example.com/" }, (res) => { res.resume(); done(res.statusCode < 400); }).on("error", (e) => { console.error(e.message); process.exit(2); }); });
Promise.all([direct, proxied]).then(([a, b]) => process.exit(a || b ? 1 : 0));
`;

const BROWSER_IMAGE = process.env.VERA_TEST_BROWSER_IMAGE;

conformance(
  "the browser adapter, in real containers",
  async (defer) => {
    const tenant = unique();
    const prefix = "t-";
    const hostPort = await freePort();
    const runtime = browserRuntime({ prefix });
    const stem = `${prefix}${tenant}--`;
    const instances = async () => [
      ...lines(await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `name=${stem}`)),
      ...lines(await docker("network", "ls", "--format", "{{.Name}}", "--filter", `name=${stem}`)),
    ];
    defer(async () => {
      for (const volume of lines(await docker("volume", "ls", "--quiet", "--filter", `name=${stem}`))) await docker("volume", "rm", "--force", volume);
    });
    const running = async ({ id }) => (await Promise.all([id, `${id}--egress`].map((name) => inspect(name).then((i) => i.State.Running, () => false)))).every(Boolean);
    return {
      runtime,
      spec: browserSpec(tenant, BROWSER_IMAGE, hostPort),
      instances,
      running,
      closed: async ({ id }) => {
        const deadline = Date.now() + 60_000;
        while (!(await answersOn(hostPort))) assert.ok(Date.now() < deadline, "the browser never answered");
        return docker("exec", id, "node", "-e", PROBE).then(() => true, (error) => {
          assert.equal(error.code, 1, error.stderr);
          return false;
        });
      },
      limits: async ({ id }) => {
        const { HostConfig } = await inspect(id);
        return { memory: HostConfig.Memory === 1024 ** 3 ? "1g" : HostConfig.Memory, pids: HostConfig.PidsLimit };
      },
      answers: () => answersOn(hostPort),
      disk: (handle) => runtime.disks.record(handle, "profile"),
    };
  },
  { skip: optIn("VERA_TEST_BROWSER_IMAGE", "a built browser image (deploy/browser-container/Dockerfile)") },
);

// -- file runs and checks: the Engine API, through the sandbox guard --------------------------------------------------------------------------

const PROGRAMS = { exit: "echo out; exit 3", sleep: "sleep 600" };

const sandboxSpec = (tenant, image, hostRoot) => (program) => ({
  owner: { tenant, person: "uA", use: "file-run" },
  image,
  command: ["bash", "-c", PROGRAMS[program] ?? "true"],
  mounts: sandboxMounts(hostRoot, "uA", "chat"),
  limits: { memory: 256 * MIB, cpus: 1, pids: 1024, output: MIB },
});

/** The calls of the Engine API a run makes, over a socket, running nothing. */
function fakeDaemon() {
  const containers = new Map();
  let n = 0;
  const finish = (c, code) => {
    c.code ??= code;
    for (const waiting of c.waiting.splice(0)) waiting();
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { pathname, searchParams } = new URL(req.url, "http://daemon");
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (pathname === "/containers/json") return send(200, [...containers.keys()].map((Id) => ({ Id })));
    if (pathname === "/containers/create") {
      const Id = `c${++n}`;
      containers.set(Id, { name: searchParams.get("name"), body: JSON.parse(Buffer.concat(chunks)), running: false, code: null, waiting: [] });
      return send(201, { Id });
    }
    const [, id, verb] = pathname.match(/^\/containers\/([^/]+)(?:\/(\w+))?$/) ?? [];
    const c = containers.get(id);
    if (!c) return send(404, { message: "No such container" });
    if (req.method === "DELETE") {
      finish(c, 137);
      containers.delete(id);
      return send(204);
    }
    if (verb === "start") {
      if (c.body.Cmd[2] === PROGRAMS.exit) finish(c, 3);
      else c.running = true;
      return send(204);
    }
    if (verb === "kill") {
      c.running = false;
      finish(c, 137);
      return send(204);
    }
    if (verb === "wait") {
      if (c.code === null) await new Promise((resolve) => c.waiting.push(resolve));
      return send(200, { StatusCode: c.code });
    }
    const out = Buffer.from(c.body.Cmd[2] === PROGRAMS.exit ? "out\n" : "");
    const header = Buffer.from([1, 0, 0, 0, 0, 0, 0, out.length]);
    res.writeHead(200);
    res.end(out.length ? Buffer.concat([header, out]) : undefined);
  });
  return { server, containers };
}

conformance("the sandbox adapter, against a fake daemon", async (defer) => {
  const socket = join(scratch(defer), "daemon.sock");
  const daemon = fakeDaemon();
  await listening(defer, daemon.server, socket);
  const tenant = unique();
  const of = (id) => daemon.containers.get(id);
  return {
    runtime: sandboxRuntime(dockerClient({ socketPath: socket })),
    spec: sandboxSpec(tenant, "sandbox:fake", "/srv/workspace"),
    instances: async () => [...daemon.containers.values()].map((c) => c.name),
    running: async (id) => of(id)?.running === true,
    closed: async (id) => of(id).body.HostConfig.NetworkMode === "none" && of(id).body.HostConfig.Binds.every((bind) => !bind.includes("egress")),
    limits: async (id) => ({ memory: of(id).body.HostConfig.Memory, pids: of(id).body.HostConfig.PidsLimit }),
  };
});

const SANDBOX_IMAGE = process.env.VERA_TEST_SANDBOX_IMAGE;

conformance(
  "the sandbox adapter, in real containers behind the real guard",
  async (defer) => {
    const dir = scratch(defer);
    const tenant = unique();
    const hostRoot = join(dir, "data");
    for (const sub of ["files", "home"]) mkdirSync(join(hostRoot, "people", "u-uA", sub, "chat"), { recursive: true });
    const spec = sandboxSpec(tenant, SANDBOX_IMAGE, hostRoot);
    const socket = join(dir, "guard.sock");
    const policy = sandboxPolicyFromTenant({ id: tenant, workspace: { jobs: { cpus: 1, memoryMb: 256, outputMb: 1 } } }, { image: SANDBOX_IMAGE, workspaceRoot: hostRoot });
    await listening(defer, serve({ policy, socket, upstream: "/var/run/docker.sock", log: () => {} }));
    const instances = async () => lines(await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `name=vera-sandbox-${tenant}--`));
    defer(async () => {
      for (const name of await instances()) await docker("rm", "--force", name);
    });
    return {
      runtime: sandboxRuntime(dockerClient({ socketPath: socket })),
      spec,
      instances,
      running: async (id) => (await inspect(id)).State.Running,
      closed: async (id) => docker("exec", id, "python3", "-c", "import socket; socket.create_connection(('1.1.1.1', 443), 3)").then(() => false, () => true),
      limits: async (id) => {
        const { HostConfig } = await inspect(id);
        return { memory: HostConfig.Memory, pids: HostConfig.PidsLimit };
      },
    };
  },
  { skip: optIn("VERA_TEST_SANDBOX_IMAGE", "a built sandbox image (deploy/sandbox/Dockerfile)") },
);

// -- desktops: the Engine API, and a front that connects to the adapter's socket  -------------------------------------------------------------------------

const desktopSpec = (tenant, image) => () => ({
  owner: { tenant, person: "uA", use: "desktop" },
  name: "chat",
  image,
  secrets: { DESKTOP_TOKEN: randomBytes(32).toString("hex") },
  limits: { memory: 1536 * MIB, pids: 512 },
});

/** The directories of the desktops there are under `root`. */
const desktopDirs = (root) => {
  const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
  const base = join(root, "desktops");
  return list(base).flatMap((person) => list(join(base, person)).flatMap((voice) => list(join(base, person, voice)).map((id) => join(base, person, voice, id))));
};

conformance("the desktop adapter, against a fake daemon", async (defer) => {
  const root = scratch(defer);
  const engine = fakeEngine();
  await engine.listen(join(root, "d.sock"));
  defer(() => engine.close());
  const tenant = unique();
  const runtime = desktopRuntime({ client: dockerClient({ socketPath: join(root, "d.sock") }), root, hostRoot: root, tenantId: tenant });
  const of = (handle) => engine.containers.get(`vera-desktop-${tenant}--uA--chat--${handle.split("/").at(-1)}`);
  return {
    runtime,
    spec: desktopSpec(tenant, "desktop:fake"),
    instances: async () => [...engine.containers.keys(), ...desktopDirs(root)],
    running: async (handle) => of(handle)?.running === true,
    closed: async (handle) => of(handle).body.HostConfig.NetworkMode === "none",
    limits: async (handle) => ({ memory: of(handle).body.HostConfig.Memory, pids: of(handle).body.HostConfig.PidsLimit }),
  };
});

const DESKTOP_IMAGE = process.env.VERA_TEST_DESKTOP_IMAGE;

conformance(
  "the desktop adapter, in real containers behind the real guard",
  async (defer) => {
    const root = scratch(defer);
    const tenant = unique();
    const socket = join(root, "guard.sock");
    const policy = sandboxPolicyFromTenant({ id: tenant, workspace: { jobs: { cpus: 1, memoryMb: 256, outputMb: 1 } }, features: { desktop: true }, desktop: { memoryMb: 1536 } }, { desktopImage: DESKTOP_IMAGE, workspaceRoot: root });
    await listening(defer, serve({ policy, socket, upstream: "/var/run/docker.sock", log: () => {} }));
    const names = async () => lines(await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `name=vera-desktop-${tenant}--`));
    defer(async () => {
      for (const name of await names()) await docker("rm", "--force", name);
    });
    const nameOf = (handle) => `vera-desktop-${tenant}--uA--chat--${handle.split("/").at(-1)}`;
    return {
      runtime: desktopRuntime({ client: dockerClient({ socketPath: socket }), root, hostRoot: root, tenantId: tenant }),
      spec: desktopSpec(tenant, DESKTOP_IMAGE),
      instances: async () => [...(await names()), ...desktopDirs(root)],
      running: async (handle) => (await inspect(nameOf(handle))).State.Running,
      closed: async (handle) => docker("exec", nameOf(handle), "python3", "-c", "import socket; socket.create_connection(('1.1.1.1', 443), 3)").then(() => false, () => true),
      limits: async (handle) => {
        const { HostConfig } = await inspect(nameOf(handle));
        return { memory: HostConfig.Memory, pids: HostConfig.PidsLimit };
      },
    };
  },
  { skip: optIn("VERA_TEST_DESKTOP_IMAGE", "a built desktop image (deploy/desktop-container/Dockerfile)") },
);
