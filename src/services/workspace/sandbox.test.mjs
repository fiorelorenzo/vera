// The run tool's logic with no container engine: what a run is refused for, what the service asks the daemon for (and that the guard allows exactly that), what it undoes after a
// run, and that nothing is left when a call fails or times out. The real container, behind the real guard, is `sandbox-docker.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSandboxCreate, sandboxPolicyFromTenant } from "../../install/docker-guard.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";
import { DEPLOY, MEMBER, OWNER, VALUE, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { sandboxRuntime } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";
import { COPY_LIMIT } from "./run-snapshot.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const JOBS = { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 8192 };
const IMAGE = "registry.example/vera-sandbox@sha256:" + "b".repeat(64);
const HOST = "/srv/host/workspace";
const CHAT = { userId: "uA", voice: "chat" };
const MAIL = { userId: "uA", voice: "mail" };

/**
 * Waits for a condition (a function, or one that answers a promise), bounded, never a fixed sleep. A run's folder, its snapshot and its container come about through several awaits on the disk, so on a loaded
 * machine "a run has started" is a state to wait for and not a time to wait out.
 */
const until = async (condition, what = "the condition") => {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/** The run's container is going: the folder and the home exist, the snapshot is taken, and the daemon has been asked to wait for it. */
const started = (docker) => until(() => docker.calls.some(([c]) => c === "wait"), "the container to be running");

/** A daemon that records what it is asked and runs nothing: `behave` decides what a run does to the folder and how it ends. */
function fakeDocker({ behave = async () => 0, hold = null, remove = null, labelled = null, kill = null } = {}) {
  const calls = [];
  let n = 0;
  const docker = {
    calls,
    async create(name, body) {
      calls.push(["create", name, body]);
      return `c${++n}`;
    },
    async start(id) {
      calls.push(["start", id]);
    },
    async wait(id) {
      calls.push(["wait", id]);
      const code = await (hold ? hold(id, calls) : behave(id));
      return code;
    },
    async kill(id) {
      calls.push(["kill", id]);
      await kill?.(id);
    },
    async logs() {
      return { stdout: Buffer.from("out"), stderr: Buffer.from("err"), stdoutBytes: 3, stderrBytes: 3 };
    },
    async remove(id) {
      calls.push(["remove", id]);
      await remove?.(id);
    },
    async labelled() {
      return labelled ? labelled() : ["left1", "left2"];
    },
  };
  return docker;
}

function setup(t, { docker = fakeDocker(), jobs = JOBS, image = IMAGE, quotaBytes, runWaitMs, ...timing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = createWorkspace({ dir, ...(quotaBytes ? { quotaBytes } : {}), ...(runWaitMs ? { runWaitMs } : {}) });
  const sandbox = createSandbox({ workspace, runs: sandboxRuntime(docker), tenantId: "t", image, hostRoot: HOST, jobs, ...timing });
  const files = (user = "uA", voice = "chat") => join(dir, "people", `u-${user}`, "files", voice);
  return { dir, workspace, sandbox, docker, files, home: (user = "uA", voice = "chat") => join(dir, "people", `u-${user}`, "home", voice) };
}

test("a run asks the daemon for the voice's folder and home under the host's workspace directory, held to the caps, and the guard allows exactly that", { skip: NO_PROC }, async (t) => {
  const s = setup(t);
  const r = await s.sandbox.run(CHAT, { runtime: "python", code: "print(1)" });
  assert.equal(r.ok, true);
  const [, name, body] = s.docker.calls.find(([c]) => c === "create");
  assert.match(name, /^vera-sandbox-t--[0-9a-f]{12}$/);
  assert.deepEqual(body.HostConfig.Binds, [`${HOST}/people/u-uA/files/chat:/work`, `${HOST}/people/u-uA/home/chat:/home/sandbox`]);
  assert.equal(body.HostConfig.NetworkMode, "none");
  assert.deepEqual(body.Cmd, ["python3", "-c", "print(1)"]);
  const policy = sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: HOST });
  assert.equal(checkSandboxCreate(policy, name, body), null, "the guard allows the body the service builds");
  // Whatever the interpreter, the same shape.
  for (const [runtime, bin] of [["node", "node"], ["shell", "bash"]]) {
    await s.sandbox.run(CHAT, { runtime, code: "x" });
    const [, n, b] = s.docker.calls.filter(([c]) => c === "create").at(-1);
    assert.equal(b.Cmd[0], bin);
    assert.equal(checkSandboxCreate(policy, n, b), null);
  }
});

test("the container is removed after every call, however it went: done, failed to start, past its time", { skip: NO_PROC }, async (t) => {
  const done = setup(t);
  await done.sandbox.run(CHAT, { runtime: "shell", code: "true" });
  assert.deepEqual(done.docker.calls.filter(([c]) => c === "remove"), [["remove", "c1"]]);

  const broken = fakeDocker();
  broken.start = async () => {
    throw new Error("cannot start");
  };
  const failed = setup(t, { docker: broken });
  const r = await failed.sandbox.run(CHAT, { runtime: "shell", code: "true" });
  assert.deepEqual([r.ok, r.error], [false, "the sandbox could not run this: cannot start"]);
  assert.deepEqual(broken.calls.filter(([c]) => c === "remove"), [["remove", "c1"]]);
  assert.equal((await failed.sandbox.run(CHAT, { runtime: "shell", code: "true" })).ok, false, "and the counters are free again: it ran, and failed the same way");

  let release;
  const stuck = fakeDocker({ hold: (id, calls) => new Promise((resolve) => (release = () => resolve(137))) });
  const slow = setup(t, { docker: stuck });
  const pending = slow.sandbox.run(CHAT, { runtime: "shell", code: "sleep 999", timeoutSeconds: 1 });
  // The time runs out: the container is killed, and only then does it report its exit.
  await until(() => stuck.calls.some(([c]) => c === "kill"), "the kill at the time limit");
  assert.deepEqual(stuck.calls.filter(([c]) => c === "kill"), [["kill", "c1"]]);
  release();
  const out = await pending;
  assert.deepEqual([out.ok, out.timedOut, out.exitCode], [true, true, 137]);
  assert.deepEqual(stuck.calls.filter(([c]) => c === "remove"), [["remove", "c1"]]);
});

test("what the run deletes or rewrites goes to the trash and what it makes is listed; a person restores a deleted file", { skip: NO_PROC }, async (t) => {
  const behave = async () => {
    const dir = s.files();
    rmSync(join(dir, "gone.txt"));
    writeFileSync(join(dir, "rewritten.txt"), "new");
    writeFileSync(join(dir, "made.txt"), "made");
    rmSync(join(dir, "folder"), { recursive: true });
    writeFileSync(join(dir, "same.txt"), "same"); // the same bytes written again
    return 0;
  };
  const s = setup(t, { docker: fakeDocker({ behave }) });
  const dir = s.files();
  mkdirSync(join(dir, "folder", "inner"), { recursive: true });
  writeFileSync(join(dir, "folder", "inner", "a.txt"), "a");
  writeFileSync(join(dir, "folder", "b.txt"), "b");
  writeFileSync(join(dir, "gone.txt"), "precious");
  writeFileSync(join(dir, "rewritten.txt"), "old");
  writeFileSync(join(dir, "same.txt"), "same");
  utimesSync(join(dir, "same.txt"), new Date(1000), new Date(1000));
  const r = await s.sandbox.run(CHAT, { runtime: "python", code: "x" });
  assert.equal(r.ok, true);
  assert.deepEqual([r.files.created, r.files.modified, r.files.deleted.sort()], [["made.txt"], ["rewritten.txt"], ["folder/", "gone.txt"]]);
  assert.deepEqual(r.files.trash.map((x) => [x.path, x.kind]).sort(), [["folder", "deleted"], ["gone.txt", "deleted"], ["rewritten.txt", "overwritten"]]);
  const trash = (await s.workspace.trash(CHAT)).items;
  assert.equal(trash.length, 3);
  const gone = trash.find((x) => x.path === "gone.txt");
  assert.equal((await s.workspace.restore(CHAT, { id: gone.id })).ok, true);
  assert.equal(readFileSync(join(dir, "gone.txt"), "utf8"), "precious");
  const folder = trash.find((x) => x.path === "folder");
  assert.equal((await s.workspace.restore(CHAT, { id: folder.id })).ok, true);
  assert.equal(readFileSync(join(dir, "folder", "inner", "a.txt"), "utf8"), "a", "a folder comes back whole");
  const old = trash.find((x) => x.path === "rewritten.txt");
  assert.equal((await s.workspace.restore(CHAT, { id: old.id })).ok, false, "the place is taken by the new version");
  await s.workspace.delete(CHAT, { path: "rewritten.txt" });
  assert.equal((await s.workspace.restore(CHAT, { id: old.id })).ok, true);
  assert.equal(readFileSync(join(dir, "rewritten.txt"), "utf8"), "old", "the version before the run is what the trash kept");
  assert.deepEqual(readdirSync(join(s.dir, "people", "u-uA", "snap")), [], "no snapshot is left behind");
});

test("a file replaced by a rename keeps its old bytes; a large file rewritten in place cannot, and the answer says so; a large file removed can be restored", { skip: NO_PROC }, async (t) => {
  const s = setup(t, {
    docker: fakeDocker({
      behave: async () => {
        const dir = s.files();
        writeFileSync(join(dir, "new.txt"), "fresh");
        renameSync(join(dir, "new.txt"), join(dir, "swapped.txt"));
        writeFileSync(join(dir, "big-rewritten.bin"), "x");
        rmSync(join(dir, "big-removed.bin"));
        return 0;
      },
    }),
  });
  const dir = s.files();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "swapped.txt"), "before");
  for (const name of ["big-rewritten.bin", "big-removed.bin"]) {
    writeFileSync(join(dir, name), "");
    truncateSync(join(dir, name), COPY_LIMIT + 1);
  }
  const r = await s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  assert.deepEqual(r.files.rewrittenInPlaceWithoutBackup, ["big-rewritten.bin"]);
  const items = (await s.workspace.trash(CHAT)).items;
  assert.deepEqual(items.map((x) => x.path).sort(), ["big-removed.bin", "swapped.txt"]);
  await s.workspace.delete(CHAT, { path: "swapped.txt" });
  assert.equal((await s.workspace.restore(CHAT, { id: items.find((x) => x.path === "swapped.txt").id })).ok, true);
  assert.equal(readFileSync(join(dir, "swapped.txt"), "utf8"), "before");
  assert.equal((await s.workspace.restore(CHAT, { id: items.find((x) => x.path === "big-removed.bin").id })).ok, true);
});

test("a symlink the code makes is never followed, kept or listed as a file of the person's", { skip: NO_PROC }, async (t) => {
  const s = setup(t, {
    docker: fakeDocker({
      behave: async () => {
        symlinkSync("/etc/passwd", join(s.files(), "link"));
        return 0;
      },
    }),
  });
  mkdirSync(s.files(), { recursive: true });
  const r = await s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  assert.deepEqual([r.files.created, r.files.trash], [[], []]);
  assert.equal((await s.workspace.list(CHAT, {})).entries.length, 0, "the file tools do not show it either");
});

test("a run is refused without a voice, with the wrong arguments, past the time limit, or without an image, before anything is started", async (t) => {
  const s = setup(t);
  const no = async (caller, args, pattern) => {
    const r = await s.sandbox.run(caller, args);
    assert.equal(r.ok, false);
    assert.match(r.error, pattern);
  };
  await no({ userId: "uA" }, { runtime: "shell", code: "x" }, /belongs to an agent/);
  await no(CHAT, { runtime: "ruby", code: "x" }, /runtime is one of/);
  await no(CHAT, { runtime: "python", code: "" }, /non-empty/);
  await no(CHAT, { runtime: "python", code: "x".repeat(100 * 1024 + 1) }, /at most/);
  await no(CHAT, { runtime: "python", code: "x\0" }, /NUL/);
  await no(CHAT, { runtime: "python", code: "x", timeoutSeconds: 301 }, /above this installation's limit of 300/);
  await no(CHAT, { runtime: "python", code: "x", timeoutSeconds: 0 }, /positive integer/);
  await no({ userId: "../x", voice: "chat" }, { runtime: "python", code: "x" }, /no workspace a run can use/);
  await no({ userId: "uA", voice: "../chat" }, { runtime: "python", code: "x" }, /no agent folder/);
  assert.deepEqual(s.docker.calls, []);
  const bare = setup(t, { image: null });
  assert.match((await bare.sandbox.run(CHAT, { runtime: "python", code: "x" })).error, /no sandbox image/);
  assert.deepEqual(bare.docker.calls, []);
});

test("one run of a voice at a time, the person's cap, and the memory of all of them", { skip: NO_PROC }, async (t) => {
  const releases = [];
  let open = true;
  const docker = fakeDocker({ hold: () => (open ? new Promise((resolve) => releases.push(() => resolve(0))) : 0) });
  const s = setup(t, { docker, runWaitMs: 100, jobs: { ...JOBS, concurrentPerPerson: 2, totalMemoryMb: 6144 } });
  const go = (caller) => s.sandbox.run(caller, { runtime: "shell", code: "sleep" });
  const first = go({ userId: "uA", voice: "chat" });
  await until(() => releases.length === 1, "the first run");
  assert.match((await go({ userId: "uA", voice: "chat" })).error, /still going/, "the same voice twice");
  const second = go({ userId: "uA", voice: "mail" });
  await until(() => releases.length === 2, "the second run");
  assert.match((await go({ userId: "uA", voice: "docs" })).error, /2 runs of yours are going/, "a third of one person's");
  const third = go({ userId: "uB", voice: "chat" });
  await until(() => releases.length === 3, "the third run");
  assert.match((await go({ userId: "uC", voice: "chat" })).error, /memory/, "3 x 2 GiB is all the machine has");
  open = false;
  releases.forEach((release) => release());
  assert.equal((await Promise.all([first, second, third])).every((r) => r.ok), true);
  assert.equal((await go({ userId: "uC", voice: "chat" })).ok, true, "what ended freed its place");
});

test("a person at their quota runs nothing; a home over its limit has its caches cleared, and one still over is refused", { skip: NO_PROC }, async (t) => {
  const full = setup(t, { quotaBytes: 10 });
  mkdirSync(full.files(), { recursive: true });
  writeFileSync(join(full.files(), "big.txt"), "x".repeat(20));
  assert.match((await full.sandbox.run(CHAT, { runtime: "shell", code: "x" })).error, /quota/);
  assert.deepEqual(full.docker.calls, []);

  const s = setup(t, { jobs: { ...JOBS, homeMb: 100 } });
  const home = s.home();
  mkdirSync(join(home, ".cache"), { recursive: true });
  writeFileSync(join(home, ".cache", "blob"), "");
  truncateSync(join(home, ".cache", "blob"), 101 * 1024 ** 2);
  assert.equal((await s.sandbox.run(CHAT, { runtime: "shell", code: "x" })).ok, true);
  assert.equal(existsSync(join(home, ".cache")), false, "the caches went");
  writeFileSync(join(home, "data.bin"), "");
  truncateSync(join(home, "data.bin"), 101 * 1024 ** 2);
  assert.match((await s.sandbox.run(CHAT, { runtime: "shell", code: "x" })).error, /over its 104857600 byte limit/);
});

test("a person's runs see their own paths: the home of one voice is not the home of another or of another person", { skip: NO_PROC }, async (t) => {
  const s = setup(t);
  for (const caller of [{ userId: "uA", voice: "chat" }, { userId: "uA", voice: "mail" }, { userId: "uB", voice: "chat" }]) await s.sandbox.run(caller, { runtime: "shell", code: "x" });
  const binds = s.docker.calls.filter(([c]) => c === "create").map(([, , body]) => body.HostConfig.Binds);
  assert.deepEqual(binds, [
    [`${HOST}/people/u-uA/files/chat:/work`, `${HOST}/people/u-uA/home/chat:/home/sandbox`],
    [`${HOST}/people/u-uA/files/mail:/work`, `${HOST}/people/u-uA/home/mail:/home/sandbox`],
    [`${HOST}/people/u-uB/files/chat:/work`, `${HOST}/people/u-uB/home/chat:/home/sandbox`],
  ]);
});

test("a service that died mid-run leaves containers that the next start removes, and a stopping one removes its own", { skip: NO_PROC }, async (t) => {
  let release;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (release = () => resolve(0))) });
  const s = setup(t, { docker });
  await s.sandbox.sweep();
  assert.deepEqual(docker.calls.filter(([c]) => c === "remove"), [["remove", "left1"], ["remove", "left2"]]);
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  await s.sandbox.stopAll();
  assert.deepEqual(docker.calls.filter(([c]) => c === "remove").at(-1), ["remove", "c1"]);
  release();
  await pending;
});

/** For the one thing a condition cannot show: that nothing has happened yet. It can only pass too soon, never fail for being slow. */
const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

test("a voice's own write, edit, move, delete and restore wait for its own run to settle, and land after the run's own changes", { skip: NO_PROC }, async (t) => {
  let end;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))) });
  const s = setup(t, { docker });
  for (const name of ["edit.txt", "move.txt", "delete.txt", "gone.txt"]) await s.workspace.write(CHAT, { path: name, content: name });
  const trashed = (await s.workspace.delete(CHAT, { path: "gone.txt" })).trashId;
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  // The run's container writes the file the voice is about to write: the write must come after it.
  writeFileSync(join(s.files(), "item.json"), "from the run");
  let landed = 0;
  const calls = [
    s.workspace.write(CHAT, { path: "item.json", content: "from the write" }),
    s.workspace.edit(CHAT, { path: "edit.txt", find: "edit", replace: "edited" }),
    s.workspace.move(CHAT, { from: "move.txt", to: "moved.txt" }),
    s.workspace.delete(CHAT, { path: "delete.txt" }),
    s.workspace.restore(CHAT, { id: trashed }),
  ].map((p) => p.then((r) => (landed++, r)));
  await settle();
  assert.equal(landed, 0, "nothing is written while the run may still be writing");
  assert.equal(readFileSync(join(s.files(), "item.json"), "utf8"), "from the run");
  end();
  assert.equal((await pending).ok, true);
  assert.deepEqual((await Promise.all(calls)).map((r) => r.ok), [true, true, true, true, true]);
  assert.equal(readFileSync(join(s.files(), "item.json"), "utf8"), "from the write", "the write's content is what the file holds, not the run's");
  assert.equal(readFileSync(join(s.files(), "edit.txt"), "utf8"), "edited.txt");
  assert.deepEqual([existsSync(join(s.files(), "move.txt")), existsSync(join(s.files(), "moved.txt")), existsSync(join(s.files(), "delete.txt")), existsSync(join(s.files(), "gone.txt"))], [false, true, false, true]);
});

test("a second run of a voice waits for its first and runs after it, never beside it; three go one after the other", { skip: NO_PROC }, async (t) => {
  let active = 0;
  let overlap = false;
  const order = [];
  const s = setup(t, {
    docker: fakeDocker({
      hold: async () => {
        if (++active > 1) overlap = true;
        order.push("start");
        await new Promise((resolve) => setTimeout(resolve, 40));
        active--;
        return 0;
      },
    }),
    jobs: { ...JOBS, concurrentPerPerson: 1 },
  });
  const rs = await Promise.all([1, 2, 3].map(() => s.sandbox.run(CHAT, { runtime: "shell", code: "x" })));
  assert.deepEqual(rs.map((r) => r.ok), [true, true, true]);
  assert.equal(overlap, false, "never two at once");
  assert.equal(order.length, 3);
});

test("a second run that outlasts the wait is refused, saying the voice's own run was still going and about how long it waited", { skip: NO_PROC }, async (t) => {
  let end;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))) });
  const s = setup(t, { runWaitMs: 150, docker });
  const first = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  const began = Date.now();
  const refused = await s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /^this agent's own run was still going: waited about 1 s/);
  assert.ok(Date.now() - began >= 140 && Date.now() - began < 2000);
  end();
  assert.equal((await first).ok, true);
});

test("a voice's own write that outlasts the wait is refused, saying it was its own run still going and about how long it waited", { skip: NO_PROC }, async (t) => {
  let end;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))) });
  const s = setup(t, { runWaitMs: 150, docker });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  const began = Date.now();
  const refused = await s.workspace.write(CHAT, { path: "tmp/item.json", content: "x" });
  assert.deepEqual([refused.ok, refused.status], [false, 409]);
  assert.match(refused.error, /^409: this agent's own run is still in progress and its files are in use; waited about 1 s for it to end/);
  assert.ok(Date.now() - began >= 140 && Date.now() - began < 2000, "it waited the bound, not the run");
  assert.equal(existsSync(join(s.files(), "tmp")), false, "nothing was written");
  end();
  assert.equal((await pending).ok, true);
  assert.equal((await s.workspace.write(CHAT, { path: "tmp/item.json", content: "x" })).ok, true, "open again once the run is settled");
});

test("while a voice has a run, every read of its folder, and every call of the person on the Files page, is refused with a 409, and the other voices and the end of the run are not affected", { skip: NO_PROC }, async (t) => {
  let end;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))) });
  const s = setup(t, { docker });
  await s.workspace.write(CHAT, { path: "a.txt", content: "a" });
  await s.workspace.write(MAIL, { path: "m.txt", content: "mail" });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  const person = { userId: "uA" };
  const refusals = await Promise.all([
    s.workspace.list(CHAT, {}), s.workspace.read(CHAT, { path: "a.txt" }), s.workspace.search(CHAT, { query: "a" }), s.workspace.stat(CHAT, { path: "a.txt" }), s.workspace.trash(CHAT),
    s.workspace.list(person, { path: "chat" }), s.workspace.read(person, { path: "chat/a.txt" }), s.workspace.move(person, { from: "mail/m.txt", to: "chat/m.txt" }),
    s.workspace.write(person, { path: "chat/b.txt", content: "b" }), s.workspace.delete(person, { path: "chat/a.txt" }),
  ]);
  for (const r of refusals) assert.deepEqual([r.ok, r.status, /^409: a run of this agent is in progress/.test(r.error)], [false, 409, true]);
  assert.equal((await s.workspace.read(MAIL, { path: "m.txt" })).content, "mail", "another voice of the person is not locked");
  assert.deepEqual((await s.workspace.search(person, { query: "mail" })).matches.map((m) => m.path), ["mail/m.txt"], "the person's search passes over the voice that is running");
  assert.match((await s.workspace.beginRun(CHAT, { homeBytes: 1e9 })).error, /still going/);
  end();
  assert.equal((await pending).ok, true);
  assert.equal((await s.workspace.read(CHAT, { path: "a.txt" })).content, "a", "open again once the run is settled");
  const failed = await s.workspace.beginRun({ userId: "uA", voice: "docs" }, { homeBytes: 0 });
  assert.equal(failed.ok, true);
  await s.workspace.endRun(failed.run);
  const refused = await s.workspace.beginRun({ userId: "uA", voice: "legal" }, { homeBytes: -1 });
  assert.equal(refused.ok, false, "a refused beginning");
  assert.equal((await s.workspace.write({ userId: "uA", voice: "legal" }, { path: "x", content: "x" })).ok, true, "...leaves the voice unlocked");
});

test("a container that will not be removed keeps its voice locked, its slot and its memory, fails the call, and is settled when a later try removes it", { skip: NO_PROC }, async (t) => {
  let removable = false;
  const docker = fakeDocker({
    behave: async () => {
      rmSync(join(s.files(), "gone.txt"), { force: true });
      return 0;
    },
    remove: () => {
      if (!removable) throw new Error("device busy");
    },
  });
  const s = setup(t, { docker, runWaitMs: 100, removeRetryMs: 1, stuckRetryMs: 30, jobs: { ...JOBS, concurrentPerPerson: 1 } });
  await s.workspace.write(CHAT, { path: "gone.txt", content: "precious" });
  const r = await s.sandbox.run(CHAT, { runtime: "shell", code: "rm gone.txt" });
  assert.equal(r.ok, false);
  assert.match(r.error, /could not be removed/);
  assert.equal(docker.calls.filter(([c]) => c === "remove").length, 4, "it was tried a bounded number of times");
  // Closed to the next run, to the tools, to the person's other voices' slot, and nothing is snapshotted over it.
  const creates = () => docker.calls.filter(([c]) => c === "create").length;
  assert.match((await s.sandbox.run(CHAT, { runtime: "shell", code: "x" })).error, /still going/);
  assert.match((await s.sandbox.run(MAIL, { runtime: "shell", code: "x" })).error, /1 runs of yours/);
  assert.equal((await s.workspace.read(CHAT, { path: "gone.txt" })).status, 409);
  assert.equal(creates(), 1);
  removable = true;
  // The next try of the service removes the container and settles the run: the voice is open again once it has.
  await until(async () => (await s.workspace.stat(CHAT, { path: "" })).status === undefined, "the late settling of the run");
  assert.equal(readdirSync(join(s.dir, "people", "u-uA", "snap")).length, 0, "settled, the snapshot is gone");
  const trash = (await s.workspace.trash(CHAT)).items;
  assert.deepEqual(trash.map((x) => x.path), ["gone.txt"], "what the run deleted is in the trash after all");
  const again = await s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  assert.equal(again.ok, true, again.error);
});

test("a removal that fails and then goes is retried within the call, and the call succeeds", { skip: NO_PROC }, async (t) => {
  let failures = 2;
  const docker = fakeDocker({ remove: () => { if (failures-- > 0) throw new Error("busy"); } });
  const s = setup(t, { docker, removeRetryMs: 1 });
  assert.equal((await s.sandbox.run(CHAT, { runtime: "shell", code: "x" })).ok, true);
  assert.equal(docker.calls.filter(([c]) => c === "remove").length, 3);
});

test("a run that cannot be settled keeps its snapshot, names where, and opens the voice's files again", { skip: NO_PROC }, async (t) => {
  const s = setup(t);
  await s.workspace.write(CHAT, { path: "keep.txt", content: "earlier" });
  const begun = await s.workspace.beginRun(CHAT, { homeBytes: 1e9 });
  rmSync(s.files(), { recursive: true }); // the folder is gone: the comparison cannot be made
  const ended = await s.workspace.endRun(begun.run);
  assert.equal(ended.ok, false);
  assert.equal(ended.snapshot, begun.run.snap);
  assert.equal(readFileSync(join(ended.snapshot, "keep.txt"), "utf8"), "earlier", "the earlier version is still there");
  assert.equal((await s.workspace.stat(CHAT, { path: "" })).status, undefined, "the voice is not locked for ever");
});

test("a sweep leaves the containers of runs going now alone and is tried again while the guard's socket is not there yet", { skip: NO_PROC }, async (t) => {
  let end;
  let list = ["c1", "left"];
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))), labelled: () => list });
  const s = setup(t, { docker });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await started(docker);
  await s.sandbox.sweep();
  assert.deepEqual(docker.calls.filter(([c]) => c === "remove"), [["remove", "left"]], "c1 is a run in progress");
  end();
  await pending;

  let tries = 0;
  const late = fakeDocker({ labelled: () => { if (++tries < 3) throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" }); return ["old"]; } });
  const l = setup(t, { docker: late });
  await l.sandbox.sweep({ attempts: 5, delayMs: 1 });
  assert.deepEqual([tries, late.calls.filter(([c]) => c === "remove")], [3, [["remove", "old"]]]);
  const never = setup(t, { docker: fakeDocker({ labelled: () => { throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" }); } }) });
  await assert.rejects(never.sandbox.sweep({ attempts: 2, delayMs: 1 }), /ENOENT/);
  const refused = setup(t, { docker: fakeDocker({ labelled: () => { throw new Error("guard refused"); } }) });
  await assert.rejects(refused.sandbox.sweep({ attempts: 5, delayMs: 1 }), /guard refused/, "another failure is not retried");
});

test("a run that fills the disk is killed when the person's files pass their quota or the home passes its limit, and the answer says why", { skip: NO_PROC }, async (t) => {
  const run = async (what, jobs, quotaBytes) => {
    const resolvers = [];
    const docker = fakeDocker({ hold: () => new Promise((resolve) => resolvers.push(resolve)), kill: () => resolvers.forEach((resolve) => resolve(137)) });
    const s = setup(t, { docker, jobs, quotaBytes, watchMs: 20 });
    const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "fill" });
    await started(docker);
    what(s);
    const out = await pending;
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(docker.calls.filter(([c]) => c === "kill"), [["kill", "c1"]]);
    assert.equal(out.timedOut, false);
    assert.equal(out.exitCode, 137);
    assert.equal(out.hint, undefined, "the reason is the limit's, not a guess");
    return out;
  };
  const files = await run((s) => writeFileSync(join(s.files(), "big"), "x".repeat(5000)), JOBS, 1000);
  assert.match(files.stoppedBecause, /files passed their 1000 byte quota/);
  const home = await run((s) => writeFileSync(join(s.home(), "big"), "x".repeat(2 * 1024 ** 2)), { ...JOBS, homeMb: 1 });
  assert.match(home.stoppedBecause, /home passed its 1 MiB limit/);
});

test("a run within its limits is measured and left alone", { skip: NO_PROC }, async (t) => {
  const resolvers = [];
  const docker = fakeDocker({ hold: () => new Promise((resolve) => resolvers.push(resolve)) });
  const s = setup(t, { docker, watchMs: 10 });
  // What the watch measured, as the service asked for it.
  const measured = [];
  const measure = s.workspace.measureRun;
  s.workspace.measureRun = async (run) => {
    const used = await measure(run);
    measured.push(used);
    return used;
  };
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  await started(docker);
  writeFileSync(join(s.files(), "small"), "x");
  await until(() => measured.some((used) => used.filesBytes > 0), "a measurement that saw the file");
  resolvers.forEach((resolve) => resolve(0));
  const out = await pending;
  assert.deepEqual([out.exitCode, out.stoppedBecause, docker.calls.filter(([c]) => c === "kill").length], [0, undefined, 0]);
});

test("a file that cannot be read for its backup refuses the run, never leaving it unprotected and silent", { skip: NO_PROC }, async (t) => {
  if (process.getuid() === 0) return t.skip("root reads everything");
  const s = setup(t);
  await s.workspace.write(CHAT, { path: "locked.txt", content: "mine" });
  chmodSync(join(s.files(), "locked.txt"), 0o000);
  const r = await s.sandbox.run(CHAT, { runtime: "shell", code: "rm locked.txt" });
  assert.deepEqual([r.ok, r.error], [false, "the filesystem refused it (EACCES)"]);
  assert.deepEqual(s.docker.calls, [], "nothing was started");
  chmodSync(join(s.files(), "locked.txt"), 0o600);
  assert.equal((await s.workspace.read(CHAT, { path: "locked.txt" })).ok, true, "and the voice is not left locked");
});

// --- the way out: the person's socket, bound when the egress service has made it ----------------------------------------------------------------------------------------------

const SOCKETS = "/srv/host/sockets/sandbox";
const PEOPLE = { userId: "uA", voice: "chat", email: "a@example.com" };

test("a run is given its person's egress socket directory, read-only, once the egress service has made the socket, and the guard allows exactly that", { skip: NO_PROC }, async (t) => {
  const asked = [];
  const control = { ensure: async (who) => (asked.push(who), { ok: true }) };
  const s = setup(t, { egress: { root: SOCKETS, control } });
  const r = await s.sandbox.run(PEOPLE, { runtime: "shell", code: "curl https://example.com" });
  assert.equal(r.ok, true);
  assert.equal(r.network, undefined, "nothing to say when it went as planned");
  assert.deepEqual(asked, [{ userId: "uA", email: "a@example.com" }], "the person, from the signed identity, and nothing else");
  const [, name, body] = s.docker.calls.find(([c]) => c === "create");
  assert.deepEqual(body.HostConfig.Binds, [`${HOST}/people/u-uA/files/chat:/work`, `${HOST}/people/u-uA/home/chat:/home/sandbox`, `${SOCKETS}/u-uA:/run/vera/egress:ro`]);
  assert.equal(body.HostConfig.NetworkMode, "none", "the container has no interface: the socket is the way out");
  assert.deepEqual(body.Env.filter((e) => /proxy/i.test(e)), [], "the image's entry sets the proxy, not the service");
  const policy = sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: HOST, egressRoot: SOCKETS });
  assert.equal(checkSandboxCreate(policy, name, body), null);
  // A guard that was given no egress root does not allow it: the two sides are set from the same variable, and a mismatch is a refusal, not a silent network.
  const bare = sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: HOST });
  assert.match(checkSandboxCreate(bare, name, body), /exactly two/);
});

test("when the egress service cannot make the socket the run goes without a network and the answer says why; the person is never someone else's", { skip: NO_PROC }, async (t) => {
  const s = setup(t, { egress: { root: SOCKETS, control: { ensure: async () => ({ ok: false, error: "the egress service is not running" }) } } });
  const r = await s.sandbox.run(PEOPLE, { runtime: "python", code: "print(1)" });
  assert.equal(r.ok, true);
  assert.equal(r.network, "none for this run: the egress service is not running");
  const [, , body] = s.docker.calls.find(([c]) => c === "create");
  assert.equal(body.HostConfig.Binds.length, 2);
  // Another person's run asks for that person's own socket.
  const asked = [];
  const t2 = setup(t, { egress: { root: SOCKETS, control: { ensure: async (who) => (asked.push(who.userId), { ok: true }) } } });
  await t2.sandbox.run({ userId: "uB", voice: "chat", email: "b@example.com" }, { runtime: "python", code: "x" });
  const [, , second] = t2.docker.calls.find(([c]) => c === "create");
  assert.equal(second.HostConfig.Binds[2], `${SOCKETS}/u-uB:/run/vera/egress:ro`);
  assert.deepEqual(asked, ["uB"]);
});

test("an installation with no egress service runs as before: two binds, no question asked, nothing to report", { skip: NO_PROC }, async (t) => {
  const s = setup(t);
  const r = await s.sandbox.run(PEOPLE, { runtime: "python", code: "x" });
  assert.equal(r.network, undefined);
  assert.equal(s.docker.calls.find(([c]) => c === "create")[2].HostConfig.Binds.length, 2);
});

// --- keys: a run that names them is given a token of its own, and loses it and every lease when the call ends ---------------------------------------------------------------------

const SERVICE_KEY = `broker-key-${"k".repeat(40)}`;
const JOBS_KEY = `jobs-key-${"j".repeat(40)}`;
const EGRESS_KEY = `egress-key-${"e".repeat(40)}`;
const OWN = { userId: "uA", voice: "chat", email: OWNER };
const MEM = { userId: "uB", voice: "chat", email: MEMBER };

/** The real broker behind its real door, and the workspace service's client of it: the key it holds mints and ends a job's token and does nothing else. */
async function withBroker(t, prepare = () => {}) {
  const f = makeBroker();
  prepare(f);
  const server = createBrokerServer({ broker: f.broker, key: () => SERVICE_KEY, egressKey: () => EGRESS_KEY, jobsKey: () => JOBS_KEY });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  // `container(token, person)` is the container's side: what the egress service's relay does for a token that came in on `person`'s socket. The workspace service's own client (`leases`) cannot.
  const relay = createBrokerClient({ url, key: () => EGRESS_KEY });
  return { f, url, leases: createBrokerClient({ url, key: () => JOBS_KEY }), service: createBrokerClient({ url, key: () => SERVICE_KEY }), container: (token, person = OWNER) => relay.asRelayedJob(token, person) };
}
const INJECTED = (f) => {
  f.seal("sandbox-api", `${VALUE}-injected`);
  f.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
};
const withKeys = (t, broker, over = {}) => setup(t, { egress: { root: SOCKETS, control: { ensure: async () => ({ ok: true }) } }, leases: broker.leases, ...over });
const created = (docker) => docker.calls.filter(([c]) => c === "create");
/** The token a run was given, as the container sees it, from the body the service asked the daemon for. */
const tokenOf = (docker, id = "c1") => created(docker)[Number(id.slice(1)) - 1][2].Env.find((entry) => entry.startsWith("VERA_LEASE_TOKEN="))?.slice("VERA_LEASE_TOKEN=".length);
const status = (promise) => promise.then(() => null, (err) => err.status);

test("a run that names a granted key is given a token for that run alone, leases the key in the container, and the token and the lease are gone when the call ends", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  let seen = null;
  const docker = fakeDocker({
    behave: async (id) => {
      // What `vera-lease` does in the container: ask for the key with the token the run was given, read it, give it back.
      const job = broker.container(tokenOf(docker, id));
      seen = { listed: (await job.grants()).secrets.map((entry) => entry.name), token: tokenOf(docker, id) };
      const lease = await job.issue({ secret: "deploy-token" });
      seen.value = (await job.use(lease.lease.id)).value;
      seen.lease = lease.lease.id;
      seen.second = (await job.issue({ secret: "deploy-token" })).lease.id;
      return 0;
    },
  });
  const s = withKeys(t, broker, { docker });
  const r = await s.sandbox.run(OWN, { runtime: "shell", code: "vera-lease get deploy-token", secrets: ["deploy-token"] });
  assert.equal(r.ok, true);
  assert.deepEqual(seen.listed, ["deploy-token"], "the token names the keys of the call and no other");
  assert.equal(seen.value, DEPLOY, "the container read the key through its token");
  assert.equal(r.keysWarning, undefined);
  // The body the service built is one the guard allows, with the token in the one variable made for it and the socket directory it is leased through.
  const [, name, body] = created(docker)[0];
  assert.deepEqual(body.Env.filter((entry) => entry.startsWith("VERA_")), [`VERA_LEASE_TOKEN=${seen.token}`]);
  assert.equal(body.HostConfig.Binds[2], `${SOCKETS}/u-uA:/run/vera/egress:ro`);
  assert.equal(checkSandboxCreate(sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: HOST, egressRoot: SOCKETS }), name, body), null);
  // After the call: the token is refused, and so is every lease it made, which the broker says it ended.
  const job = broker.container(seen.token);
  assert.equal(await status(job.use(seen.lease)), 401);
  assert.equal(await status(job.issue({ secret: "deploy-token" })), 401);
  const made = (await broker.service.list({ secret: "deploy-token" })).leases;
  assert.deepEqual(made.map((lease) => lease.state), ["revoked", "revoked"]);
  assert.deepEqual(made.map((lease) => lease.holder.person), [OWNER, OWNER]);
  assert.match(broker.f.auditText(), /"action":"job\.revoke"/);
});

test("the keys end when the run is killed for its time, when the daemon cannot start it, and when a call fails before it begins", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  // Past its time: the token works while the run goes, and is refused when the call returns.
  let release;
  let during = null;
  const stuck = fakeDocker({
    hold: async (id) => {
      const job = broker.container(tokenOf(stuck, id));
      during = (await job.use((await job.issue({ secret: "deploy-token" })).lease.id)).value;
      return new Promise((resolve) => (release = () => resolve(137)));
    },
  });
  const slow = withKeys(t, broker, { docker: stuck });
  const pending = slow.sandbox.run(OWN, { runtime: "shell", code: "sleep 999", secrets: ["deploy-token"], timeoutSeconds: 1 });
  await until(() => stuck.calls.some(([c]) => c === "kill"), "the kill at the time limit");
  assert.equal(during, DEPLOY);
  assert.equal(await status(broker.container(tokenOf(stuck)).grants()), null, "valid until the call ends, which is when the container is gone");
  release();
  const out = await pending;
  assert.deepEqual([out.ok, out.timedOut], [true, true]);
  assert.equal(await status(broker.container(tokenOf(stuck)).grants()), 401);
  assert.deepEqual((await broker.service.list({ secret: "deploy-token" })).leases.map((lease) => lease.state), ["revoked"]);

  // The daemon cannot start it.
  const broken = fakeDocker();
  broken.start = async () => {
    throw new Error("cannot start");
  };
  const failed = withKeys(t, broker, { docker: broken });
  assert.equal((await failed.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] })).ok, false);
  assert.equal(await status(broker.container(tokenOf(broken)).grants()), 401, "the token that was minted for a run that never ran is ended");

  // The voice's files are busy: the call returns before any container, and the token minted for it is not left behind.
  const busy = withKeys(t, broker, { runWaitMs: 100 });
  const started = new Promise((resolve) => {
    busy.docker.wait = async () => {
      resolve();
      await new Promise((r) => setTimeout(r, 300));
      return 0;
    };
  });
  const first = busy.sandbox.run(OWN, { runtime: "shell", code: "true" });
  await started;
  const refused = await busy.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] });
  assert.match(refused.error, /still going/);
  await first;
  const mints = [...broker.f.auditText().matchAll(/"action":"job\.mint"/g)].length;
  const ends = [...broker.f.auditText().matchAll(/"action":"job\.revoke"/g)].length;
  assert.equal(mints, ends, "every token minted was ended");
});

test("a key is refused before anything starts when it is not granted to the person's sandbox, is another person's, does not exist or is added to requests by the proxy; a key that asks first is named but not lent", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t, INJECTED);
  const s = withKeys(t, broker);
  for (const [secrets, reason] of [
    [["keeper-own"], /no key named "keeper-own" is granted to your sandbox/],
    [["run-only"], /no key named "run-only" is granted/],
    [["there-is-none"], /no key named "there-is-none" is granted/],
    [["deploy-token", "keeper-own"], /no key named "keeper-own"/],
    [["sandbox-api"], /"sandbox-api" is added by the egress proxy to your requests to api\.sandbox\.test: it is never given to the code/],
  ]) {
    const r = await s.sandbox.run(OWN, { runtime: "shell", code: "true", secrets });
    assert.equal(r.ok, false, secrets.join());
    assert.match(r.error, reason);
  }
  assert.equal(created(s.docker).length, 0, "no container was made for a run whose keys were refused");
  assert.equal((await broker.service.list()).leases.length, 0, "and no lease was made");
  const mints = [...broker.f.auditText().matchAll(/"action":"job\.mint"/g)].length;
  assert.equal(mints, [...broker.f.auditText().matchAll(/"action":"job\.revoke"/g)].length, "every token minted was ended");
  // A person who is not the key's owner: the member's sandbox holds the team's key and not the owner's.
  const other = await s.sandbox.run(MEM, { runtime: "shell", code: "true", secrets: ["deploy-token"] });
  assert.match(other.error, /no key named "deploy-token" is granted to your sandbox/);

  // A key that asks first can be named, and is not lent without the person's yes, which nothing in a run can give.
  let asked = null;
  const docker = fakeDocker({
    behave: async (id) => {
      asked = await broker.container(tokenOf(docker, id)).issue({ secret: "ask-key" }).then(() => "lent", (err) => `${err.status} ${err.code}`);
      return 0;
    },
  });
  const ask = withKeys(t, broker, { docker });
  assert.equal((await ask.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["ask-key"] })).ok, true);
  assert.equal(asked, "409 approval_required");
});

test("another person's token opens nothing of this run's, and the key it names is judged for the person it was minted for", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  let ownLease;
  let ownToken;
  let leasedByOwner;
  const ownLeased = new Promise((resolve) => (leasedByOwner = resolve));
  let memberDone;
  const memberFinished = new Promise((resolve) => (memberDone = resolve));
  const outcome = {};
  const docker = fakeDocker({
    behave: async (id) => {
      const token = tokenOf(docker, id);
      // Whose run this is, from the folder it was given: the two runs start in either order.
      const owners = created(docker)[Number(id.slice(1)) - 1][2].HostConfig.Binds[0].includes("/u-uA/");
      const job = broker.container(token, owners ? OWNER : MEMBER);
      if (owners) {
        ownToken = token;
        ownLease = (await job.issue({ secret: "deploy-token" })).lease.id;
        leasedByOwner();
        await memberFinished;
        return 0;
      }
      await ownLeased;
      // The member's run, with the member's own token: it cannot use, give back or ask for what the owner's run holds.
      outcome.use = await status(job.use(ownLease));
      outcome.release = await status(job.release(ownLease));
      outcome.deploy = await status(job.issue({ secret: "deploy-token" }));
      outcome.team = (await job.issue({ secret: "team-ssh" })).lease.holder.person;
      memberDone();
      return 0;
    },
  });
  const s = withKeys(t, broker, { docker });
  const owns = s.sandbox.run(OWN, { runtime: "shell", code: "x", secrets: ["deploy-token"] });
  const members = s.sandbox.run(MEM, { runtime: "shell", code: "x", secrets: ["team-ssh"] });
  assert.deepEqual([(await owns).ok, (await members).ok], [true, true]);
  assert.deepEqual(outcome, { use: 404, release: 404, deploy: 404, team: MEMBER });
  assert.notEqual(tokenOf(docker, "c1"), tokenOf(docker, "c2"));
  assert.ok(ownToken, "the owner's run took part");
  // And the owner's lease was ended by the owner's run, not by the other's end.
  assert.equal(await status(broker.container(ownToken).grants()), 401);
});

test("a call that names keys is refused where there is no broker, no lease socket or a list that is not names, and a revoke the broker did not hear says when the token ends by itself", { skip: NO_PROC }, async (t) => {
  const bare = setup(t, { egress: { root: SOCKETS, control: { ensure: async () => ({ ok: true }) } } });
  assert.match((await bare.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] })).error, /has no secrets broker/);
  const broker = await withBroker(t);
  // No egress service: the lease socket is in its directory.
  const noSocket = setup(t, { leases: broker.leases });
  const lost = await noSocket.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] });
  assert.match(lost.error, /leased through the egress service's socket, which is not available/);
  assert.equal(created(noSocket.docker).length, 0);
  assert.equal((await broker.service.list()).leases.length, 0);
  const down = setup(t, { egress: { root: SOCKETS, control: { ensure: async () => ({ ok: false, error: "the egress service is not running" }) } }, leases: broker.leases });
  assert.match((await down.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] })).error, /not available: the egress service is not running/);
  // What is not a list of key names is refused as an argument.
  const s = withKeys(t, broker);
  for (const secrets of ["deploy-token", [1], ["Deploy Token"], [""], Array.from({ length: 17 }, (_, i) => `key-${i}`), [{ name: "deploy-token" }]]) {
    assert.match((await s.sandbox.run(OWN, { runtime: "shell", code: "true", secrets })).error, /secrets is a list of at most 16 key names/, JSON.stringify(secrets));
  }
  assert.equal(created(s.docker).length, 0);
  // An empty list is no keys: no token, no variable.
  assert.equal((await s.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: [] })).ok, true);
  assert.equal(tokenOf(s.docker), undefined);

  // The broker does not hear the end of the run: the answer says so and when the token ends by itself.
  const deaf = withKeys(t, broker, { leases: { ...broker.leases, revokeJob: async () => { throw new Error("the secrets broker does not answer"); } } });
  const r = await deaf.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"], timeoutSeconds: 60 });
  assert.equal(r.ok, true);
  assert.match(r.keysWarning, /could not be revoked now \(the secrets broker does not answer\): they end by themselves at 2026-12-04T10:01:30\.000Z/);
});

// --- the end of a run's keys, when the broker blips, when the service stops and when it died before ----------------------------------------------------------------------------------------

test("ending a run's keys is tried again when the broker does not answer, and a failure is not remembered: the answer warns only when every try failed", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  // Two blips and then the broker has it: nothing to warn about, and the token is over.
  let calls = 0;
  const flaky = { ...broker.leases, revokeJob: (job, by) => (++calls <= 2 ? Promise.reject(Object.assign(new Error("the secrets broker does not answer"), { status: 503 })) : broker.leases.revokeJob(job, by)) };
  const s = withKeys(t, broker, { leases: flaky, keysRetryMs: 1 });
  const ok = await s.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] });
  assert.equal(ok.ok, true);
  assert.equal(ok.keysWarning, undefined);
  assert.equal(calls, 3, "two failures and the try that worked, and the end after it asks nothing more");
  assert.equal(await status(broker.container(tokenOf(s.docker)).grants()), 401);
  // The broker is down for the whole call: every end tries three times, the second end (the call's last word) is not answered from the first's failure, and the answer says when the token ends on its own.
  let down = 0;
  const gone = { ...broker.leases, revokeJob: () => (down++, Promise.reject(Object.assign(new Error("the secrets broker does not answer"), { status: 503 }))) };
  const d = withKeys(t, broker, { leases: gone, keysRetryMs: 1 });
  const r = await d.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"], timeoutSeconds: 60 });
  assert.equal(r.ok, true);
  assert.match(r.keysWarning, /could not be revoked now \(the secrets broker does not answer\)/);
  assert.equal(down, 6, "three tries after the run and three more in the call's last step: a failure is asked again, not cached");
  // A token the broker has never heard of has nothing to end.
  const unknown = { ...broker.leases, revokeJob: () => Promise.reject(Object.assign(new Error("there is no such job"), { status: 404 })) };
  const u = withKeys(t, broker, { leases: unknown, keysRetryMs: 1 });
  assert.equal((await u.sandbox.run(OWN, { runtime: "shell", code: "true", secrets: ["deploy-token"] })).keysWarning, undefined);
});

test("when the service stops it ends the keys of the runs going before it exits, and does not wait on the broker for more than a few seconds", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  let release;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (release = () => resolve(137))) });
  const s = withKeys(t, broker, { docker, keysRetryMs: 1 });
  const pending = s.sandbox.run(OWN, { runtime: "shell", code: "sleep 999", secrets: ["deploy-token"] });
  await started(docker);
  const token = tokenOf(docker);
  assert.equal(await status(broker.container(token).grants()), null, "the run is going and its token works");
  await s.sandbox.stopAll();
  assert.equal(await status(broker.container(token).grants()), 401, "stopAll returned after the token was ended, not before");
  assert.deepEqual((await broker.service.list({ secret: "deploy-token" })).leases.map((lease) => lease.state), []);
  release();
  await pending;
  // A broker that never answers costs the stop its limit and no more.
  const waiting = [];
  const hung = { ...broker.leases, revokeJob: () => new Promise((resolve) => waiting.push(resolve)) };
  let letGo;
  const second = withKeys(t, broker, { docker: fakeDocker({ hold: () => new Promise((resolve) => (letGo = () => resolve(0))) }), leases: hung, stopKeysMs: 150 });
  const going = second.sandbox.run(OWN, { runtime: "shell", code: "x", secrets: ["deploy-token"] });
  await started(second.docker);
  const began = Date.now();
  await second.sandbox.stopAll();
  assert.ok(Date.now() - began < 2000, "bounded");
  // The broker answers at last, and the run's own end settles with it.
  letGo();
  await until(() => waiting.length > 0, "the run's own end");
  while (waiting.length) waiting.pop()();
  assert.equal((await going).ok, true);
});

test("a sweep at start ends the keys of the runs the last service left going, and leaves the keys of a run this service has already started", { skip: NO_PROC }, async (t) => {
  const broker = await withBroker(t);
  // The last service died with two runs going: their tokens are in the broker, and nobody here knows their ids.
  const dead = [await broker.leases.mintJob({ person: OWNER, job: "ws-0000000000aa", secrets: ["deploy-token"] }), await broker.leases.mintJob({ person: MEMBER, job: "ws-0000000000bb", secrets: ["team-ssh"] })];
  const lease = (await broker.container(dead[0].token).issue({ secret: "deploy-token" })).lease;
  // Something that is not the workspace service's is not touched.
  const other = await broker.service.mintJob({ person: OWNER, job: "job-elsewhere", secrets: ["deploy-token"] });
  let release;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (release = () => resolve(0))) });
  const s = withKeys(t, broker, { docker });
  const going = s.sandbox.run(OWN, { runtime: "shell", code: "x", secrets: ["deploy-token"] });
  await started(docker);
  await s.sandbox.sweep();
  for (const [index, person] of [[0, OWNER], [1, MEMBER]]) assert.equal(await status(broker.container(dead[index].token, person).grants()), 401, `the dead run ${index} has no token`);
  await assert.rejects(broker.container(dead[0].token).use(lease.id), (err) => err.status === 401);
  assert.deepEqual((await broker.service.list({ secret: "deploy-token" })).leases.filter((l) => l.id === lease.id).map((l) => l.state), ["revoked"]);
  assert.equal(await status(broker.container(other.token).grants()), null, "another caller's job stays");
  assert.equal(await status(broker.container(tokenOf(docker)).grants()), null, "and so does the token of the run this service started before the sweep");
  release();
  assert.equal((await going).ok, true);
  // The broker is down at start: the sweep says so and does not fail, since the tokens end by their clocks.
  const warned = [];
  const quiet = withKeys(t, broker, { leases: { ...broker.leases, revokeJobs: () => Promise.reject(new Error("the secrets broker does not answer")) }, log: (event) => warned.push(event.msg) });
  await quiet.sandbox.sweep();
  assert.ok(warned.some((msg) => /could not be revoked/.test(msg)));
});

test("a sweep removes the containers before the offline directories it found, and no directory made meanwhile", { skip: NO_PROC }, async (t) => {
  const order = [];
  let s;
  const docker = fakeDocker({
    labelled: () => ["left"],
    remove: async () => {
      order.push(readdirSync(join(s.dir, "scratch")).sort());
      mkdirSync(join(s.dir, "scratch", "new"));
    },
  });
  s = setup(t, { docker });
  mkdirSync(join(s.dir, "scratch", "old"), { recursive: true });
  await s.sandbox.sweep();
  assert.deepEqual(order, [["old"]], "still there while its container is removed");
  assert.deepEqual(readdirSync(join(s.dir, "scratch")), ["new"]);
});
