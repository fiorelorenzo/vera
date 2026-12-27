// Desktops in real containers behind the real sandbox guard, two tenants with the same two people and voices: what one owner or tenant can reach of another's, what a hostile desktop can make
// the service do, what a second opening keeps and what a service killed with no warning leaves. Off unless VERA_TEST_DESKTOP_IMAGE names a built image
// (deploy/desktop-container/Dockerfile). At most two desktops are up at once.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { optIn } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { NO_DESKTOP, createDesktops } from "./desktop.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { desktopCreateBody, desktopName } from "./desktop-shape.mjs";
import { dockerClient } from "./docker-api.mjs";

const IMAGE = process.env.VERA_TEST_DESKTOP_IMAGE;
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
const ANA = "a".repeat(24);
const BEN = "b".repeat(24);
const ana = { userId: ANA, voice: "chat" };
const ben = { userId: BEN, voice: "studio" };
const MEMORY_MB = 1536;

/** Flat OpenDocument text: a CSV would ask a question before it shows. */
const document = (text) => ({
  name: "report.fodt",
  content: Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text"><office:body><office:text><text:p>${text}</text:p></office:text></office:body></office:document>`,
  ),
});

/** A front of the desktop's own, which a taken-over LibreOffice could put in place of ours: it answers without end, never, or too long. */
const HOSTILE_FRONT = `
const http = require("node:http"), fs = require("node:fs");
fs.rmSync("/run/desktop/front.sock", { force: true });
http.createServer((req, res) => {
  if (req.url === "/screenshot/") return res.end(Buffer.alloc(17 * 1024 * 1024));
  if (req.url === "/never") return;
  res.end("{}");
}).listen("/run/desktop/front.sock", () => fs.chmodSync("/run/desktop/front.sock", 0o666));
`;

test("desktops of two tenants and two people, in real containers", { skip: optIn("VERA_TEST_DESKTOP_IMAGE", "a built desktop image (deploy/desktop-container/Dockerfile)"), timeout: 600_000 }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-real-")));
  const guards = [];
  const services = [];
  const tenants = [];
  t.after(async () => {
    for (const desktops of services) await desktops.stopAll().catch(() => {});
    for (const tenant of tenants) {
      const left = (await docker("ps", "--all", "--quiet", "--filter", `label=com.vera.desktop.tenant=${tenant}`)).split("\n").filter(Boolean);
      if (left.length) await docker("rm", "--force", ...left);
    }
    for (const guard of guards) await new Promise((resolve) => guard.close(resolve));
    rmSync(base, { recursive: true, force: true });
  });

  /** One tenant's installation: its workspace directory, the guard of its policy and its desktops service. */
  async function installation(label, atOnce) {
    const tenant = `dt-${label}-${process.pid}`;
    tenants.push(tenant);
    const root = realpathSync(mkdtempSync(join(base, `${label}-`)));
    const socket = join(root, "g.sock");
    const policy = sandboxPolicyFromTenant({ id: tenant, workspace: { jobs: { cpus: 1, memoryMb: 256, outputMb: 1 } }, features: { desktop: true }, desktop: { memoryMb: MEMORY_MB } }, { desktopImage: IMAGE, workspaceRoot: root });
    const guard = serve({ policy, socket, upstream: "/var/run/docker.sock", log: () => {} });
    await new Promise((resolve) => guard.once("listening", resolve));
    guards.push(guard);
    const client = dockerClient({ socketPath: socket });
    const runs = desktopRuntime({ client, root, hostRoot: root, tenantId: tenant });
    const make = () => {
      const desktops = createDesktops({ runs, tenantId: tenant, image: IMAGE, memoryMb: MEMORY_MB, idleMinutes: 10, atOnce, floorGb: 0 });
      services.push(desktops);
      return desktops;
    };
    return { tenant, root, socket, client, make, desktops: make() };
  }

  /** What the daemon holds of one owner's desktop in an installation, or null. */
  async function containerOf({ tenant }, { userId, voice }) {
    const [name, more] = (await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `name=vera-desktop-${tenant}--${userId}--${voice}--`)).split("\n").filter(Boolean);
    assert.equal(more, undefined, "one desktop for a person and a voice");
    if (!name) return null;
    const info = JSON.parse(await docker("inspect", "--format", "{{json .}}", name));
    const env = Object.fromEntries(info.Config.Env.map((entry) => entry.split(/=(.*)/s, 2)));
    const dirs = Object.fromEntries(info.HostConfig.Binds.map((bind) => bind.split(":").reverse()));
    return { name, info, token: env.DESKTOP_TOKEN, documents: dirs["/data/documents"], sock: dirs["/run/desktop"] };
  }

  /** One request straight to a desktop's socket, as something on the host that found it would make it: the status. */
  async function direct(sock, token, path = "/accessibility/windows") {
    const fd = openSync(sock, "r");
    try {
      return await new Promise((resolve, reject) => {
        const req = request({ socketPath: `/proc/self/fd/${fd}/front.sock`, path, headers: { authorization: `Bearer ${token}` }, agent: false }, (res) => (res.resume(), res.on("end", () => resolve(res.statusCode))));
        req.on("error", reject);
        req.end();
      });
    } finally {
      closeSync(fd);
    }
  }

  const inside = (name, script) => docker("exec", name, "node", "-e", script);
  const peak = async (name) => Math.round(Number(await docker("exec", name, "cat", "/sys/fs/cgroup/memory.peak")) / 1024 ** 2);
  const absent = async (desktops, owner) => {
    assert.deepEqual(desktops.state(owner), { ok: true, open: false });
    assert.deepEqual(await desktops.call(owner, { path: "/accessibility/windows" }), { ok: false, error: NO_DESKTOP });
    assert.deepEqual(await desktops.read(owner, "report.fodt"), { ok: false, error: NO_DESKTOP });
    assert.deepEqual(await desktops.close(owner), { ok: false, error: NO_DESKTOP });
  };

  const a = await installation("a", 2);
  const b = await installation("b", 1);
  const times = [];
  const open = async (desktops, owner, what) => {
    const started = Date.now();
    const opened = await desktops.open(owner, what);
    assert.equal(opened.ok, true, opened.error);
    times.push(Date.now() - started);
    return opened;
  };
  await open(a.desktops, ana, { document: document("of ana") });
  await open(a.desktops, ben, { document: document("of ben") });
  const first = await containerOf(a, ana);
  const theirs = await containerOf(a, ben);

  await t.test("each is called with its own bearer and reads its own document", async () => {
    for (const [owner, text] of [[ana, "of ana"], [ben, "of ben"]]) {
      const windows = await a.desktops.call(owner, { path: "/accessibility/windows" });
      assert.equal(windows.status, 200);
      assert.match(windows.body.toString(), /report\.fodt/);
      assert.match((await a.desktops.read(owner)).content.toString(), new RegExp(text));
    }
  });

  await t.test("another person, and another voice of the same person, find, call, read and close nothing of theirs, and open nothing", async () => {
    for (const owner of [{ userId: ANA, voice: "studio" }, { userId: BEN, voice: "chat" }]) {
      await absent(a.desktops, owner);
      assert.deepEqual(await a.desktops.open(owner), { ok: false, error: "this installation runs at most 2 desktops at once, and none is free: try again when one has closed" });
    }
    assert.deepEqual([a.desktops.state(ana).open, a.desktops.state(ben).open], [true, true]);
  });

  await t.test("another's socket with one's own bearer is refused, and a desktop has no way to it at all", async () => {
    assert.equal(await direct(first.sock, first.token), 200, "the control: its own bearer is taken");
    assert.equal(await direct(first.sock, theirs.token), 401);
    assert.equal(await direct(theirs.sock, first.token), 401);
    const look = `const fs = require("node:fs"); console.log(JSON.stringify([fs.existsSync(${JSON.stringify(join(theirs.sock, "front.sock"))}), fs.existsSync(${JSON.stringify(theirs.documents)}), fs.readdirSync("/run/desktop"), Object.keys(require("node:os").networkInterfaces())]))`;
    assert.deepEqual(JSON.parse(await inside(first.name, look)), [false, false, ["front.sock"], ["lo"]]);
  });

  await t.test("the same person and voice in another tenant is another desktop, and that tenant's guard touches nothing of this one", async () => {
    await a.desktops.close(ben);
    await open(b.desktops, ana, { document: document("of the other tenant") });
    const other = await containerOf(b, ana);
    assert.notEqual(other.token, first.token);
    assert.match((await b.desktops.read(ana)).content.toString(), /of the other tenant/);
    assert.match((await a.desktops.read(ana)).content.toString(), /of ana/);
    await absent(b.desktops, ben);
    assert.equal(await direct(first.sock, other.token), 401);
    assert.equal(await direct(other.sock, first.token), 401);
    for (const call of [() => b.client.inspect(first.name), () => b.client.start(first.name), () => b.client.remove(first.name)]) {
      await assert.rejects(call(), (error) => error.status === 403);
    }
    const id = "f".repeat(32);
    for (const tenant of [a.tenant, b.tenant]) {
      // Theirs under their name, and its own name and labels over their directories.
      const body = desktopCreateBody({ image: IMAGE, tenant, person: ANA, voice: "chat", id, hostRoot: a.root, token: first.token, app: "writer", memory: MEMORY_MB * 1024 ** 2 });
      await assert.rejects(b.client.create(desktopName({ tenant, person: ANA, voice: "chat", id }), body), (error) => error.status === 403);
    }
    const next = b.make();
    await next.sweep();
    assert.equal((await containerOf(a, ana)).info.State.Running, true, "a sweep removes its own tenant's alone");
    await b.desktops.close(ana);
  });

  await t.test("a hostile desktop cannot make the service read, connect or take what is not its own", async () => {
    await open(a.desktops, ben, { document: document("of ben again") });
    const hostile = await containerOf(a, ben);
    const secret = join(base, "secret.txt");
    writeFileSync(secret, "of the host");
    for (const target of [secret, join(first.documents, "report.fodt")]) {
      await inside(hostile.name, `const fs = require("node:fs"); fs.rmSync("/data/documents/report.fodt", { force: true }); fs.symlinkSync(${JSON.stringify(target)}, "/data/documents/report.fodt")`);
      assert.equal((await a.desktops.read(ben)).ok, false, target);
    }
    await inside(hostile.name, 'require("node:fs").writeFileSync("/data/documents/big.fodt", Buffer.alloc(30 * 1024 * 1024))');
    assert.equal((await a.desktops.read(ben, "big.fodt")).ok, false);

    let reached = 0;
    const decoy = createNetServer((socket) => ((reached += 1), socket.destroy()));
    await new Promise((resolve) => decoy.listen(join(base, "x.sock"), resolve));
    for (const target of [join(base, "x.sock"), join(first.sock, "front.sock")]) {
      await inside(hostile.name, `const fs = require("node:fs"); fs.rmSync("/run/desktop/front.sock", { force: true }); fs.symlinkSync(${JSON.stringify(target)}, "/run/desktop/front.sock")`);
      assert.equal((await a.desktops.call(ben, { path: "/accessibility/windows" })).ok, false, target);
    }
    assert.equal(reached, 0);
    decoy.close();

    await docker("exec", "-d", hostile.name, "node", "-e", HOSTILE_FRONT);
    let big;
    for (let i = 0; i < 100 && !big?.error?.includes("over"); i++) {
      big = await a.desktops.call(ben, { path: "/screenshot/" });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(big.error, /answer is over/);
    assert.deepEqual(await a.desktops.call(ben, { path: "/never", timeoutMs: 1000 }), { ok: false, error: "the desktop did not answer in time" });
    assert.equal((await a.desktops.call(ana, { path: "/accessibility/windows" })).status, 200, "and the other is untouched");
  });

  await t.test("a desktop writes no file past the kernel's limit, and one that fills its directory is closed", async () => {
    const hostile = await containerOf(a, ben);
    await assert.rejects(docker("exec", hostile.name, "sh", "-c", "head -c 210M /dev/zero > /data/documents/one"));
    assert.equal(Number(await docker("exec", hostile.name, "stat", "-c", "%s", "/data/documents/one")), 200 * 1024 ** 2);
    await docker("exec", hostile.name, "sh", "-c", "fallocate -l 190M /data/documents/two && fallocate -l 190M /data/documents/three");
    await a.desktops.tick();
    assert.equal(a.desktops.state(ben).open, false);
    assert.equal(await containerOf(a, ben), null);
    assert.equal(existsSync(hostile.documents), false);
  });

  await t.test("a second opening shares nothing with the first", async () => {
    await inside(first.name, 'require("node:fs").writeFileSync("/data/documents/marker", "first")');
    const started = await peak(first.name);
    await a.desktops.close(ana);
    await open(a.desktops, ana, { document: document("of ana, again") });
    const second = await containerOf(a, ana);
    assert.notEqual(second.name, first.name);
    assert.notEqual(second.info.Id, first.info.Id);
    assert.notEqual(second.token, first.token);
    assert.notEqual(second.documents, first.documents);
    assert.equal(existsSync(first.documents), false);
    assert.equal((await a.desktops.read(ana, "marker")).ok, false);
    assert.equal(await inside(second.name, 'console.log(require("node:fs").existsSync("/data/documents/marker"))'), "false");
    assert.equal(second.info.HostConfig.Memory, MEMORY_MB * 1024 ** 2);
    t.diagnostic(`a desktop opened in ${times.join(", ")} ms; memory peak ${started} MiB and ${await peak(second.name)} MiB of a ${MEMORY_MB} MiB limit`);
  });

  await t.test("after kill -9 of the process that opened one, the next start leaves nothing", async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const [{ createDesktops }, { desktopRuntime }, { dockerClient }] = await Promise.all(${JSON.stringify(["./desktop.mjs", "./desktop-runtime.mjs", "./docker-api.mjs"].map((path) => new URL(path, import.meta.url).href))}.map((url) => import(url)));
        const runs = desktopRuntime({ client: dockerClient({ socketPath: ${JSON.stringify(b.socket)} }), root: ${JSON.stringify(b.root)}, hostRoot: ${JSON.stringify(b.root)}, tenantId: ${JSON.stringify(b.tenant)} });
        const desktops = createDesktops({ runs, tenantId: ${JSON.stringify(b.tenant)}, image: ${JSON.stringify(IMAGE)}, memoryMb: ${MEMORY_MB}, idleMinutes: 10, atOnce: 1, floorGb: 0 });
        const opened = await desktops.open({ userId: ${JSON.stringify(BEN)}, voice: "studio" });
        console.log(JSON.stringify(opened));
        setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    const opened = await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => (said += chunk).includes("\n") && resolve(JSON.parse(said)));
      child.on("exit", (code) => reject(new Error(`the service ended with ${code}`)));
    });
    assert.equal(opened.ok, true, opened.error);
    const gone = new Promise((resolve) => child.on("close", resolve));
    child.kill("SIGKILL");
    await gone;
    const left = await containerOf(b, ben);
    assert.equal(left.info.State.Running, true, "nothing closed it");
    const next = b.make();
    await next.sweep();
    assert.equal(await containerOf(b, ben), null);
    assert.equal(existsSync(join(b.root, "desktops", `u-${BEN}`)), false);
  });
});
