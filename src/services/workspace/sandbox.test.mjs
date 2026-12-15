// The run tool's logic with no container engine: what a run is refused for, what the service asks the daemon for (and that the guard allows exactly that), what it undoes after a
// run, and that nothing is left when a call fails or times out. The real container, behind the real guard, is `sandbox-docker.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSandboxCreate, sandboxPolicyFromTenant } from "../../install/docker-guard.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";
import { COPY_LIMIT } from "./run-snapshot.mjs";

const JOBS = { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 8192 };
const IMAGE = "registry.example/vera-sandbox@sha256:" + "b".repeat(64);
const HOST = "/srv/host/workspace";
const CHAT = { userId: "uA", voice: "chat" };
const MAIL = { userId: "uA", voice: "mail" };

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

function setup(t, { docker = fakeDocker(), jobs = JOBS, image = IMAGE, quotaBytes, ...timing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = createWorkspace({ dir, ...(quotaBytes ? { quotaBytes } : {}) });
  const sandbox = createSandbox({ workspace, docker, tenantId: "t", image, hostRoot: HOST, jobs, ...timing });
  const files = (user = "uA", voice = "chat") => join(dir, "people", `u-${user}`, "files", voice);
  return { dir, workspace, sandbox, docker, files, home: (user = "uA", voice = "chat") => join(dir, "people", `u-${user}`, "home", voice) };
}

test("a run asks the daemon for the voice's folder and home under the host's workspace directory, held to the caps, and the guard allows exactly that", async (t) => {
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

test("the container is removed after every call, however it went: done, failed to start, past its time", async (t) => {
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
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.deepEqual(stuck.calls.filter(([c]) => c === "kill"), [["kill", "c1"]]);
  release();
  const out = await pending;
  assert.deepEqual([out.ok, out.timedOut, out.exitCode], [true, true, 137]);
  assert.deepEqual(stuck.calls.filter(([c]) => c === "remove"), [["remove", "c1"]]);
});

test("what the run deletes or rewrites goes to the trash and what it makes is listed; a person restores a deleted file", async (t) => {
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

test("a file replaced by a rename keeps its old bytes; a large file rewritten in place cannot, and the answer says so; a large file removed can be restored", async (t) => {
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

test("a symlink the code makes is never followed, kept or listed as a file of the person's", async (t) => {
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
  await no({ userId: "uA" }, { runtime: "shell", code: "x" }, /belongs to a voice/);
  await no(CHAT, { runtime: "ruby", code: "x" }, /runtime is one of/);
  await no(CHAT, { runtime: "python", code: "" }, /non-empty/);
  await no(CHAT, { runtime: "python", code: "x".repeat(100 * 1024 + 1) }, /at most/);
  await no(CHAT, { runtime: "python", code: "x\0" }, /NUL/);
  await no(CHAT, { runtime: "python", code: "x", timeoutSeconds: 301 }, /above this installation's limit of 300/);
  await no(CHAT, { runtime: "python", code: "x", timeoutSeconds: 0 }, /positive integer/);
  await no({ userId: "../x", voice: "chat" }, { runtime: "python", code: "x" }, /no workspace a run can use/);
  await no({ userId: "uA", voice: "../chat" }, { runtime: "python", code: "x" }, /no voice folder/);
  assert.deepEqual(s.docker.calls, []);
  const bare = setup(t, { image: null });
  assert.match((await bare.sandbox.run(CHAT, { runtime: "python", code: "x" })).error, /no sandbox image/);
  assert.deepEqual(bare.docker.calls, []);
});

test("one run of a voice at a time, the person's cap, and the memory of all of them", async (t) => {
  const releases = [];
  let open = true;
  const docker = fakeDocker({ hold: () => (open ? new Promise((resolve) => releases.push(() => resolve(0))) : 0) });
  const s = setup(t, { docker, jobs: { ...JOBS, concurrentPerPerson: 2, totalMemoryMb: 6144 } });
  const go = (caller) => s.sandbox.run(caller, { runtime: "shell", code: "sleep" });
  const first = go({ userId: "uA", voice: "chat" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match((await go({ userId: "uA", voice: "chat" })).error, /still going/, "the same voice twice");
  const second = go({ userId: "uA", voice: "mail" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match((await go({ userId: "uA", voice: "docs" })).error, /2 runs of yours are going/, "a third of one person's");
  const third = go({ userId: "uB", voice: "chat" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match((await go({ userId: "uC", voice: "chat" })).error, /memory/, "3 x 2 GiB is all the machine has");
  open = false;
  releases.forEach((release) => release());
  assert.equal((await Promise.all([first, second, third])).every((r) => r.ok), true);
  assert.equal((await go({ userId: "uC", voice: "chat" })).ok, true, "what ended freed its place");
});

test("a person at their quota runs nothing; a home over its limit has its caches cleared, and one still over is refused", async (t) => {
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

test("a person's runs see their own paths: the home of one voice is not the home of another or of another person", async (t) => {
  const s = setup(t);
  for (const caller of [{ userId: "uA", voice: "chat" }, { userId: "uA", voice: "mail" }, { userId: "uB", voice: "chat" }]) await s.sandbox.run(caller, { runtime: "shell", code: "x" });
  const binds = s.docker.calls.filter(([c]) => c === "create").map(([, , body]) => body.HostConfig.Binds);
  assert.deepEqual(binds, [
    [`${HOST}/people/u-uA/files/chat:/work`, `${HOST}/people/u-uA/home/chat:/home/sandbox`],
    [`${HOST}/people/u-uA/files/mail:/work`, `${HOST}/people/u-uA/home/mail:/home/sandbox`],
    [`${HOST}/people/u-uB/files/chat:/work`, `${HOST}/people/u-uB/home/chat:/home/sandbox`],
  ]);
});

test("a service that died mid-run leaves containers that the next start removes, and a stopping one removes its own", async (t) => {
  let release;
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (release = () => resolve(0))) });
  const s = setup(t, { docker });
  await s.sandbox.sweep();
  assert.deepEqual(docker.calls.filter(([c]) => c === "remove"), [["remove", "left1"], ["remove", "left2"]]);
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await s.sandbox.stopAll();
  assert.deepEqual(docker.calls.filter(([c]) => c === "remove").at(-1), ["remove", "c1"]);
  release();
  await pending;
});

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

test("while a voice has a run, every tool that names its folder is refused with a 409, and the other voices and the end of the run are not affected", async (t) => {
  let end;
  const s = setup(t, { docker: fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))) }) });
  await s.workspace.write(CHAT, { path: "a.txt", content: "a" });
  await s.workspace.write(MAIL, { path: "m.txt", content: "mail" });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await settle();
  const person = { userId: "uA" };
  const refusals = await Promise.all([
    s.workspace.list(CHAT, {}), s.workspace.read(CHAT, { path: "a.txt" }), s.workspace.write(CHAT, { path: "b.txt", content: "b" }), s.workspace.edit(CHAT, { path: "a.txt", find: "a", replace: "z" }),
    s.workspace.move(CHAT, { from: "a.txt", to: "c.txt" }), s.workspace.delete(CHAT, { path: "a.txt" }), s.workspace.search(CHAT, { query: "a" }), s.workspace.stat(CHAT, { path: "a.txt" }),
    s.workspace.trash(CHAT), s.workspace.restore(CHAT, { id: "x" }), s.workspace.list(person, { path: "chat" }), s.workspace.read(person, { path: "chat/a.txt" }), s.workspace.move(person, { from: "mail/m.txt", to: "chat/m.txt" }),
  ]);
  for (const r of refusals) assert.deepEqual([r.ok, r.status, /^409: a run of this voice is in progress/.test(r.error)], [false, 409, true]);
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

test("a container that will not be removed keeps its voice locked, its slot and its memory, fails the call, and is settled when a later try removes it", async (t) => {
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
  const s = setup(t, { docker, removeRetryMs: 1, stuckRetryMs: 30, jobs: { ...JOBS, concurrentPerPerson: 1 } });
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
  await settle(150);
  assert.equal(readdirSync(join(s.dir, "people", "u-uA", "snap")).length, 0, "settled, the snapshot is gone");
  const trash = (await s.workspace.trash(CHAT)).items;
  assert.deepEqual(trash.map((x) => x.path), ["gone.txt"], "what the run deleted is in the trash after all");
  const again = await s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  assert.equal(again.ok, true, again.error);
});

test("a removal that fails and then goes is retried within the call, and the call succeeds", async (t) => {
  let failures = 2;
  const docker = fakeDocker({ remove: () => { if (failures-- > 0) throw new Error("busy"); } });
  const s = setup(t, { docker, removeRetryMs: 1 });
  assert.equal((await s.sandbox.run(CHAT, { runtime: "shell", code: "x" })).ok, true);
  assert.equal(docker.calls.filter(([c]) => c === "remove").length, 3);
});

test("a run that cannot be settled keeps its snapshot, names where, and opens the voice's files again", async (t) => {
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

test("a sweep leaves the containers of runs going now alone and is tried again while the guard's socket is not there yet", async (t) => {
  let end;
  let list = ["c1", "left"];
  const docker = fakeDocker({ hold: () => new Promise((resolve) => (end = () => resolve(0))), labelled: () => list });
  const s = setup(t, { docker });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "sleep" });
  await settle();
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

test("a run that fills the disk is killed when the person's files pass their quota or the home passes its limit, and the answer says why", async (t) => {
  const run = async (what, jobs, quotaBytes) => {
    const resolvers = [];
    const docker = fakeDocker({ hold: () => new Promise((resolve) => resolvers.push(resolve)), kill: () => resolvers.forEach((resolve) => resolve(137)) });
    const s = setup(t, { docker, jobs, quotaBytes, watchMs: 20 });
    const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "fill" });
    await settle(60);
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

test("a run within its limits is measured and left alone", async (t) => {
  const resolvers = [];
  const docker = fakeDocker({ hold: () => new Promise((resolve) => resolvers.push(resolve)) });
  const s = setup(t, { docker, watchMs: 10 });
  const pending = s.sandbox.run(CHAT, { runtime: "shell", code: "x" });
  await settle(80);
  writeFileSync(join(s.files(), "small"), "x");
  await settle(40);
  resolvers.forEach((resolve) => resolve(0));
  const out = await pending;
  assert.deepEqual([out.exitCode, out.stoppedBecause, docker.calls.filter(([c]) => c === "kill").length], [0, undefined, 0]);
});

test("a file that cannot be read for its backup refuses the run, never leaving it unprotected and silent", async (t) => {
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

test("a run is given its person's egress socket directory, read-only, once the egress service has made the socket, and the guard allows exactly that", async (t) => {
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

test("when the egress service cannot make the socket the run goes without a network and the answer says why; the person is never someone else's", async (t) => {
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

test("an installation with no egress service runs as before: two binds, no question asked, nothing to report", async (t) => {
  const s = setup(t);
  const r = await s.sandbox.run(PEOPLE, { runtime: "python", code: "x" });
  assert.equal(r.network, undefined);
  assert.equal(s.docker.calls.find(([c]) => c === "create")[2].HostConfig.Binds.length, 2);
});
