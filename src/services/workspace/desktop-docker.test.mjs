// Desktops in real containers behind the real sandbox guard, two tenants with the same two people and voices: what one owner or tenant can reach of another's, what a hostile desktop can write
// on the host or make the service do, what a second opening keeps and what a service killed with no warning leaves. Off unless VERA_TEST_DESKTOP_IMAGE names a built image
// (deploy/desktop-container/Dockerfile). At most two desktops are up at once.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { optIn } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { NO_DESKTOP, createDesktops } from "./desktop.mjs";
import { LINK_CONNECTIONS } from "./desktop-link.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { desktopCreateBody, desktopName } from "./desktop-shape.mjs";
import { dockerClient } from "./docker-api.mjs";
import { createWorkspace } from "./workspace.mjs";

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

/** What a taken-over LibreOffice could do to the way in: connections of its own to the service's socket, on which it answers without end, never, or too long. */
const HOSTILE_FRONT = `
const http = require("node:http"), net = require("node:net");
const server = http.createServer((req, res) => {
  if (req.url === "/screenshot/") return res.end(Buffer.alloc(17 * 1024 * 1024));
  if (req.url === "/never") return;
  res.end("{}");
});
const again = () => {
  const socket = net.connect("/run/desktop/front.sock");
  socket.on("error", () => {});
  socket.on("connect", () => server.emit("connection", socket));
  socket.on("close", () => setTimeout(again, 20));
};
for (let i = 0; i < 8; i++) again();
`;

/** Thousands of connections from inside, half of them silent and half talking unasked, opened again as fast as they are dropped, for as long as this runs. */
const FLOOD = `
const net = require("node:net"), fs = require("node:fs");
let made = 0;
const open = () => {
  const socket = net.connect("/run/desktop/front.sock");
  const talks = made++ % 2 === 1;
  socket.on("error", () => {});
  socket.on("connect", () => talks && socket.write("GET / HTTP/1.1\\r\\n\\r\\n"));
  socket.on("close", () => setTimeout(open, 5));
  if (made % 500 === 0) fs.writeFileSync("/tmp/flood", String(made));
};
for (let i = 0; i < 400; i++) open();
`;

/** Every place of the desktop its user can put bytes in: each mount, by what kind of filesystem holds it. */
const WRITABLE = `
const fs = require("node:fs");
const wrote = [];
for (const line of fs.readFileSync("/proc/self/mounts", "utf8").trim().split("\\n")) {
  const [, at, type] = line.split(" ");
  try {
    const st = fs.statSync(at);
    if (st.isDirectory()) {
      fs.writeFileSync(at + "/written", "x");
      fs.unlinkSync(at + "/written");
    } else if (st.isFile()) fs.closeSync(fs.openSync(at, "r+"));
    else continue;
    wrote.push(at + " " + type);
  } catch {}
}
console.log(JSON.stringify(wrote.sort()));
`;

/** Fills a directory with one deleted file held open, and then with named ones, until the filesystem refuses: how many bytes each took. */
const FILL = `
const fs = require("node:fs");
const chunk = Buffer.alloc(1024 * 1024, 1);
const fill = (fd) => { let n = 0; try { for (;;) n += fs.writeSync(fd, chunk); } catch (e) { return [n, e.code]; } };
const out = {};
for (const dir of ["/data/documents", "/tmp"]) {
  const hidden = fs.openSync(dir + "/hidden", "w");
  fs.unlinkSync(dir + "/hidden");
  out[dir] = fill(hidden);
  fs.closeSync(hidden);
}
console.log(JSON.stringify(out));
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
    return { tenant, root, socket, client, runs, make, desktops: make() };
  }

  /** What the daemon holds of one owner's desktop in an installation, or null. */
  async function containerOf({ tenant, root }, { userId, voice }) {
    const [name, more] = (await docker("ps", "--all", "--format", "{{.Names}}", "--filter", `name=vera-desktop-${tenant}--${userId}--${voice}--`)).split("\n").filter(Boolean);
    assert.equal(more, undefined, "one desktop for a person and a voice");
    if (!name) return null;
    const info = JSON.parse(await docker("inspect", "--format", "{{json .}}", name));
    const env = Object.fromEntries(info.Config.Env.map((entry) => entry.split(/=(.*)/s, 2)));
    const dir = info.HostConfig.Binds[0].split(":")[0];
    return { name, info, token: env.DESKTOP_TOKEN, dir, handle: relative(join(root, "desktops"), dir) };
  }

  /** One request down a desktop's way in with whatever bearer: the status. */
  const direct = async ({ runs }, { handle }, token) => {
    const answer = await runs.call(handle, { path: "/accessibility/windows", headers: { authorization: `Bearer ${token}` } });
    answer.resume();
    return answer.statusCode;
  };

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

  await t.test("another's bearer is refused, and a desktop has no way to another's socket, documents or a network", async () => {
    assert.equal(await direct(a, first, first.token), 200, "the control: its own bearer is taken");
    assert.equal(await direct(a, first, theirs.token), 401);
    assert.equal(await direct(a, theirs, first.token), 401);
    const look = `const fs = require("node:fs"); console.log(JSON.stringify([fs.existsSync(${JSON.stringify(join(theirs.dir, "front.sock"))}), fs.readdirSync("/run/desktop"), fs.readdirSync("/data/documents").filter((n) => !n.startsWith(".")), Object.keys(require("node:os").networkInterfaces())]))`;
    assert.deepEqual(JSON.parse(await inside(first.name, look)), [false, ["front.sock"], ["report.fodt"], ["lo"]]);
  });

  await t.test("it writes nothing on the host: every mount it can write is its own memory, and there is no volume", async () => {
    const writable = JSON.parse(await inside(first.name, WRITABLE));
    assert.deepEqual(writable, ["/data/documents tmpfs", "/dev/shm tmpfs", "/tmp tmpfs"]);
    assert.deepEqual(first.info.Mounts.map(({ Type, Destination, RW }) => [Type, Destination, RW]), [["bind", "/run/desktop", false]]);
    assert.equal(first.info.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(first.info.HostConfig.LogConfig, { Type: "json-file", Config: { "max-file": "1", "max-size": "10m" } });
    assert.deepEqual(readdirSync(first.dir), ["front.sock"]);
    // What it prints is all it can make the daemon keep, and that is capped.
    await inside(first.name, 'const fs = require("node:fs"); const line = Buffer.from("x".repeat(65535) + "\\n"); const fd = fs.openSync("/proc/1/fd/1", "w"); for (let i = 0; i < 640; i++) for (let at = 0; at < line.length; ) try { at += fs.writeSync(fd, line, at) } catch (e) { if (e.code !== "EAGAIN") throw e }');
    const kept = (await run("docker", ["logs", first.name], { maxBuffer: 64 * 1024 * 1024 })).stdout.length;
    assert.ok(kept <= 11 * 1024 ** 2, `${kept} bytes of 40 MiB printed are kept`);
  });

  await t.test("the same person and voice in another tenant is another desktop, and that tenant's guard touches nothing of this one", async () => {
    await a.desktops.close(ben);
    await open(b.desktops, ana, { document: document("of the other tenant") });
    const other = await containerOf(b, ana);
    assert.notEqual(other.token, first.token);
    assert.match((await b.desktops.read(ana)).content.toString(), /of the other tenant/);
    assert.match((await a.desktops.read(ana)).content.toString(), /of ana/);
    await absent(b.desktops, ben);
    assert.equal(await direct(a, first, other.token), 401);
    assert.equal(await direct(b, other, first.token), 401);
    for (const call of [() => b.client.inspect(first.name), () => b.client.start(first.name), () => b.client.remove(first.name)]) {
      await assert.rejects(call(), (error) => error.status === 403);
    }
    const id = "f".repeat(32);
    for (const tenant of [a.tenant, b.tenant]) {
      // Theirs under their name, and its own name and labels over their directories.
      const body = desktopCreateBody({ image: IMAGE, tenant, person: ANA, voice: "chat", id, hostRoot: a.root, token: first.token, memory: MEMORY_MB * 1024 ** 2 });
      await assert.rejects(b.client.create(desktopName({ tenant, person: ANA, voice: "chat", id }), body), (error) => error.status === 403);
    }
    const next = b.make();
    await next.sweep();
    assert.equal((await containerOf(a, ana)).info.State.Running, true, "a sweep removes its own tenant's alone");
    await b.desktops.close(ana);
  });

  await t.test("a hostile desktop cannot make the service or its front take what is not its own", async () => {
    await open(a.desktops, ben, { document: document("of ben again") });
    const hostile = await containerOf(a, ben);
    for (const target of ["/etc/passwd", "/run/desktop/front.sock"]) {
      await inside(hostile.name, `const fs = require("node:fs"); fs.rmSync("/data/documents/report.fodt", { force: true }); fs.symlinkSync(${JSON.stringify(target)}, "/data/documents/report.fodt")`);
      assert.equal((await a.desktops.read(ben)).ok, false, target);
    }
    await inside(hostile.name, 'require("node:fs").writeFileSync("/data/documents/big.fodt", Buffer.alloc(30 * 1024 * 1024))');
    assert.equal((await a.desktops.read(ben, "big.fodt")).ok, false);
    assert.equal(await inside(hostile.name, 'const fs = require("node:fs"); try { fs.unlinkSync("/run/desktop/front.sock"); console.log("removed") } catch (e) { console.log(e.code) }'), "EROFS");

    await docker("exec", "-d", hostile.name, "node", "-e", HOSTILE_FRONT);
    const until = async (call, pattern) => {
      let answer;
      for (let i = 0; i < 200 && !answer?.error?.includes(pattern); i++) {
        answer = await a.desktops.call(ben, call);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.match(answer.error, new RegExp(pattern));
    };
    await until({ path: "/screenshot/" }, "answer is over");
    await until({ path: "/never", timeoutMs: 1000 }, "did not answer in time");
    assert.equal((await a.desktops.call(ana, { path: "/accessibility/windows" })).status, 200, "and the other is untouched");
  });

  await t.test("thousands of connections, silent or talking, hold a bounded number of the service's descriptors and stop no other desktop's calls or files", async () => {
    const hostile = await containerOf(a, ben);
    const files = createWorkspace({ dir: a.root });
    const descriptors = () => readdirSync("/proc/self/fd").length;
    const before = descriptors();
    await docker("exec", "-d", hostile.name, "node", "-e", FLOOD);
    let most = 0;
    const took = [];
    let made = 0;
    for (let i = 0; i < 100 && made < 3000; i++) {
      const from = Date.now();
      assert.equal((await a.desktops.call(ana, { path: "/accessibility/windows" })).status, 200);
      await files.write({ userId: ANA, voice: "chat" }, { path: "note.txt", content: `${i}` });
      took.push(Date.now() - from);
      most = Math.max(most, descriptors());
      await new Promise((resolve) => setTimeout(resolve, 100));
      made = Number(await docker("exec", hostile.name, "cat", "/tmp/flood").catch(() => "0"));
    }
    assert.ok(made >= 3000, `${made} connections were made`);
    assert.ok(most - before <= LINK_CONNECTIONS + 12, `${most - before} descriptors more`);
    t.diagnostic(`${made} connections made; ${most - before} descriptors more at most; a call and a file write took ${Math.max(...took)} ms at most`);
    await a.desktops.close(ben);
  });

  await t.test("a full document directory, and a deleted file held open, stop at the tmpfs's size and hurt that desktop alone", async () => {
    await open(a.desktops, ben);
    const hostile = await containerOf(a, ben);
    const took = JSON.parse(await inside(hostile.name, FILL));
    for (const [dir, [bytes, code]] of Object.entries(took)) {
      assert.equal(code, "ENOSPC", dir);
      assert.ok(bytes <= 256 * 1024 ** 2 && bytes > 200 * 1024 ** 2, `${dir}: ${bytes}`);
    }
    // Names, up to the filesystem's own limit of them.
    await docker("exec", hostile.name, "sh", "-c", "head -c 300M /dev/zero > /data/documents/full || true");
    assert.equal((await a.desktops.call(ana, { path: "/accessibility/windows" })).status, 200);
    assert.deepEqual(readdirSync(hostile.dir), ["front.sock"], "the host's side holds its socket and nothing else");
    await a.desktops.close(ben);
    assert.equal(await containerOf(a, ben), null);
    assert.equal(existsSync(hostile.dir), false);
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
    assert.notEqual(second.dir, first.dir);
    assert.equal(existsSync(first.dir), false);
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
