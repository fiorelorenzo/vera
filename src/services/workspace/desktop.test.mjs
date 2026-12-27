// Desktops (`desktop.mjs`, `desktop-runtime.mjs`) against the real sandbox guard and a fake engine that runs nothing: whose each one is, what they share (nothing), their limits and every
// way they end. The real containers are `desktop-docker.test.mjs`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { freePort } from "../../../guard/free-port.fixture.mjs";
import { createActivator } from "../activator/activator.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { MEMORY_FLOOR_GB } from "../../shared/host-memory.mjs";
import { DESKTOP_MAX_MS, NO_DESKTOP, createDesktops, stayAwakeAt } from "./desktop.mjs";
import { fakeEngine } from "./desktop-engine.fixture.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { DESKTOP_DISK_ENTRIES, DESKTOP_DOCUMENT_BYTES } from "./desktop-shape.mjs";
import { dockerClient } from "./docker-api.mjs";
import { eraseWorkspacePerson, workspaceRemaining } from "./erase.mjs";
import { createWorkspace } from "./workspace.mjs";

const ANA = "a".repeat(24);
const BEN = "b".repeat(24);
const ana = { userId: ANA, voice: "chat" };
const ben = { userId: BEN, voice: "studio" };
const IMAGE = "vera-desktop:test";
const MINUTE = 60_000;
const DOCUMENT = { name: "report.ods", content: Buffer.from("the report") };
const JOBS = { cpus: 1, memoryMb: 256, outputMb: 1 };

/** A tenant's installation on a fake engine: its own workspace directory, the guard of its policy and a desktops service. */
async function installation(t, { tenant = "acme", ...options } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-")));
  const engine = fakeEngine();
  const daemon = join(root, "d.sock");
  await engine.listen(daemon);
  const socket = join(root, "g.sock");
  const policy = sandboxPolicyFromTenant({ id: tenant, workspace: { jobs: JOBS }, features: { desktop: true }, desktop: { memoryMb: 1536 } }, { image: "vera-sandbox:test", desktopImage: IMAGE, workspaceRoot: root });
  const guard = serve({ policy, socket, upstream: daemon, log: () => {} });
  await new Promise((resolve) => guard.once("listening", resolve));
  const runs = desktopRuntime({ client: dockerClient({ socketPath: socket }), root, hostRoot: root, tenantId: tenant });
  const clock = { now: Date.parse("2026-01-01T08:00:00Z") };
  const made = [];
  const make = (extra = {}) => {
    const desktops = createDesktops({ runs, tenantId: tenant, image: IMAGE, memoryMb: 1536, idleMinutes: 10, atOnce: 4, availableMemoryGB: () => 8, now: () => clock.now, tickMs: 3_600_000, pollMs: 10, openMs: 5000, ...extra });
    made.push(desktops);
    return desktops;
  };
  t.after(async () => {
    engine.refusesRemove = false;
    for (const desktops of made) await desktops.stopAll();
    await new Promise((resolve) => guard.close(resolve));
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, engine, runs, clock, make, desktops: make(options) };
}

const running = (engine) => [...engine.containers.values()];
/** Every desktop directory there is under the workspace's, `u-<person>/<voice>/<id>`. */
const directories = (root) => {
  const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
  const base = join(root, "desktops");
  return list(base).flatMap((person) => list(join(base, person)).flatMap((voice) => list(join(base, person, voice)).map((id) => `${person}/${voice}/${id}`)));
};
const answer = (result) => JSON.parse(result.body.toString("utf8"));

test("a desktop opens on a document, is called with its own bearer and gives the document back", async (t) => {
  const { desktops, engine, root } = await installation(t);
  const opened = await desktops.open(ana, { document: DOCUMENT });
  assert.deepEqual([opened.ok, opened.desktop.state, opened.desktop.document], [true, "open", "report.ods"]);
  const [container] = running(engine);
  assert.equal(container.running, true);
  assert.equal(container.name, `vera-desktop-acme--${ANA}--chat--${container.body.Labels["com.vera.desktop.id"]}`);
  assert.deepEqual(directories(root), [`u-${ANA}/chat/${container.body.Labels["com.vera.desktop.id"]}`]);
  const called = await desktops.call(ana, { method: "POST", path: "/actions", body: '{"a":1}' });
  assert.equal(called.status, 200);
  assert.deepEqual(answer(called), { desktop: container.name, method: "POST", path: "/actions", body: '{"a":1}' });
  assert.deepEqual(await desktops.read(ana), { ok: true, name: "report.ods", content: DOCUMENT.content });
  assert.deepEqual(await desktops.close(ana), { ok: true });
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(readdirSync(join(root, "desktops")), [], "nothing of it is kept, the person's directory neither");
});

test("somebody else's desktop is as absent as none: another person, and another voice of the same person", async (t) => {
  const { desktops, engine } = await installation(t);
  const absent = async (owner) => ({ state: desktops.state(owner), call: await desktops.call(owner, { path: "/accessibility/windows" }), read: await desktops.read(owner, "report.ods"), close: await desktops.close(owner) });
  const none = await absent({ userId: BEN, voice: "chat" });
  assert.deepEqual(none, { state: { ok: true, open: false }, call: { ok: false, error: NO_DESKTOP }, read: { ok: false, error: NO_DESKTOP }, close: { ok: false, error: NO_DESKTOP } });
  await desktops.open(ana, { document: DOCUMENT });
  for (const other of [{ userId: BEN, voice: "chat" }, { userId: ANA, voice: "studio" }]) assert.deepEqual(await absent(other), none, `${other.userId} ${other.voice}`);
  assert.equal(desktops.state(ana).open, true, "and it is still its owner's");

  await desktops.open({ userId: BEN, voice: "chat" }, { document: DOCUMENT });
  const [first, second] = running(engine);
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.sock, second.sock);
  assert.equal(answer(await desktops.call(ana, { path: "/accessibility/windows" })).desktop, first.name);
  assert.equal(answer(await desktops.call({ userId: BEN, voice: "chat" }, { path: "/accessibility/windows" })).desktop, second.name);
});

test("one desktop for a person and a voice: a second opening answers the first, also while it is opening", async (t) => {
  const { desktops, engine } = await installation(t);
  const [first, second] = await Promise.all([desktops.open(ana, { document: DOCUMENT }), desktops.open(ana, { app: "calc" })]);
  assert.deepEqual([first.ok, second.ok, first.already, second.already], [true, true, undefined, true]);
  assert.equal(second.desktop.document, "report.ods", "the second is told what is open, not what it asked for");
  assert.equal((await desktops.open(ana)).already, true);
  assert.equal(engine.containers.size, 1);
});

test("every opening is new: container, directory and bearer, and nothing of the one before", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { document: DOCUMENT });
  const [first] = running(engine);
  writeFileSync(join(first.documents, "left-behind.txt"), "by the first");
  await desktops.close(ana);
  await desktops.open(ana, { app: "writer" });
  const [second] = running(engine);
  assert.notEqual(second.name, first.name);
  assert.notEqual(second.token, first.token);
  assert.notEqual(second.documents, first.documents);
  assert.equal(existsSync(first.documents), false);
  assert.equal(directories(root).length, 1);
  assert.deepEqual(await desktops.read(ana, "left-behind.txt"), { ok: false, error: "the desktop has no file of that name that can be read" });
  assert.deepEqual(await desktops.read(ana, "report.ods"), { ok: false, error: "the desktop has no file of that name that can be read" });
});

test("at most atOnce are open, and whoever is one too many is told nothing about whose they are", async (t) => {
  const { desktops, engine } = await installation(t, { atOnce: 1 });
  const results = await Promise.all([desktops.open(ana, { document: DOCUMENT }), desktops.open(ben)]);
  assert.deepEqual(results.map((r) => r.ok), [true, false], "of two at the same moment one is refused");
  assert.equal(results[1].error, "this installation runs at most 1 desktop at once, and none is free: try again when one has closed");
  assert.equal(engine.containers.size, 1);
  await desktops.close(ana);
  assert.equal((await desktops.open(ben)).ok, true, "the closed one's place is free");
});

test("below the free memory a browser needs, no desktop opens, and it says so", async (t) => {
  const { desktops, engine } = await installation(t, { availableMemoryGB: () => MEMORY_FLOOR_GB - 0.1 });
  const refused = await desktops.open(ana);
  assert.equal(refused.ok, false);
  assert.match(refused.error, new RegExp(`GB of memory is free, below the ${MEMORY_FLOOR_GB} GB`));
  assert.equal(engine.containers.size, 0);
});

test("an owner, a document or a kind that is not one opens nothing, and nothing opens without an image", async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  for (const owner of [{ userId: "../ana", voice: "chat" }, { userId: ANA }, { userId: ANA, voice: "../x" }, undefined]) assert.equal((await desktops.open(owner)).ok, false);
  for (const name of ["", "../up.ods", "a/b.ods", ".~lock.x#", "a\nb", "x".repeat(201)]) assert.equal((await desktops.open(ana, { document: { name, content: Buffer.from("x") } })).ok, false, JSON.stringify(name));
  assert.equal((await desktops.open(ana, { document: { name: "big.ods", content: Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1) } })).ok, false);
  assert.equal((await desktops.open(ana, { app: "paint" })).ok, false);
  assert.equal((await desktops.open(ana, { app: "calc", document: DOCUMENT })).ok, false);
  assert.match((await make({ image: null }).open(ana)).error, /no desktop image/);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("it closes after the idle time from the owner's last call, never in the middle of one", async (t) => {
  const { desktops, engine, clock, root } = await installation(t);
  await desktops.open(ana);
  clock.now += 9 * MINUTE;
  await desktops.call(ana, { path: "/accessibility/windows" });
  clock.now += 9 * MINUTE;
  await desktops.tick();
  assert.equal(desktops.state(ana).open, true, "the call started the idle time again");

  let release;
  running(engine)[0].behaviour = (req, res) => (release = () => res.end("{}"));
  const long = desktops.call(ana, { method: "POST", path: "/actions", body: "{}" });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  clock.now += 30 * MINUTE;
  await desktops.tick();
  assert.equal(desktops.state(ana).open, true, "a call of theirs is going");
  release();
  assert.equal((await long).ok, true);

  clock.now += 10 * MINUTE;
  await desktops.tick();
  assert.equal(desktops.state(ana).open, false);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("eight hours after it opened it closes, however busy", async (t) => {
  const { desktops, engine, clock } = await installation(t);
  await desktops.open(ana);
  clock.now += DESKTOP_MAX_MS - MINUTE;
  await desktops.call(ana, { path: "/accessibility/windows" });
  await desktops.tick();
  assert.equal(desktops.state(ana).open, true);
  clock.now += MINUTE;
  await desktops.tick();
  assert.equal(desktops.state(ana).open, false);
  assert.equal(engine.containers.size, 0);
});

test("a desktop that ended by itself is closed: the next look, or the next call, says so", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  const [first, second] = running(engine);
  await engine.exit(first.name);
  await desktops.tick();
  assert.equal(desktops.state(ana).open, false);
  await engine.exit(second.name);
  assert.match((await desktops.call(ben, { path: "/accessibility/windows" })).error, /has ended/);
  assert.equal(desktops.state(ben).open, false);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("one that writes more than a desktop may is closed, and a link to elsewhere counts for nothing", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana);
  const [{ documents }] = running(engine);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  for (let i = 0; i <= DESKTOP_DISK_ENTRIES; i++) writeFileSync(join(elsewhere, String(i)), "");
  symlinkSync(elsewhere, join(documents, "link"));
  await desktops.tick();
  assert.equal(desktops.state(ana).open, true);
  for (let i = 0; i <= DESKTOP_DISK_ENTRIES; i++) writeFileSync(join(documents, String(i)), "");
  await desktops.tick();
  assert.equal(desktops.state(ana).open, false);
  assert.equal(readdirSync(elsewhere).length, DESKTOP_DISK_ENTRIES + 1, "what the link named is left alone");
});

test("the service stopping closes every desktop and opens no more; it is kept awake only while one is open", async (t) => {
  let woken = 0;
  const { desktops, engine, root } = await installation(t, { stayAwake: () => (woken += 1) });
  await desktops.tick();
  assert.equal(woken, 0);
  await desktops.open(ana);
  await desktops.open(ben);
  await desktops.tick();
  assert.equal(woken, 1);
  await desktops.stopAll();
  await desktops.tick();
  assert.equal(woken, 1);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
  assert.match((await desktops.open(ana)).error, /stopping/);
});

test("an open desktop keeps an idle service from being stopped, until it closes", async (t) => {
  const backend = createServer((req, res) => res.writeHead(404).end());
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const port = await freePort();
  let containerRunning = true;
  const activator = createActivator({
    targets: [{ name: "workspace", port, backendPort: backend.address().port, containers: ["workspace"] }],
    docker: { inspect: async () => ({ running: containerRunning, exitCode: 0 }), start: async () => (containerRunning = true), stop: async () => (containerRunning = false) },
    idleMs: 400,
    tickMs: 50,
  });
  await activator.start();
  t.after(async () => {
    await activator.close();
    backend.closeAllConnections();
    backend.close();
  });
  const { desktops } = await installation(t, { stayAwake: stayAwakeAt(`http://127.0.0.1:${port}/mcp`), tickMs: 50 });
  await desktops.open(ana);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(containerRunning, true, "asked for by nobody for longer than the idle period, and still up");
  await desktops.close(ana);
  for (let i = 0; i < 100 && containerRunning; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(containerRunning, false);
});

test("what a service that died left is removed at the next start: its containers, and a directory with none", async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  mkdirSync(join(root, "desktops", `u-${ANA}`, "studio", "1".repeat(32), "documents"), { recursive: true });
  engine.containers.set("vera-desktop-other--x", { name: "vera-desktop-other--x", body: { Labels: { "com.vera.desktop": "true", "com.vera.desktop.tenant": "other" } }, close: async () => {} });
  const next = make();
  await next.sweep();
  assert.deepEqual([...engine.containers.keys()], ["vera-desktop-other--x"], "another tenant's is not this service's to remove");
  assert.deepEqual(directories(root), []);
  engine.containers.clear();
  assert.equal((await next.open(ana)).ok, true);
});

test("ending a person's access closes their desktops, one still opening too, and nobody else's; erasing removes their directory", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ben);
  await desktops.open(ana);
  engine.ready = false;
  const opening = desktops.open({ userId: ANA, voice: "studio" });
  while (engine.containers.size < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  await desktops.closePerson(ANA);
  assert.deepEqual(await opening, { ok: false, error: "the desktop was closed while it was opening" });
  assert.equal(desktops.state(ana).open, false);
  assert.equal(desktops.state(ben).open, true);
  assert.equal(engine.containers.size, 1);
  assert.equal(existsSync(join(root, "desktops", `u-${ANA}`)), false);

  // Erasing: what a crash left of theirs goes too, although no desktop of theirs is open.
  const workspace = createWorkspace({ dir: root });
  mkdirSync(join(root, "desktops", `u-${ANA}`, "chat", "2".repeat(32)), { recursive: true });
  assert.equal(await workspace.holdsPerson(ANA), true);
  const results = await eraseWorkspacePerson({ workspace, sandbox: null, desktops, egress: null }, { userId: ANA });
  assert.equal(results.files.state, "done");
  assert.deepEqual(await workspaceRemaining({ workspace, egress: null }, { userId: ANA }), { files: 0, "sandbox-logs": 0 });
  assert.equal(desktops.state(ben).open, true);
});

test("a socket a desktop swapped for a link is never connected to", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana);
  let reached = 0;
  const decoy = createNetServer((socket) => ((reached += 1), socket.destroy()));
  await new Promise((resolve) => decoy.listen(join(root, "x.sock"), resolve));
  t.after(() => decoy.close());
  const [{ sock }] = running(engine);
  unlinkSync(join(sock, "front.sock"));
  symlinkSync(join(root, "x.sock"), join(sock, "front.sock"));
  assert.deepEqual(await desktops.call(ana, { path: "/accessibility/windows" }), { ok: false, error: "the desktop did not answer" });
  unlinkSync(join(sock, "front.sock"));
  writeFileSync(join(sock, "front.sock"), "not a socket");
  assert.equal((await desktops.call(ana, { path: "/accessibility/windows" })).ok, false);
  assert.equal(reached, 0);
});

test("a document a desktop swapped for a link, a second name, a pipe or something too big is not read", async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { document: DOCUMENT });
  const [{ documents }] = running(engine);
  writeFileSync(join(root, "secret.txt"), "another's");
  const path = join(documents, "report.ods");
  const unreadable = async (make) => {
    rmSync(path, { force: true });
    make();
    assert.deepEqual(await desktops.read(ana), { ok: false, error: "the desktop has no file of that name that can be read" });
  };
  await unreadable(() => symlinkSync(join(root, "secret.txt"), path));
  await unreadable(() => linkSync(join(root, "secret.txt"), path));
  await unreadable(() => execFileSync("mkfifo", [path]));
  await unreadable(() => writeFileSync(path, Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1)));
  await unreadable(() => mkdirSync(path));
  assert.equal((await desktops.read(ana, "../documents/report.ods")).ok, false);
  assert.equal(readFileSync(join(root, "secret.txt"), "utf8"), "another's");
});

test("an answer that is too long, or one that never ends, is bounded", async (t) => {
  const { desktops, engine } = await installation(t);
  await desktops.open(ana);
  const [container] = running(engine);
  container.behaviour = (req, res) => res.end(Buffer.alloc(2048));
  assert.deepEqual(await desktops.call(ana, { path: "/screenshot/", maxBytes: 1024 }), { ok: false, error: "the desktop's answer is over 1024 bytes" });
  container.behaviour = () => {};
  assert.deepEqual(await desktops.call(ana, { path: "/screenshot/", timeoutMs: 200 }), { ok: false, error: "the desktop did not answer in time" });
  container.behaviour = (req, res) => res.write("half of");
  assert.deepEqual(await desktops.call(ana, { path: "/screenshot/", timeoutMs: 200 }), { ok: false, error: "the desktop did not answer in time" });
  container.behaviour = (req) => req.socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n");
  assert.deepEqual(await desktops.call(ana, { path: "/screenshot/" }), { ok: false, error: "the desktop did not answer" });
  assert.equal(desktops.state(ana).open, true, "a slow desktop is not a dead one");
  for (const bad of [{ path: "screenshot" }, { path: "/a b" }, { method: "DELETE", path: "/x" }, { path: "/x", body: "x".repeat(1024 ** 2 + 1) }]) assert.equal((await desktops.call(ana, bad)).ok, false);
});

test("one that ends or is never ready while opening leaves nothing", async (t) => {
  const { desktops, engine, root } = await installation(t, { openMs: 300 });
  engine.exitsWith = "desktop: LibreOffice showed no document";
  assert.match((await desktops.open(ana)).error, /ended before it showed the document/);
  engine.exitsWith = null;
  engine.ready = false;
  assert.deepEqual(await desktops.open(ana), { ok: false, error: "the desktop was not ready in time" });
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("one that will not be removed keeps its place, is not reachable, and is removed at a later look", async (t) => {
  const { desktops, engine, root } = await installation(t, { atOnce: 1 });
  await desktops.open(ana);
  engine.refusesRemove = true;
  assert.equal((await desktops.close(ana)).ok, false);
  assert.equal(desktops.state(ana).open, false);
  assert.equal((await desktops.call(ana, { path: "/x" })).error, NO_DESKTOP);
  assert.match((await desktops.open(ana)).error, /could not be closed yet/);
  assert.match((await desktops.open(ben)).error, /at most 1/);
  await assert.rejects(desktops.closePerson(ANA), /could not be removed/);
  engine.refusesRemove = false;
  await desktops.tick();
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
  assert.equal((await desktops.open(ben)).ok, true);
});
