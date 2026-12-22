// The container's shape, and what the runner does around it, against a double of the engine that records what it is asked and runs nothing
// in isolation. The real engine and the real omp are the contract lane's (`container-run.test.mjs`, `VERA_TEST_RUNNER_IMAGE`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunContainer } from "./container.mjs";

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "vera-container-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [runDir, worktree, stateDir] = ["run", "work", "state"].map((name) => join(root, name));
  for (const dir of [runDir, worktree]) mkdirSync(dir);
  const log = join(root, "engine.log");
  const engine = join(root, "engine");
  writeFileSync(engine, `#!${process.execPath}\nconst fs = require("node:fs"); const args = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n"); if (args[0] === "ps") console.log("left-behind"); else if (args[0] === "run") console.log("out");\n`);
  chmodSync(engine, 0o755);
  const container = createRunContainer({ engine, image: "runner:1", id: "s1", runDir, worktree, stateDir, uid: 1000, gid: 1000, env: { PATH: process.env.PATH, HOME: "/home/me", SECRET_OF_THE_MACHINE: "x" }, ...options });
  const asked = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { root, runDir, worktree, stateDir, container, asked };
}

const after = (args, flag) => args.flatMap((value, i) => (value === flag ? [args[i + 1]] : []));

test("a run is confined: read-only root, its own directories at the same path, no key on the command line, nothing of the machine's environment", (t) => {
  const { runDir, worktree, stateDir, container } = setup(t);
  const run = container.command({ command: "/opt/vera/omp/omp", args: ["--mode", "rpc"], env: { PI_KEY: "the-run-key" }, cwd: join(runDir, "launch") });
  assert.ok(run.args.includes("--read-only") && run.args.includes("-i") && run.args.includes("--rm"));
  assert.deepEqual(after(run.args, "--cap-drop"), ["ALL"]);
  assert.deepEqual(after(run.args, "--mount"), [`type=bind,src=${runDir},dst=${runDir}`, `type=bind,src=${worktree},dst=${worktree}`]);
  assert.deepEqual(after(run.args, "--label"), ["vera.run=s1"]);
  assert.ok(!run.args.join(" ").includes("the-run-key") && !run.args.includes("--privileged"));
  const [envFile] = after(run.args, "--env-file");
  assert.ok(envFile.startsWith(`${stateDir}/`), "where the run cannot write");
  assert.equal(readFileSync(envFile, "utf8"), "PI_KEY=the-run-key\n");
  assert.equal(lstatSync(envFile).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(run.env).sort(), ["HOME", "PATH"]);
  assert.deepEqual(run.args.slice(run.args.indexOf("runner:1")), ["runner:1", "/opt/vera/omp/omp", "--mode", "rpc"]);
  assert.throws(() => container.command({ command: "x", env: { A: "1\nB=2" } }), /line break/);
});

test("the nested posture widens the kernel surface and gives no more: no privileged run, no socket, user 1000 only", (t) => {
  const { container } = setup(t, { posture: "nested" });
  const { args } = container.command({ command: "true" });
  assert.ok(after(args, "--security-opt").includes("systempaths=unconfined") && !args.includes("--privileged") && !args.join(" ").includes("docker.sock"));
  assert.throws(() => setup(t, { posture: "nested", uid: 1001 }), /user 1000/);
});

test("git on a checkout the run wrote runs in a container with no network and no hooks, and leaves nothing", async (t) => {
  const { worktree, stateDir, container, asked } = setup(t);
  assert.equal(await container.inspect(["status"], { cwd: worktree }), "out");
  assert.equal(container.git(["ls-files"]), "out\n");
  const runs = asked().filter((args) => args[0] === "run");
  // Only the reading one is read-only: the other also hides the harness's files, which writes the index and the working tree.
  assert.deepEqual(runs.map((args) => after(args, "--mount")), [[`type=bind,src=${worktree},dst=${worktree},readonly`], [`type=bind,src=${worktree},dst=${worktree}`]]);
  for (const args of runs) {
    assert.deepEqual(after(args, "--network"), ["none"]);
    assert.ok(args.join(" ").includes("git -c core.hooksPath=/dev/null -c core.fsmonitor=false"));
  }
  assert.deepEqual(readdirSync(stateDir), []);
});

test("a runner started again removes the containers of the run it finds, and the links the run planted where the runner writes", async (t) => {
  const { root, runDir, stateDir, container, asked } = setup(t);
  container.command({ command: "true" });
  await container.reap();
  const removed = asked().find((args) => args[0] === "rm");
  assert.ok(removed.includes("left-behind") && removed.some((name) => name.startsWith("vera-run-")));
  assert.deepEqual(readdirSync(stateDir), []);

  const outside = join(root, "outside");
  mkdirSync(join(outside, "agent"), { recursive: true });
  writeFileSync(join(outside, "agent", "models.yml"), "mine");
  mkdirSync(join(runDir, "home"), { recursive: true });
  symlinkSync(outside, join(runDir, "home", ".omp"));
  symlinkSync(join(outside, "agent", "models.yml"), join(runDir, "overlay.yml"));
  container.unlinkPlanted([join(runDir, "home", ".omp", "agent", "models.yml"), join(runDir, "overlay.yml")]);
  assert.deepEqual([existsSync(join(runDir, "home", ".omp")), existsSync(join(runDir, "overlay.yml"))], [false, false]);
  assert.equal(readFileSync(join(outside, "agent", "models.yml"), "utf8"), "mine", "what they pointed at is untouched");
});

test("the addon the runs of a machine share cannot be written by one of them", (t) => {
  const { container } = setup(t, { nativesDir: "/natives" });
  assert.ok(after(container.command({ command: "omp" }).args, "--mount").includes("type=bind,src=/natives,dst=/natives,readonly"));
});

test("a check runs on a clone of its commit, with the checkout read-only and the run's directory out of reach", (t) => {
  const { root, runDir, worktree, container } = setup(t);
  const dir = join(root, "check");
  const { args } = container.check({ script: "pnpm test", head: "abc", dir });
  assert.deepEqual(after(args, "--mount"), [`type=bind,src=${worktree},dst=${worktree},readonly`, `type=bind,src=${dir},dst=${dir}`]);
  assert.ok(!args.join(" ").includes(runDir));
  assert.deepEqual(args.slice(-4), [worktree, dir, "abc", "pnpm test"]);
});
