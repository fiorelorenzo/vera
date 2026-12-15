// The run tool's logic with no container engine: what a run is refused for, what the service asks the daemon for (and that the guard allows exactly that), what it undoes after a
// run, and that nothing is left when a call fails or times out. The real container, behind the real guard, is `sandbox-docker.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, existsSync, readdirSync } from "node:fs";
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

/** A daemon that records what it is asked and runs nothing: `behave` decides what a run does to the folder and how it ends. */
function fakeDocker({ behave = async () => 0, hold = null } = {}) {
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
    },
    async logs() {
      return { stdout: Buffer.from("out"), stderr: Buffer.from("err"), stdoutBytes: 3, stderrBytes: 3 };
    },
    async remove(id) {
      calls.push(["remove", id]);
    },
    async labelled() {
      return ["left1", "left2"];
    },
  };
  return docker;
}

function setup(t, { docker = fakeDocker(), jobs = JOBS, image = IMAGE, quotaBytes } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = createWorkspace({ dir, ...(quotaBytes ? { quotaBytes } : {}) });
  const sandbox = createSandbox({ workspace, docker, tenantId: "t", image, hostRoot: HOST, jobs });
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
