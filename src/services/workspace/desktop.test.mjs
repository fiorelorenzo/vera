// Desktops (`desktop.mjs`, `desktop-runtime.mjs`) against the real sandbox guard and a fake engine that runs nothing: whose each one is, what they share (nothing), their limits and every
// way they end. The real containers are `desktop-docker.test.mjs`.
import assert from "node:assert/strict";
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { freePort } from "../../../guard/free-port.fixture.mjs";
import { createActivator } from "../activator/activator.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { MEMORY_FLOOR_GB } from "../../shared/host-memory.mjs";
import { DESKTOP_MAX_MS, NO_DESKTOP, createDesktops, stayAwakeAt } from "./desktop.mjs";
import { createDrafts } from "./desktop-drafts.mjs";
import { fakeEngine } from "./desktop-engine.fixture.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { LINK_WAITING } from "./desktop-link.mjs";
import { DESKTOP_DOCUMENT_BYTES } from "./desktop-shape.mjs";
import { dockerClient } from "./docker-api.mjs";
import { eraseWorkspacePerson, workspaceRemaining } from "./erase.mjs";
import { createWorkspace } from "./workspace.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const ANA = "a".repeat(24);
const BEN = "b".repeat(24);
const ana = { userId: ANA, voice: "chat" };
/** One look at the desktops, waited for. */
const look = async (desktops) => {
  await desktops.tick();
  await desktops.settled();
};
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
  const workspace = createWorkspace({ dir: root });
  for (const owner of [ana, ben, { userId: BEN, voice: "chat" }]) await workspace.save(owner, { path: DOCUMENT.name, buffer: DOCUMENT.content });
  const clock = { now: Date.parse("2026-01-01T08:00:00Z") };
  const made = [];
  const make = (extra = {}) => {
    const drafts = createDrafts({ dir: root, tenantId: tenant, now: () => clock.now });
    const desktops = createDesktops({ runs, workspace, drafts, tenantId: tenant, image: IMAGE, memoryMb: 1536, idleMinutes: 10, atOnce: 4, availableMemoryGB: () => 8, now: () => clock.now, tickMs: 3_600_000, pollMs: 10, openMs: 5000, ...extra });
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
  return { root, engine, runs, workspace, clock, make, desktops: make(options) };
}

const running = (engine) => [...engine.containers.values()];
/** Every desktop directory there is under the workspace's, `u-<person>/<voice>/<id>`. */
const directories = (root) => {
  const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
  const base = join(root, "desktops");
  return list(base).flatMap((person) => list(join(base, person)).flatMap((voice) => list(join(base, person, voice)).map((id) => `${person}/${voice}/${id}`)));
};
const answer = (result) => JSON.parse(result.body.toString("utf8"));

test("a desktop opens on a document, is called with its own bearer and gives the document back", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  const opened = await desktops.open(ana, { path: DOCUMENT.name });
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

test("somebody else's desktop is as absent as none: another person, and another voice of the same person", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t);
  const absent = async (owner) => ({ state: desktops.state(owner), call: await desktops.call(owner, { path: "/accessibility/windows" }), read: await desktops.read(owner, "report.ods"), close: await desktops.close(owner) });
  const none = await absent({ userId: BEN, voice: "chat" });
  assert.deepEqual(none, { state: { ok: true, open: false }, call: { ok: false, error: NO_DESKTOP }, read: { ok: false, error: NO_DESKTOP }, close: { ok: false, error: NO_DESKTOP } });
  await desktops.open(ana, { path: DOCUMENT.name });
  for (const other of [{ userId: BEN, voice: "chat" }, { userId: ANA, voice: "studio" }]) assert.deepEqual(await absent(other), none, `${other.userId} ${other.voice}`);
  assert.equal(desktops.state(ana).open, true, "and it is still its owner's");

  await desktops.open({ userId: BEN, voice: "chat" }, { path: DOCUMENT.name });
  const [first, second] = running(engine);
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.run, second.run);
  assert.equal(answer(await desktops.call(ana, { path: "/accessibility/windows" })).desktop, first.name);
  assert.equal(answer(await desktops.call({ userId: BEN, voice: "chat" }, { path: "/accessibility/windows" })).desktop, second.name);
});

test("one desktop for a person and a voice: a second opening answers the first, also while it is opening", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t);
  const [first, second] = await Promise.all([desktops.open(ana, { path: DOCUMENT.name }), desktops.open(ana, { app: "calc" })]);
  assert.deepEqual([first.ok, second.ok, first.already, second.already], [true, true, undefined, true]);
  assert.equal(second.desktop.document, "report.ods", "the second is told what is open, not what it asked for");
  assert.equal((await desktops.open(ana)).already, true);
  assert.equal(engine.containers.size, 1);
});

test("every opening is new: container, directory and bearer, and nothing of the one before", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  const [first] = running(engine);
  await desktops.close(ana);
  await desktops.open(ana, { app: "writer" });
  const [second] = running(engine);
  assert.notEqual(second.name, first.name);
  assert.notEqual(second.token, first.token);
  assert.notEqual(second.run, first.run);
  assert.equal(existsSync(first.run), false);
  assert.equal(directories(root).length, 1);
  assert.deepEqual(await desktops.read(ana, "report.ods"), { ok: false, error: "the desktop has no file of that name that can be read" });
});

test("at most atOnce are open, and whoever is one too many is told nothing about whose they are", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t, { atOnce: 1 });
  const results = await Promise.all([desktops.open(ana, { path: DOCUMENT.name }), desktops.open(ben)]);
  assert.deepEqual(results.map((r) => r.ok), [true, false], "of two at the same moment one is refused");
  assert.equal(results[1].error, "this installation runs at most 1 desktop at once, and none is free: try again when one has closed");
  assert.equal(engine.containers.size, 1);
  await desktops.close(ana);
  assert.equal((await desktops.open(ben)).ok, true, "the closed one's place is free");
});

test("below the free memory a browser needs, no desktop opens, and it says so", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t, { availableMemoryGB: () => MEMORY_FLOOR_GB - 0.1 });
  const refused = await desktops.open(ana);
  assert.equal(refused.ok, false);
  assert.match(refused.error, new RegExp(`GB of memory is free, below the ${MEMORY_FLOOR_GB} GB`));
  assert.equal(engine.containers.size, 0);
});

test("an owner, a document or a kind that is not one opens nothing, and nothing opens without an image", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  for (const owner of [{ userId: "../ana", voice: "chat" }, { userId: ANA }, { userId: ANA, voice: "../x" }, undefined]) assert.equal((await desktops.open(owner)).ok, false);
  for (const path of ["", "../up.ods", "a/b.ods", ".~lock.x#", "a\nb", "x".repeat(201)]) assert.equal((await desktops.open(ana, { path })).ok, false, JSON.stringify(path));
  assert.equal((await desktops.open(ana, { app: "paint" })).ok, false);
  assert.equal((await desktops.open(ana, { app: "calc", path: DOCUMENT.name })).ok, false);
  assert.match((await make({ image: null }).open(ana)).error, /no desktop image/);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("it closes after the idle time from the owner's last call, never in the middle of one", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, clock, root } = await installation(t);
  await desktops.open(ana);
  clock.now += 9 * MINUTE;
  await desktops.call(ana, { path: "/accessibility/windows" });
  clock.now += 9 * MINUTE;
  await look(desktops);
  assert.equal(desktops.state(ana).open, true, "the call started the idle time again");

  let release;
  running(engine)[0].behaviour = (req, res, container) => (req.url === "/actions" ? (release = () => res.end("{}")) : engine.front(req, res, container));
  const long = desktops.call(ana, { method: "POST", path: "/actions", body: "{}" });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  clock.now += 30 * MINUTE;
  await look(desktops);
  assert.equal(desktops.state(ana).open, true, "a call of theirs is going");
  release();
  assert.equal((await long).ok, true);

  clock.now += 10 * MINUTE;
  await look(desktops);
  assert.equal(desktops.state(ana).open, false);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("eight hours after it opened it closes, however busy", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, clock } = await installation(t);
  await desktops.open(ana);
  clock.now += DESKTOP_MAX_MS - MINUTE;
  await desktops.call(ana, { path: "/accessibility/windows" });
  await look(desktops);
  assert.equal(desktops.state(ana).open, true);
  clock.now += MINUTE;
  await look(desktops);
  assert.equal(desktops.state(ana).open, false);
  assert.equal(engine.containers.size, 0);
});

test("a desktop that ended by itself is closed: the next look, or the next call, says so", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  const [first, second] = running(engine);
  await engine.exit(first.name);
  await look(desktops);
  assert.equal(desktops.state(ana).open, false);
  await engine.exit(second.name);
  assert.match((await desktops.call(ben, { path: "/accessibility/windows" })).error, /has ended/);
  assert.equal(desktops.state(ben).open, false);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("the service stopping closes every desktop and opens no more; it is kept awake only while one is open", { skip: NO_PROC }, async (t) => {
  let woken = 0;
  const { desktops, engine, root } = await installation(t, { stayAwake: () => (woken += 1) });
  await look(desktops);
  assert.equal(woken, 0);
  await desktops.open(ana);
  await desktops.open(ben);
  await look(desktops);
  assert.equal(woken, 1);
  await desktops.stopAll();
  await look(desktops);
  assert.equal(woken, 1);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
  assert.match((await desktops.open(ana)).error, /stopping/);
});

test("an open desktop keeps an idle service from being stopped, until it closes", { skip: NO_PROC }, async (t) => {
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

test("what a service that died left is removed at the next start: its containers, and a directory with none", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  mkdirSync(join(root, "desktops", `u-${ANA}`, "studio", "1".repeat(32), "documents"), { recursive: true });
  engine.containers.set("vera-desktop-other--x", { name: "vera-desktop-other--x", body: { Labels: { "com.vera.desktop": "true", "com.vera.desktop.tenant": "other" } }, close: () => {} });
  const next = make();
  await next.sweep();
  assert.deepEqual([...engine.containers.keys()], ["vera-desktop-other--x"], "another tenant's is not this service's to remove");
  assert.deepEqual(directories(root), []);
  engine.containers.clear();
  assert.equal((await next.open(ana)).ok, true);
});

test("ending a person's access closes their desktops, one still opening too, and nobody else's; erasing removes their directory", { skip: NO_PROC }, async (t) => {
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

test("a person's files are erased also when Docker does not answer, and the erasure is not done until their desktops are gone", { skip: NO_PROC }, async (t) => {
  const { root } = await installation(t);
  const workspace = createWorkspace({ dir: root });
  mkdirSync(join(root, "people", `u-${ANA}`, "files", "chat"), { recursive: true });
  const desktops = { closePerson: async () => { throw new Error("the daemon does not answer"); } };
  const results = await eraseWorkspacePerson({ workspace, sandbox: null, desktops, egress: null }, { userId: ANA });
  assert.equal(existsSync(join(root, "people", `u-${ANA}`)), false);
  assert.deepEqual(results.files, { state: "failed", detail: "the daemon does not answer", count: 1 });
});

test("a desktop can make this process hold only so much: connections past the limit, waiting ones and unasked words are dropped, and others are still served", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  const [{ run }] = running(engine);
  const fd = openSync(run, "r");
  t.after(() => closeSync(fd));
  const flood = [];
  let closed = 0;
  for (let i = 0; i < 300; i++) {
    const socket = connect(`/proc/self/fd/${fd}/front.sock`);
    socket.on("error", () => {});
    socket.on("close", () => (closed += 1));
    flood.push(socket);
  }
  t.after(() => flood.forEach((socket) => socket.destroy()));
  const until = async (condition) => {
    for (let i = 0; i < 500 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(condition(), `${closed} closed`);
  };
  await until(() => closed >= 300 - LINK_WAITING);
  for (const socket of flood) if (!socket.destroyed) socket.write("unasked");
  await until(() => closed === 300);
  assert.equal((await desktops.call(ben, { path: "/accessibility/windows" })).status, 200);
  assert.equal((await desktops.call(ana, { path: "/accessibility/windows" })).status, 200, "the desktop's own front connects again");
});

test("an answer that is too long, or one that never ends, is bounded", { skip: NO_PROC }, async (t) => {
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

test("one that ends or is never ready while opening leaves nothing", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t, { openMs: 300 });
  engine.exitsWith = "desktop: LibreOffice showed no document";
  assert.match((await desktops.open(ana)).error, /ended before it showed the document/);
  engine.exitsWith = null;
  engine.ready = false;
  assert.deepEqual(await desktops.open(ana), { ok: false, error: "the desktop was not ready in time" });
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
});

test("one that will not be removed keeps its place, is not reachable, and is removed at a later look", { skip: NO_PROC }, async (t) => {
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
  await look(desktops);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
  assert.equal((await desktops.open(ben)).ok, true);
});

test("a leftover that will not go counts against the limit, keeps an erasure from being done and goes at a later look", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  await desktops.open(ana);
  engine.refusesRemove = true;
  const next = make({ atOnce: 1 });
  await next.sweep();
  assert.match((await next.open(ben)).error, /at most 1/, "it is still up, so it counts");
  await assert.rejects(next.closePerson(ANA), /could not be removed/);
  engine.refusesRemove = false;
  await look(next);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(directories(root), []);
  assert.equal((await next.open(ben)).ok, true);
});

test("closing for a person removes what the runtime still holds of theirs from before, and waits for the start's sweep", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  await desktops.open(ana);
  await desktops.open(ben);
  const next = make();
  const swept = next.sweep({ attempts: 1 });
  await next.closePerson(ANA);
  await swept;
  assert.equal(engine.containers.size, 0, "the sweep took both");
  await desktops.close(ana);
  await desktops.close(ben);
  await desktops.open(ana);
  await desktops.open({ userId: ANA, voice: "studio" });
  await make().closePerson(ANA);
  assert.equal(engine.containers.size, 0);
  assert.equal(existsSync(join(root, "desktops", `u-${ANA}`)), false);
});

// -- files in, copies out and drafts ----------------------------------------------------------------------------------------------------------------

const EDITED = Buffer.from("the report, edited");
const DAY = 24 * 3600_000;
/** What the app of the only desktop (or the one of `index`) saves. */
const save = (engine, name = DOCUMENT.name, bytes = EDITED, index = 0) => running(engine)[index].save(name, bytes);
const text = async (workspace, owner, path) => (await workspace.readFile(owner, { path, maxBytes: DESKTOP_DOCUMENT_BYTES })).buffer?.toString();
const names = async (workspace, owner, path) => (await workspace.list(owner, { path })).entries.map((entry) => entry.name);
const draftsOf = (root) => (existsSync(join(root, "drafts")) ? readdirSync(join(root, "drafts")) : []);

test("a file is opened from the caller's own folder alone, under the rules of every file tool", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace, root } = await installation(t);
  await workspace.save(ana, { path: "only-ana.odt", buffer: Buffer.from("x") });
  const missing = await desktops.open(ana, { path: "nothing.odt" });
  assert.deepEqual(missing, { ok: false, error: "not found" });
  for (const other of [ben, { userId: ANA, voice: "studio" }]) assert.deepEqual(await desktops.open(other, { path: "only-ana.odt" }), missing);
  const folder = join(root, "people", `u-${ANA}`, "files", "chat");
  symlinkSync(join(folder, "only-ana.odt"), join(folder, "link.odt"));
  assert.match((await desktops.open(ana, { path: "link.odt" })).error, /symlink/);
  linkSync(join(folder, "only-ana.odt"), join(folder, "twice.odt"));
  assert.match((await desktops.open(ana, { path: "twice.odt" })).error, /hard-linked/);
  writeFileSync(join(folder, "big.odt"), Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1));
  assert.match((await desktops.open(ana, { path: "big.odt" })).error, /at most/);
  const run = await workspace.beginRun(ana, { homeBytes: 1024 ** 3 });
  assert.match((await desktops.open(ana, { path: DOCUMENT.name })).error, /run of this agent is in progress/);
  await workspace.endRun(run.run);
  assert.equal((await desktops.open(ana, { replace: true })).error, "an empty document is always a new file");
  assert.equal(engine.containers.size, 0);
});

test("a copy back is a new file beside the original unless the desktop was opened to change it, and then the old one is in the trash", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  assert.match((await desktops.copyBack(ana)).error, /^nothing to copy/);
  save(engine);
  assert.equal((await desktops.open(ana, { path: DOCUMENT.name, replace: true })).desktop.replaces, null, "the choice of the first opening is held");
  assert.deepEqual(await desktops.copyBack(ana), { ok: true, path: "2-report.ods", size: EDITED.length, replaced: false });
  assert.equal(await text(workspace, ana, "report.ods"), "the report");
  assert.equal(await text(workspace, ana, "2-report.ods"), EDITED.toString());
  assert.match((await desktops.copyBack(ana)).error, /^nothing to copy/, "what was copied is not copied again");
  await desktops.close(ana);

  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  save(engine);
  const [first, second] = await Promise.all([desktops.copyBack(ana), desktops.copyBack(ana)]);
  assert.deepEqual([first.ok, first.path, first.replaced, second.ok], [true, "report.ods", true, false], "of two at once one copies");
  assert.equal(await text(workspace, ana, "report.ods"), EDITED.toString());
  const [trashed] = (await workspace.trash(ana)).items;
  assert.deepEqual([trashed.id, trashed.path], [first.previousVersion, "report.ods"]);
  save(engine, DOCUMENT.name, Buffer.from("edited again"));
  assert.equal((await desktops.copyBack(ana)).replaced, true, "its own earlier copy is the original now");
  await desktops.close(ana);

  await desktops.open(ana, { path: DOCUMENT.name, as: "final.ods" });
  save(engine);
  assert.equal((await desktops.copyBack(ana)).path, "final.ods");
});

test("an original that changed, moved or went away is not replaced, and the answer says so", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  await workspace.write(ana, { path: DOCUMENT.name, content: "written by another tool" });
  save(engine);
  const changed = await desktops.copyBack(ana);
  assert.deepEqual([changed.path, changed.replaced], ["2-report.ods", false]);
  assert.match(changed.why, /changed, moved or went away/);
  assert.equal(await text(workspace, ana, "report.ods"), "written by another tool");
  await workspace.delete(ana, { path: DOCUMENT.name });
  save(engine, DOCUMENT.name, Buffer.from("more"));
  const later = await desktops.copyBack(ana);
  assert.deepEqual([later.path, later.replaced, later.updated], ["2-report.ods", false, true], "the file this opening made, not the original's place");
});

test("a file saved under another name or kind never replaces the original and is never named as another kind", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, replace: true, as: "mine.ods" });
  save(engine, "report.docx", Buffer.from("as word"));
  save(engine, "report.pdf", Buffer.from("an export"));
  const other = await desktops.copyBack(ana);
  assert.deepEqual([other.path, other.replaced, other.notCopied], ["mine.docx", false, ["report.pdf"]], "the document before its export");
  assert.match(other.why, /saved in the desktop as "report.docx".*named mine.docx/);
  assert.equal(await text(workspace, ana, "report.ods"), "the report");
  assert.equal((await desktops.copyBack(ana, { file: "report.pdf" })).path, "mine.pdf");
  save(engine, "run.sh", Buffer.from("echo"));
  assert.match((await desktops.copyBack(ana, { file: "run.sh" })).error, /not a document/);
  assert.equal((await desktops.copyBack(ana, { file: "../up.ods" })).ok, false);
  await desktops.close(ana);

  await desktops.open(ana, { app: "writer", draft: "discard" });
  save(engine, "Untitled 1.odt", Buffer.from("new text"));
  assert.deepEqual(await desktops.copyBack(ana), { ok: true, path: "Untitled 1.odt", size: 8, replaced: false });
});

test("a full quota copies nothing and leaves no half file; the draft stays until it is copied", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, make, root } = await installation(t);
  const small = make({ workspace: createWorkspace({ dir: root, quotaBytes: 30 }) });
  await small.open(ana, { path: DOCUMENT.name, replace: true });
  save(engine, DOCUMENT.name, Buffer.alloc(31, 1));
  await look(small);
  assert.match((await small.copyBack(ana)).error, /quota/);
  assert.deepEqual(readdirSync(join(root, "people", `u-${ANA}`, "files", "chat")), ["report.ods"]);
  const closed = await small.close(ana);
  assert.equal(closed.draft.replaces, "report.ods");
  assert.equal(desktops.state(ana).open, false);
});

test("what was saved and not copied outlives an idle close, is offered to its owner alone and keeps its saving rule", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace, clock, root } = await installation(t);
  const other = await installation(t, { tenant: "other" });
  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  save(engine);
  const savedAt = new Date(clock.now + 10 * MINUTE).toISOString();
  clock.now += 10 * MINUTE;
  await look(desktops);
  assert.equal(desktops.state(ana).open, false);
  assert.equal(await text(workspace, ana, "report.ods"), "the report", "nothing reached the folder");
  assert.deepEqual(await names(workspace, ana, ""), ["report.ods"]);

  for (const [desks, owner] of [[desktops, ben], [desktops, { userId: ANA, voice: "studio" }], [other.desktops, ana]]) {
    assert.deepEqual(await desks.open(owner, { draft: "resume" }), { ok: false, error: "there is no draft of yours to take up: it may have passed its day" });
    assert.equal((await desks.open(owner, { app: "writer" })).ok, true);
    await desks.close(owner);
  }
  const told = await desktops.open(ana, { path: DOCUMENT.name });
  assert.equal(told.ok, false);
  assert.deepEqual(told.draft, { file: "report.ods", savedAt, until: new Date(Date.parse(savedAt) + DAY).toISOString(), replaces: "report.ods" });
  assert.equal((await desktops.open(ana, { draft: "resume", replace: false })).ok, false, "nothing changes the choice");

  clock.now += MINUTE;
  assert.equal((await desktops.open(ana, { draft: "resume" })).desktop.replaces, "report.ods");
  await look(desktops);
  assert.equal((await desktops.close(ana)).draft.savedAt, savedAt, "taken up and left alone, its day runs on");
  await desktops.open(ana, { draft: "resume" });
  const copied = await desktops.copyBack(ana);
  assert.deepEqual([copied.path, copied.replaced], ["report.ods", true]);
  assert.equal(await text(workspace, ana, "report.ods"), EDITED.toString());
  assert.deepEqual(draftsOf(root), [], "copied back, so gone at once");
  assert.deepEqual(await desktops.close(ana), { ok: true });
});

test("a draft is left for good when refused, and deleted after a day with nobody asking, also by a service started later", { skip: NO_PROC }, async (t) => {
  let woken = 0;
  const { desktops, engine, make, clock, root } = await installation(t, { stayAwake: () => (woken += 1) });
  const keep = async (desks) => {
    await desks.open(ana, { path: DOCUMENT.name });
    save(engine);
    return (await desks.close(ana)).draft;
  };
  assert.ok(await keep(desktops));
  assert.equal((await desktops.open(ana, { app: "calc", draft: "discard" })).ok, true);
  assert.deepEqual(draftsOf(root), []);
  await desktops.close(ana);

  assert.ok(await keep(desktops));
  woken = 0;
  await look(desktops);
  assert.equal(woken, 1, "an idle service stays up while a draft is kept");
  const next = make();
  clock.now += DAY - 1;
  await look(next);
  assert.equal(draftsOf(root).length, 1);
  clock.now += 1;
  await look(next);
  assert.deepEqual(draftsOf(root), []);
});

test("a desktop whose document was closed gives up what was saved and is closed; the service stopping keeps it too", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  running(engine)[0].ended = true;
  await look(desktops);
  assert.equal(desktops.state(ana).open, false);
  assert.equal(engine.containers.size, 0);
  assert.ok((await desktops.open(ana)).draft);
  await desktops.open(ben, { path: DOCUMENT.name });
  save(engine);
  await desktops.stopAll();
  assert.equal(draftsOf(root).length, 2);
});

test("a temporary chat keeps no draft, and a draft is a file of theirs: kept when access ends, gone when they are erased", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, temporary: true });
  save(engine);
  await look(desktops);
  assert.deepEqual(await desktops.close(ana), { ok: true });
  assert.deepEqual(draftsOf(root), []);
  assert.equal((await desktops.open(ana, { temporary: true, draft: "resume" })).ok, false);

  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  await desktops.closePerson(ANA);
  assert.deepEqual(draftsOf(root), [`u-${ANA}`]);
  await eraseWorkspacePerson({ workspace, sandbox: null, desktops, egress: null }, { userId: ANA });
  assert.deepEqual(draftsOf(root), []);
  assert.equal(await workspace.holdsPerson(ANA), false);
});

test("a role that no longer gives a desktop closes it at the next look, and what was saved in it stays theirs as a draft", { skip: NO_PROC }, async (t) => {
  const without = new Set();
  const { desktops, engine, root } = await installation(t, { mayUse: (email) => !without.has(email) });
  await desktops.open(ana, { path: DOCUMENT.name, email: "ana@example.com" });
  await desktops.open(ben, { path: DOCUMENT.name, email: "ben@example.com" });
  save(engine);
  without.add("ana@example.com");
  await look(desktops);
  assert.deepEqual([desktops.state(ana).open, desktops.state(ben).open, engine.containers.size], [false, true, 1]);
  assert.deepEqual(draftsOf(root), [`u-${ANA}`]);
});

test("a copy back and a close at the same moment both end well", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  const [copied, closed] = await Promise.all([desktops.copyBack(ana), desktops.close(ana)]);
  assert.deepEqual([copied.ok, copied.path, closed], [true, "2-report.ods", { ok: true }]);
  assert.equal(await text(workspace, ana, "2-report.ods"), EDITED.toString());
  assert.deepEqual(draftsOf(root), []);
});

test("a desktop that lies about its files writes nothing: too long, endless, not a list, a name with a path, another length", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  const lie = async (list, file = (res) => res.end("x")) => {
    running(engine)[0].behaviour = (req, res) => (req.url === "/documents" ? list(res) : file(res));
    const answer = await desktops.copyBack(ana);
    assert.equal(answer.ok, false);
    return answer.error;
  };
  const listing = (...files) => (res) => res.end(JSON.stringify({ files }));
  assert.match(await lie((res) => res.end(Buffer.alloc(128 * 1024))), /answer is over/);
  assert.match(await lie((res) => res.end("{ nonsense")), /did not say which files/);
  assert.match(await lie(listing({ name: "../../escape.ods", size: 1, modified: 1 })), /did not say which files/);
  assert.match(await lie(listing({ name: "report.ods", size: 5, modified: 1 })), /still being saved/);
  assert.match(await lie(listing({ name: "report.ods", size: 1, modified: 1 }), (res) => res.end(Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1))), /answer is over/);
  assert.equal(await text(workspace, ana, "report.ods"), "the report");
  assert.deepEqual(await names(workspace, ana, ""), ["report.ods"]);
  assert.deepEqual(draftsOf(root), []);
  running(engine)[0].behaviour = (req, res) => (req.url === "/documents" ? listing({ name: "a:b*.ods", size: 1, modified: 2 })(res) : res.end("y"));
  assert.equal((await desktops.copyBack(ana)).path, "a_b_.ods", "a name is held to the workspace's own rule");
});

test("a full disk keeps no half draft, and the close says the last save was not kept", { skip: NO_PROC }, async (t) => {
  const { engine, make, root } = await installation(t);
  const drafts = createDrafts({ dir: root, tenantId: "acme" });
  const full = make({ drafts: { ...drafts, write: async () => Promise.reject(Object.assign(new Error("no space"), { code: "ENOSPC" })) } });
  await full.open(ana, { path: DOCUMENT.name });
  save(engine);
  assert.deepEqual(await full.close(ana), { ok: true, warning: "what was saved in the app last could not be kept as a draft" });
  assert.deepEqual(draftsOf(root), []);
});

test("one opening has one new file: later copies update it, the earlier version in the trash, unless it is no longer as the opening wrote it", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  const copy = async (bytes) => (save(engine, DOCUMENT.name, Buffer.from(bytes)), desktops.copyBack(ana));
  assert.equal((await copy("one")).path, "2-report.ods");
  for (const bytes of ["two", "three"]) {
    const next = await copy(bytes);
    assert.deepEqual([next.path, next.updated, next.why], ["2-report.ods", true, undefined]);
    assert.ok(next.previousVersion);
  }
  assert.deepEqual(await names(workspace, ana, ""), ["2-report.ods", "report.ods"]);
  assert.equal((await workspace.trash(ana)).items.length, 2);
  assert.equal(await text(workspace, ana, "report.ods"), "the report");

  await workspace.write(ana, { path: "2-report.ods", content: "edited by the person" });
  const changed = await copy("four");
  assert.deepEqual([changed.path, changed.updated], ["3-report.ods", undefined]);
  assert.match(changed.why, /2-report.ods, copied back before, was changed, moved or deleted/);
  assert.equal(await text(workspace, ana, "2-report.ods"), "edited by the person");
  await workspace.move(ana, { from: "3-report.ods", to: "kept.ods" });
  const moved = await copy("five");
  assert.match(moved.why, /moved or deleted/);
  assert.equal(await text(workspace, ana, "kept.ods"), "four");
  await workspace.delete(ana, { path: moved.path });
  const deleted = await copy("six");
  assert.deepEqual([deleted.path, deleted.updated], ["3-report.ods", undefined], "a free name again");
  assert.match(deleted.why, /moved or deleted/);
});

test("another format between two copies is another file, and each keeps its own", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  save(engine);
  assert.equal((await desktops.copyBack(ana)).replaced, true);
  save(engine, "report.docx", Buffer.from("word"));
  const word = await desktops.copyBack(ana);
  assert.deepEqual([word.path, word.replaced], ["report.docx", false]);
  assert.match(word.why, /saved as "report.docx" this time, not as "report.ods", so it is another file/);
  save(engine, "report.docx", Buffer.from("word again"));
  assert.deepEqual([(await desktops.copyBack(ana)).updated, await text(workspace, ana, "report.docx")], [true, "word again"]);
  save(engine, DOCUMENT.name, Buffer.from("the original again"));
  assert.deepEqual([(await desktops.copyBack(ana)).replaced, await text(workspace, ana, "report.ods")], [true, "the original again"]);
});

test("a draft taken up again goes on updating the file its opening had made", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  await desktops.copyBack(ana);
  save(engine, DOCUMENT.name, Buffer.from("saved after the copy"));
  assert.ok((await desktops.close(ana)).draft);
  await desktops.open(ana, { draft: "resume" });
  const copied = await desktops.copyBack(ana);
  assert.deepEqual([copied.path, copied.updated], ["2-report.ods", true]);
  assert.equal(await text(workspace, ana, "2-report.ods"), "saved after the copy");
  assert.deepEqual(await names(workspace, ana, ""), ["2-report.ods", "report.ods"]);
});

/** Records what the only desktop's front is asked, and holds the answer of each path `hold` takes until `release`. */
function watched(engine, hold, index = 0) {
  const asked = [];
  const held = [];
  running(engine)[index].behaviour = (req, res, container) => {
    asked.push(req.url.split("?")[0]);
    if (hold(req.url)) return held.push(() => engine.front(req, res, container));
    engine.front(req, res, container);
  };
  return { asked, held, release: () => ((hold = () => false), held.splice(0).forEach((answer) => answer())) };
}
const eventually = async (done) => {
  // A generous bound, for a loaded machine: it is only reached where the test fails.
  for (const end = Date.now() + 60_000; !(await done()); ) {
    assert.ok(Date.now() < end, "it did not happen");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("a temporary chat and a normal one never share a desktop", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  assert.match((await desktops.open(ana, { temporary: true })).error, /temporary chat does not share it/);
  await desktops.close(ana);
  await desktops.open(ana, { temporary: true });
  assert.match((await desktops.open(ana, { path: DOCUMENT.name })).error, /temporary chat's desktop is open/);
  assert.equal((await desktops.open(ana, { temporary: true })).already, true);
  assert.equal(engine.containers.size, 1);
});

test("a temporary opening is not told of the normal chat's draft, and its copy back leaves it", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  await desktops.close(ana);
  assert.equal((await desktops.open(ana, { path: DOCUMENT.name, temporary: true })).ok, true);
  save(engine, DOCUMENT.name, Buffer.from("temporary"));
  assert.equal((await desktops.copyBack(ana)).ok, true);
  await desktops.close(ana);
  assert.deepEqual(draftsOf(root), [`u-${ANA}`]);
});

test("a desktop slow to answer holds no other desktop's look, closing or draft expiry", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, clock, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  await desktops.open(ben, { path: DOCUMENT.name });
  running(engine)[0].save(DOCUMENT.name, EDITED);
  // Held for as long as the test goes: far longer than anything here takes.
  const slow = watched(engine, (url) => url.startsWith("/document?"));
  await desktops.tick();
  let over = false;
  desktops.settled().then(() => (over = true));
  await eventually(() => slow.held.length === 1);

  running(engine)[1].save(DOCUMENT.name, EDITED);
  // Looked at again and again: a look of theirs that was still going takes the next tick to see what was saved since.
  await eventually(async () => (await desktops.tick(), existsSync(join(root, "drafts", `u-${BEN}`, "acme", "studio", "draft.json"))));
  running(engine)[1].ended = true;
  await eventually(async () => (await desktops.tick(), !desktops.state(ben).open));
  clock.now += DAY;
  await desktops.tick();
  assert.deepEqual(draftsOf(root), [], "the old draft is deleted on time");
  assert.equal(over, false, "and the slow one has still not answered");
  slow.release();
  await desktops.settled();
  // The one look, and the last of the close that its eight hours brought: the ticks it was busy through queued no other behind them.
  assert.deepEqual(slow.asked, ["/documents", "/document", "/documents", "/documents"]);
});

test("a copy back and the look on a close wait their turn at the desktop", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine);
  const front = watched(engine, (url) => url.startsWith("/document?"));
  await desktops.tick();
  await eventually(() => front.held.length === 1);
  const copy = desktops.copyBack(ana);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(front.asked, ["/documents", "/document"], "the copy asks nothing while a look is going");
  front.release();
  assert.equal((await copy).ok, true);
  await desktops.settled();

  save(engine, DOCUMENT.name, Buffer.from("more"));
  const held = watched(engine, (url) => url.startsWith("/document?"));
  const second = desktops.copyBack(ana);
  await eventually(() => held.held.length === 1);
  const closed = desktops.close(ana);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(held.asked, ["/documents", "/document"], "the close asks nothing while a copy is going");
  held.release();
  assert.equal((await second).ok, true);
  assert.deepEqual(await closed, { ok: true });
  assert.deepEqual(draftsOf(root), []);
});

test("a document too large is never swapped for another file: the draft stays, and the copy and the close say which", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, root } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine, "report.pdf", Buffer.from("an export"));
  save(engine);
  await look(desktops);
  save(engine, DOCUMENT.name, Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1));
  await look(desktops);
  assert.match((await desktops.copyBack(ana)).error, /^"report.ods": the saved file is over/);
  const closed = await desktops.close(ana);
  assert.equal(closed.draft.file, "report.ods");
  assert.match(closed.warning, /could not be kept as a draft: "report.ods": the saved file is over/);
  await desktops.open(ana, { draft: "resume" });
  assert.equal((await desktops.read(ana)).content.toString(), EDITED.toString(), "the last good version");
});

test("a file below the one copied blocks nothing and is named without being fetched", { skip: NO_PROC }, async (t) => {
  const { desktops, engine } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine, "older.odt", Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1));
  save(engine, "report.docx", Buffer.from("good"));
  save(engine, "huge.pdf", Buffer.alloc(DESKTOP_DOCUMENT_BYTES + 1));
  const front = watched(engine, () => false);
  const copied = await desktops.copyBack(ana);
  assert.deepEqual([copied.path, copied.notCopied], ["report.docx", ["older.odt", "huge.pdf"]]);
  assert.equal(front.asked.filter((path) => path === "/document").length, 1, "only the copied one was downloaded");
  assert.match((await desktops.copyBack(ana, { file: "huge.pdf" })).error, /over the .* bytes a file can be/);
});

test("a file still being saved is waited for, never passed over for an older one", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine, "older.odt", Buffer.from("older"));
  save(engine);
  running(engine)[0].behaviour = (req, res, container) => (req.url === "/document?name=report.ods" ? res.end("half") : engine.front(req, res, container));
  assert.match((await desktops.copyBack(ana)).error, /still being saved/);
  assert.deepEqual(await names(workspace, ana, ""), ["report.ods"]);
});

test("two documents made in one desktop keep a file each, and a name that reads as another is refused", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { app: "writer" });
  const copy = async (name, bytes) => (save(engine, name, Buffer.from(bytes)), desktops.copyBack(ana));
  assert.equal((await copy("letter.odt", "letter")).path, "letter.odt");
  const second = await copy("invoice.odt", "invoice");
  assert.deepEqual([second.path, second.updated], ["invoice.odt", undefined]);
  assert.match(second.why, /this time, not as "letter.odt", so it is another file/);
  assert.deepEqual([(await copy("letter.odt", "letter, again")).updated, await text(workspace, ana, "letter.odt")], [true, "letter, again"]);
  assert.equal(await text(workspace, ana, "invoice.odt"), "invoice");
  assert.match((await copy("invoice\u202Efdp.odt", "x")).error, /change how it reads/);
  assert.deepEqual(await names(workspace, ana, ""), ["invoice.odt", "letter.odt", "report.ods"]);
});

test("a joiner is part of a name; a mark that turns it around is refused, and is not shown", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  const family = "\u{1F468}\u200D\u{1F469}.ods";
  await workspace.save(ana, { path: family, buffer: DOCUMENT.content });
  await desktops.open(ana, { path: family });
  save(engine, family);
  assert.equal((await desktops.copyBack(ana)).path, `2-${family}`);
  await desktops.close(ana);
  assert.match((await desktops.open(ana, { path: DOCUMENT.name, as: "a\u202Eb.ods" })).error, /plain file name/);

  await desktops.open(ana, { path: DOCUMENT.name });
  save(engine, "x\u202Efdp.odt", Buffer.from("turned"));
  save(engine);
  assert.deepEqual((await desktops.copyBack(ana)).notCopied, ["x?fdp.odt"]);
  save(engine, "y\u202Efdp.odt", Buffer.from("turned again"));
  assert.equal((await desktops.close(ana)).draft.file, "y?fdp.odt");
});

test("an original found changed is never replaced again by that opening, even once it reads as before", { skip: NO_PROC }, async (t) => {
  const { desktops, engine, workspace } = await installation(t);
  await desktops.open(ana, { path: DOCUMENT.name, replace: true });
  await workspace.write(ana, { path: DOCUMENT.name, content: "another's" });
  save(engine);
  assert.equal((await desktops.copyBack(ana)).path, "2-report.ods");
  await workspace.write(ana, { path: DOCUMENT.name, content: DOCUMENT.content.toString() });
  save(engine, DOCUMENT.name, Buffer.from("later"));
  const later = await desktops.copyBack(ana);
  assert.deepEqual([later.path, later.replaced, later.updated], ["2-report.ods", false, true]);
  assert.equal(await text(workspace, ana, DOCUMENT.name), "the report");
});
