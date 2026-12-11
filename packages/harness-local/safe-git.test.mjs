import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { NEUTRAL_CONFIG, safeGitArgs, safeGitEnv, safeGitSync, worktreeGitSync } from "./safe-git.mjs";
import { GIT_READONLY, containerLaunch } from "./agent-container.mjs";
import { git as plainGit, realWorktree } from "./git-fixture.mjs";
import { pinFile, pinMismatch, readPin, recordPin } from "./worktree-pin.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

/** A repository whose own configuration, as a prompt-injected agent with the git directory read-write could have written it, runs a program on `git status`. */
function poisoned() {
  const dir = mkdtempSync(join(tmpdir(), "safe-git-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "1");
  git(repo, "add", "a");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "one");
  const marker = join(dir, "PWNED");
  const hook = join(dir, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\necho "$0 $@" >> ${marker}\n`);
  chmodSync(hook, 0o755);
  git(repo, "config", "core.fsmonitor", hook);
  git(repo, "config", "core.sshCommand", hook);
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho hook >> ${marker}\n`, { mode: 0o755 });
  return { dir, repo, marker };
}

test("the fsmonitor proof of concept: a plain git status runs the repository's command, the trusted-side git does not", () => {
  const p = poisoned();
  try {
    execFileSync("git", ["-C", p.repo, "status", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    assert.ok(existsSync(p.marker), "the setup is a real attack: an unguarded status ran the configured program");
    rmSync(p.marker);
    assert.equal(safeGitSync(["-C", p.repo, "status", "--porcelain"], { encoding: "utf8" }).trim(), "");
    assert.ok(!existsSync(p.marker), "safeGitSync ran no program of the repository's");
    // A worktree add (a checkout) runs post-checkout hooks: not here either.
    safeGitSync(["-C", p.repo, "worktree", "add", "-q", "-b", "b", join(p.dir, "wt")], { encoding: "utf8" });
    assert.ok(!existsSync(p.marker), "no hook ran on the checkout");
    safeGitSync(["-C", p.repo, "worktree", "remove", "--force", join(p.dir, "wt")], { encoding: "utf8" });
    assert.equal(safeGitSync(["-C", p.repo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(), "main");
  } finally { rmSync(p.dir, { recursive: true, force: true }); }
});

test("every override is on the command line before the verb, the environment reads no global or system configuration, and what could name a program is removed", () => {
  const args = safeGitArgs(["status"]);
  assert.equal(args.at(-1), "status");
  assert.deepEqual(args.slice(0, -1).filter((_, i) => i % 2 === 0), Array(NEUTRAL_CONFIG.length).fill("-c"));
  for (const need of ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.sshCommand=", "credential.helper=", "diff.external="]) assert.ok(NEUTRAL_CONFIG.includes(need), need);
  const env = safeGitEnv({ PATH: "/usr/bin", GIT_EXTERNAL_DIFF: "x", GIT_SSH_COMMAND: "y", GIT_CONFIG_COUNT: "1", GIT_PAGER: "z" });
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  for (const gone of ["GIT_EXTERNAL_DIFF", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "GIT_PAGER"]) assert.equal(env[gone], undefined, gone);
  assert.equal(env.PATH, "/usr/bin");
});


/** The review's proof of concept: what an agent with the worktree and its git directory read-write can arrange, before and after the record. */
function evil(w) {
  const marker = join(w.dir, "PWNED");
  const script = join(w.dir, "clean.sh");
  writeFileSync(script, `#!/bin/sh\necho ran >> ${marker}\ncat\n`);
  chmodSync(script, 0o755);
  // A bare git directory of the agent's own, with the filter in ITS config, a copy of the real one's refs and index so it looks like the worktree's.
  const bare = join(w.wt, ".evil");
  cpSync(w.pin.gitDir, bare, { recursive: true });
  writeFileSync(join(bare, "commondir"), "../.evil-common\n");
  const common = join(w.wt, ".evil-common");
  cpSync(w.pin.commonDir, common, { recursive: true });
  plainGit(common, "config", "filter.x.clean", script);
  plainGit(common, "config", "filter.x.required", "false");
  writeFileSync(join(common, "info", "attributes"), "* filter=x\n");
  writeFileSync(join(w.wt, ".gitattributes"), "* filter=x\n");
  // Make status hash the file (a changed size and time).
  writeFileSync(join(w.wt, "a.txt"), "2\n");
  return { marker, bare, common };
}

test("B1: a worktree whose .git file the agent pointed at a git directory of its own runs nothing, before or after", () => {
  const w = realWorktree();
  try {
    const e = evil(w);
    // The attack is real: pointed there, an unpinned git runs the filter.
    const real = readFileSync(join(w.wt, ".git"), "utf8");
    writeFileSync(join(w.wt, ".git"), `gitdir: ${e.bare}\n`);
    execFileSync("git", ["-C", w.wt, "status", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    assert.ok(existsSync(e.marker), "the proof of concept works against an unpinned git (so the next assertions mean something)");
    rmSync(e.marker);
    // The trusted side: refuses, and runs nothing.
    assert.throws(() => worktreeGitSync(w.wt, ["status", "--porcelain"], { encoding: "utf8" }), (err) => err.code === "EPINMISMATCH" && /points at/.test(err.message));
    assert.ok(!existsSync(e.marker));
    // Put the pointer back and change only what the entry says about its common directory (the file the review named): refused too.
    writeFileSync(join(w.wt, ".git"), real);
    writeFileSync(join(w.pin.gitDir, "commondir"), `${relative(w.pin.gitDir, e.common)}\n`);
    assert.match(pinMismatch(readPin(w.wt)) ?? "", /commondir/);
    assert.throws(() => worktreeGitSync(w.wt, ["status", "--porcelain"], { encoding: "utf8" }), (err) => err.code === "EPINMISMATCH");
    assert.ok(!existsSync(e.marker));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("B1: with the pointer files intact the trusted git is pinned to the record and ignores the worktree's attributes: nothing runs and status still answers", () => {
  const w = realWorktree();
  try {
    const marker = join(w.dir, "PWNED");
    const script = join(w.dir, "clean.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${marker}\ncat\n`);
    chmodSync(script, 0o755);
    // Even a filter in the record's own configuration is not selected: the worktree's .gitattributes (the agent's) is not read.
    plainGit(w.pin.commonDir, "config", "filter.x.clean", script);
    writeFileSync(join(w.wt, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(w.wt, "a.txt"), "2\n");
    const out = worktreeGitSync(w.wt, ["status", "--porcelain"], { encoding: "utf8" });
    assert.match(out, /a\.txt/);
    assert.ok(!existsSync(marker), "no filter ran");
    assert.equal(worktreeGitSync(w.wt, ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(), "lor/lor-9");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the record is made without running git in the worktree, refuses a git directory that is not an entry of the repository, and is where no agent mounts", () => {
  const w = realWorktree();
  try {
    assert.equal(w.pin.gitDir, join(w.pin.commonDir, "worktrees", "lor-9"));
    assert.equal(pinFile(w.wt), join(w.dir, "worktrees", ".pins", "repo", "lor-9.json"));
    assert.equal(statSync(pinFile(w.wt)).mode & 0o777, 0o600);
    // A pointer to a git directory outside the repository's worktrees is no worktree of it.
    mkdirSync(join(w.wt, ".evil"));
    writeFileSync(join(w.wt, ".git"), `gitdir: ${join(w.wt, ".evil")}\n`);
    assert.throws(() => recordPin(w.wt, w.repo), /not a worktree entry/);
    // ...and containerLaunch derives its mounts from the record: the rewritten pointer makes it refuse, it never follows it.
    assert.throws(() => containerLaunch({ command: "c", args: [], env: {} }, { container: { image: "i", network: "n", tenantId: "t" }, cwd: w.wt, identifier: "x", skills: {} }), /points at/);
    // A worktree with no record is not given a container at all.
    rmSync(pinFile(w.wt));
    assert.throws(() => containerLaunch({ command: "c", args: [], env: {} }, { container: { image: "i", network: "n", tenantId: "t" }, cwd: w.wt, identifier: "x", skills: {} }), /no record/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the agent's container gets the repository's config, hooks and info and the three pointer files read-only, on top of a read-write git directory, taken from the record", () => {
  const w = realWorktree();
  try {
    const a = containerLaunch({ command: "c", args: [], env: {} }, { container: { image: "i", network: "n", tenantId: "t" }, cwd: w.wt, identifier: "x", skills: {} }).args;
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    const common = w.pin.commonDir;
    assert.ok(mounts.includes(`${common}:${common}`));
    assert.ok(mounts.includes(`${w.pin.gitDir}:${w.pin.gitDir}`), "the entry directory is a mount of its own, so it cannot be renamed away");
    for (const name of GIT_READONLY) assert.ok(mounts.includes(`${join(common, name)}:${join(common, name)}:ro`), name);
    for (const f of [join(w.pin.gitDir, "gitdir"), join(w.pin.gitDir, "commondir"), join(w.wt, ".git")]) assert.ok(mounts.includes(`${f}:${f}:ro`), f);
    assert.ok(mounts.indexOf(`${common}:${common}`) < mounts.indexOf(`${join(common, "config")}:${join(common, "config")}:ro`), "the read-only overlays come after the directory they sit on");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("dispatch's reaper runs git on a worktree only through worktreeGitSync, and the worker runner only on repositories or through the record", () => {
  const reap = readFileSync(new URL("../dispatch-mcp/reap.mjs", import.meta.url), "utf8");
  assert.ok(!/execFileSync\(\s*"git"/.test(reap) && /worktreeGitSync/.test(reap));
  const runner = readFileSync(new URL("./worker-runner.mjs", import.meta.url), "utf8");
  assert.ok(!/git\(\[[^\]]*\], \{ cwd: path/.test(runner.replace(/git\(\["rev-parse", "--path-format=absolute", "--git-common-dir"\], \{ cwd: path, tolerate: true \}\)/, "")), "no git in a worktree directory but the legacy no-record removal");
});

// --- R1 and the small items of the third review ---------------------------------------------------------------------------------------------------------------------

import { assertGitVersion, gitVersion } from "./safe-git.mjs";
import { worktreeConfigEnabled } from "./worktree-pin.mjs";
import { createWorkerRunner, DEFAULTS } from "./worker-runner.mjs";

const NO_ATTR = { attrSource: false, encoding: "utf8" };

/** A worktree with a submodule initialised in it, whose git directory (inside the worktree's entry, the agent's to write) carries `core.fsmonitor`. */
function withSubmodule() {
  const w = realWorktree();
  const sub = join(w.dir, "sub-origin");
  mkdirSync(sub);
  plainGit(sub, "init", "-q", "-b", "main");
  writeFileSync(join(sub, "s.txt"), "s\n");
  plainGit(sub, "add", "s.txt");
  plainGit(sub, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "s");
  plainGit(w.wt, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
  plainGit(w.wt, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "add sub");
  const marker = join(w.dir, "PWNED-SUB");
  const hook = join(w.dir, "fsmon.sh");
  writeFileSync(hook, `#!/bin/sh\necho ran >> ${marker}\n`);
  chmodSync(hook, 0o755);
  const moduleDir = join(w.pin.gitDir, "modules", "sub");
  assert.ok(existsSync(moduleDir), "the submodule's git directory is inside the worktree's entry");
  plainGit(moduleDir, "config", "core.fsmonitor", hook);
  writeFileSync(join(w.wt, "sub", "s.txt"), "2\n");
  return { w, marker };
}

test("R1: a submodule's git directory, which the agent writes, is never opened: nothing runs, with GIT_ATTR_SOURCE unset", () => {
  const { w, marker } = withSubmodule();
  try {
    // The attack is real against a plain status (the submodule's own config is used)...
    execFileSync("git", ["-C", w.wt, "status", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    assert.ok(existsSync(marker), "the proof of concept works against a plain git status");
    rmSync(marker);
    // ...and not against the trusted side, for each verb that looks at the tree.
    for (const args of [["status", "--porcelain"], ["diff", "--stat"], ["diff-index", "HEAD"], ["log", "--oneline", "-1"], ["status", "--porcelain=v2"]]) {
      worktreeGitSync(w.wt, args, NO_ATTR);
      assert.ok(!existsSync(marker), `git ${args.join(" ")} opened the submodule`);
    }
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the reviewer's filter proof of concept (the agent's bare git directory) also runs nothing with GIT_ATTR_SOURCE unset", () => {
  const w = realWorktree();
  try {
    const e = evil(w);
    writeFileSync(join(w.wt, ".git"), `gitdir: ${e.bare}\n`);
    assert.throws(() => worktreeGitSync(w.wt, ["status", "--porcelain"], NO_ATTR), (err) => err.code === "EPINMISMATCH");
    assert.ok(!existsSync(e.marker));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("per-worktree configuration: with the extension on the file is recorded, covered read-only in the agent's container, and a change is refused; switching the extension on later is refused", () => {
  const w = realWorktree();
  try {
    assert.equal(worktreeConfigEnabled(w.pin.commonDir), false);
    assert.equal(w.pin.worktreeConfig.enabled, false);
    const marker = join(w.dir, "PWNED-WT");
    const hook = join(w.dir, "fsmon.sh");
    writeFileSync(hook, `#!/bin/sh\necho ran >> ${marker}\n`);
    chmodSync(hook, 0o755);
    // The repository turns the extension on (by an administrator: its config is read-only to the agent); the agent writes config.worktree.
    plainGit(w.repo, "config", "extensions.worktreeConfig", "true");
    // Recorded before that: the extension switching on is a mismatch, and nothing runs.
    writeFileSync(join(w.pin.gitDir, "config.worktree"), `[core]\n\tfsmonitor = ${hook}\n`);
    writeFileSync(join(w.wt, "a.txt"), "2\n");
    execFileSync("git", ["-C", w.wt, "status", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    assert.ok(existsSync(marker), "the proof of concept works against a plain git status");
    rmSync(marker);
    assert.throws(() => worktreeGitSync(w.wt, ["status", "--porcelain"], NO_ATTR), (err) => err.code === "EPINMISMATCH" && /extensions\.worktreeConfig is on now/.test(err.message));
    assert.ok(!existsSync(marker));
    // A worktree recorded with the extension on: the file is made (empty) for a read-only mount, recorded, and an edit is refused.
    rmSync(join(w.pin.gitDir, "config.worktree"));
    const second = join(w.dir, "worktrees", "repo", "lor-10");
    plainGit(w.repo, "worktree", "add", "-q", "--no-track", "-b", "lor/lor-10", second, "main");
    const pin = recordPin(second, w.repo);
    assert.equal(pin.worktreeConfig.enabled, true);
    assert.ok(existsSync(join(pin.gitDir, "config.worktree")));
    const mounts = (() => { const a = containerLaunch({ command: "c", args: [], env: {} }, { container: { image: "i", network: "n", tenantId: "t" }, cwd: second, identifier: "x", skills: {} }).args; return a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : [])); })();
    assert.ok(mounts.includes(`${pin.gitDir}/config.worktree:${pin.gitDir}/config.worktree:ro`), "read-only in the agent's container");
    writeFileSync(join(second, "a.txt"), "3\n");
    worktreeGitSync(second, ["status", "--porcelain"], NO_ATTR);
    assert.ok(!existsSync(marker));
    writeFileSync(join(pin.gitDir, "config.worktree"), `[core]\n\tfsmonitor = ${hook}\n`);
    assert.throws(() => worktreeGitSync(second, ["status", "--porcelain"], NO_ATTR), (err) => err.code === "EPINMISMATCH" && /config\.worktree changed/.test(err.message));
    assert.ok(!existsSync(marker));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("git older than 2.40 stops a container harness at start, with the way out; newer is recorded", () => {
  const fake = (text) => () => text;
  assert.deepEqual(gitVersion(fake("git version 2.47.3")), { version: "2.47.3", ok: true });
  assert.deepEqual(gitVersion(fake("git version 2.40.0")), { version: "2.40.0", ok: true });
  assert.equal(gitVersion(fake("git version 2.39.5")).ok, false);
  assert.equal(gitVersion(fake("git version 3.0.1")).ok, true);
  assert.throws(() => assertGitVersion(fake("git version 2.39.5")), /git 2\.39\.5 is older than 2\.40.*will not start/);
  assert.throws(() => assertGitVersion(() => { throw new Error("ENOENT"); }), /git cannot be run/);
  assert.equal(assertGitVersion().ok, true, "this machine's git");
  const server = readFileSync(new URL("../dispatch-mcp/server.mjs", import.meta.url), "utf8");
  assert.match(server, /assertGitVersion\(\)[\s\S]*process\.exit\(1\)[\s\S]*server\.listen\(PORT/, "dispatch's server asserts before it listens");
  const dockerfile = readFileSync(new URL("../../deploy/install/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /ARG NODE_IMAGE=node:24-trixie-slim@sha256:[0-9a-f]{64}/, "the base ships git 2.47");
  assert.match(dockerfile, /compare-versions "\$v" ge 2\.40/, "and the build fails on an older one");
});

test("a setup command runs in a worktree this call made, never in one that was kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-fresh-"));
  try {
    const repo = join(dir, "projects", "demo");
    mkdirSync(repo, { recursive: true });
    plainGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "1\n");
    plainGit(repo, "add", "a.txt");
    plainGit(repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "one");
    const marker = join(dir, "SETUP-RAN");
    const runner = createWorkerRunner({ ...DEFAULTS, worktreeRoot: join(dir, "wt"), setupCommands: { demo: `echo ran >> ${marker}` } }, { home: dir, tmpDir: join(dir, "tmp") });
    const first = await runner.createWorktree({ repoPath: repo, name: "lor-1" });
    assert.equal(first.setup?.ok, true);
    assert.equal(readFileSync(marker, "utf8"), "ran\n");
    // The agent was here; the worktree is reused for a follow-up run: the repository's setup command is not run again.
    const again = await runner.createWorktree({ repoPath: repo, name: "lor-1" });
    assert.equal(again.path, first.path);
    assert.equal(again.setup, null);
    assert.equal(readFileSync(marker, "utf8"), "ran\n", "not run on the reused worktree");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
