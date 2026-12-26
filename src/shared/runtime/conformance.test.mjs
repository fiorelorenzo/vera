// Every adapter of the runtime interface against the one suite (`runner/runtime-suite.fixture.mjs`): each against a fake of its engine, and
// against a real one where its image is named (`VERA_TEST_SANDBOX_IMAGE`). The real containers have throwaway names.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { optIn } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { conformance } from "../../../runner/runtime-suite.fixture.mjs";
import { defineRuntime } from "../../../runner/runtime.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { dockerClient, sandboxRuntime } from "../../services/workspace/docker-api.mjs";
import { sandboxMounts } from "../../services/workspace/sandbox-shape.mjs";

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
