// The `sandbox-run` row against the real workspace tools and the real run logic, with a daemon that is only faked at its socket: what the row says when each part of the sandbox is broken.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { checkSandboxRun } from "./lib/doctor-sandbox.mjs";
import { createWorkspace } from "../services/workspace/workspace.mjs";
import { createSandbox } from "../services/workspace/sandbox.mjs";
import { createTools } from "../services/workspace/tools.mjs";
import { DockerError, sandboxRuntime } from "../services/workspace/docker-api.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { IDENTITY_HEADER, verifyIdentity } from "../secrets/identity.mjs";
import { needsProc } from "../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

testIdentity("t");
const JOBS = { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 8192 };
const IMAGE = "registry.example/vera-sandbox@sha256:" + "b".repeat(64);
const OK_OUT = "vera-doctor-sandbox-ok\n";

function fakeDocker({ create, stdout = OK_OUT, stderr = "", code = 0 } = {}) {
  return {
    async create() {
      if (create) throw create;
      return "c1";
    },
    async start() {},
    async wait() {
      return code;
    },
    async kill() {},
    async logs() {
      return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), stdoutBytes: stdout.length, stderrBytes: stderr.length };
    },
    async remove() {},
    async labelled() {
      return [];
    },
  };
}

/** The workspace service's MCP face on a loopback port: the real tools over the real sandbox, signed identity checked as the service does. */
async function start(t, { docker = fakeDocker(), egress = null, quotaBytes, prepare } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-sandbox-"));
  mkdirSync(join(dir, "clients", "t"), { recursive: true });
  writeFileSync(join(dir, "clients", "t", "workspace.token"), "right\n");
  const workspace = createWorkspace({ dir: join(dir, "ws"), ...(quotaBytes ? { quotaBytes } : {}) });
  const sandbox = createSandbox({ workspace, runs: sandboxRuntime(docker), tenantId: "t", image: IMAGE, hostRoot: "/srv/host/workspace", jobs: JOBS, egress });
  const tools = createTools({
    workspace,
    sandbox,
    authorize: (headers) => {
      const v = verifyIdentity(headers[IDENTITY_HEADER], readServiceIdentityKey("t"), { aud: "workspace", signers: ["operator"] });
      return v.ok && headers.authorization === "Bearer right" ? { ok: true, caller: { userId: "uA", voice: v.identity.voice, email: "owner@example.com" } } : { ok: false, reason: "no identity" };
    },
    authorizeFiles: () => ({ ok: false, reason: "no identity" }),
  });
  await prepare?.(createWorkspace({ dir: join(dir, "ws") }));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const msg = JSON.parse(body || "{}");
      res.setHeader("content-type", "application/json");
      if (msg.method === "notifications/initialized") return res.writeHead(202).end();
      if (msg.method === "tools/call") {
        const r = await tools.call(msg.params.name, msg.params.arguments, { headers: req.headers });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: r.isError, content: [{ type: "text", text: r.text }] } }));
      }
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspaceServer = { name: "workspace", auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" }, transport: { kind: "streamable-http", url: `http://127.0.0.1:${server.address().port}/mcp` } };
  const tenant = { id: "t", access: { owner: "owner@example.com" }, features: { workspace: true }, credentials: { WORKSPACE_API_KEY: "workspace.token" }, deploy: {}, servers: [workspaceServer], voices: [{ id: "chat", servers: [] }, { id: "work", servers: ["workspace"] }] };
  return { tenant, clientsDir: join(dir, "clients") };
}

test("on a healthy installation the row passes", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const row = await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(row.status, "pass", row.reason);
});

test("a missing sandbox image fails naming the image", { skip: NO_PROC }, async (t) => {
  const s = await start(t, { docker: fakeDocker({ create: new DockerError(404, "No such image: registry.example/vera-sandbox") }) });
  const row = await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(row.status, "fail");
  assert.match(row.reason, /^image: .*No such image/);
});

test("a stopped guard fails naming the guard, and so does a policy it refuses the run under", { skip: NO_PROC }, async (t) => {
  const down = await start(t, { docker: fakeDocker({ create: Object.assign(new Error("connect ECONNREFUSED /run/docker-guard/docker.sock"), { code: "ECONNREFUSED" }) }) });
  const stopped = await checkSandboxRun(down.tenant, { clientsDir: down.clientsDir });
  assert.equal(stopped.status, "fail");
  assert.match(stopped.reason, /^guard: .*ECONNREFUSED/);
  const refused = await start(t, { docker: fakeDocker({ create: new DockerError(403, "docker-guard: the sandbox policy has no image") }) });
  const row = await checkSandboxRun(refused.tenant, { clientsDir: refused.clientsDir });
  assert.match(row.reason, /^guard: .*docker-guard: the sandbox policy/);
});

test("an image without the baked libraries fails naming the image", { skip: NO_PROC }, async (t) => {
  const s = await start(t, { docker: fakeDocker({ stdout: "", stderr: "Traceback\nModuleNotFoundError: No module named 'pandas'\n", code: 1 }) });
  const row = await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(row.status, "fail");
  assert.match(row.reason, /^image: .*import a baked library.*pandas/);
});

test("a run that went without its network fails naming the egress", { skip: NO_PROC }, async (t) => {
  const egress = { root: "/run/egress", control: { ensure: async () => ({ ok: false, error: "the egress service does not answer" }) } };
  const s = await start(t, { egress });
  const row = await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(row.status, "fail");
  assert.match(row.reason, /^egress: none for this run: the egress service does not answer/);
});

test("a person at their storage quota fails naming the quota", { skip: NO_PROC }, async (t) => {
  const s = await start(t, {
    quotaBytes: 10,
    prepare: (workspace) => workspace.write({ userId: "uA", voice: "work" }, { path: "big.txt", content: "x".repeat(100) }),
  });
  const row = await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(row.status, "fail");
  assert.match(row.reason, /^quota: /);
});

test("the row is skipped when the workspace is off or the run is offline, and a run in flight does not hold the event loop", async (t) => {
  const s = await start(t);
  assert.equal((await checkSandboxRun({ ...s.tenant, features: { workspace: false } }, { clientsDir: s.clientsDir })).status, "skipped");
  assert.equal((await checkSandboxRun(s.tenant, { clientsDir: s.clientsDir, offline: true })).status, "skipped");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  const pending = checkSandboxRun(s.tenant, { clientsDir: s.clientsDir });
  assert.equal(ticks, 0);
  await pending;
  clearInterval(timer);
  assert.ok(ticks > 0, "the loop ran timers while the check waited");
});
