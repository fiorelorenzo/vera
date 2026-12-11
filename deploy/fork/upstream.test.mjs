// LOR-623, LOR-629: `upstream.mjs` against a throwaway "upstream", a fork and a monorepo with the
// fork imported into `apps/librechat` with its history, so every mode runs for real (fetch,
// switch, subtree merge, cherry-pick) and never touches the real repo or the network. The proof
// on a real upstream commit is in the PR body, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PUSH_DISABLED, parseArgs } from "./upstream.mjs";
import { ENV, importedFixture, sh } from "./test-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "upstream.mjs");
const FORK = "apps/librechat";

function run(fx, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args, "--repo", fx.mono, ...(args.includes("--from") ? [] : ["--from", "main"]), "--upstream-url", fx.up], { encoding: "utf8", env: ENV });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const read = (fx, file) => readFileSync(join(fx.mono, file), "utf8");

test("parseArgs takes the two modes and refuses everything else", () => {
  assert.deepEqual(parseArgs(["release", "v0.8.8"]).targets, ["v0.8.8"]);
  assert.deepEqual(parseArgs(["release"]).targets, []);
  assert.equal(parseArgs(["release"]).from, "origin/main");
  assert.deepEqual(parseArgs(["pick", "abcdef0", "1234567890abcdef1234567890abcdef12345678"]).targets.length, 2);
  assert.deepEqual(parseArgs(["pick", "#17101"]).targets, ["#17101"]);
  assert.deepEqual(parseArgs(["pick", "https://github.com/danny-avila/LibreChat/pull/17101"]).targets.length, 1);
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["rebase"]), /usage/);
  assert.throws(() => parseArgs(["release", "main"]), /not a v\* release tag/);
  assert.throws(() => parseArgs(["pick"]), /needs a commit sha or a PR/);
  assert.throws(() => parseArgs(["pick", "17101", "abcdef0"]), /on its own/);
  assert.throws(() => parseArgs(["pick", "--evil"]), /unknown argument/);
  assert.throws(() => parseArgs(["pick", "--fork", "x"]), /unknown argument/);
  assert.throws(() => parseArgs(["pick", "not-a-sha"]), /neither a commit sha/);
});

test("release merges the tag under apps/librechat, keeps the fork's change, never reverts it, and leaves main alone", (t) => {
  const fx = importedFixture(t);
  const mainBefore = sh(fx.mono, "rev-parse", "main");
  const r = run(fx, "release", "v1.1.0");
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), "sync/v1.1.0");
  assert.equal(sh(fx.mono, "rev-parse", "main"), mainBefore, "main is never rewritten");
  const parents = sh(fx.mono, "rev-list", "--parents", "-n", "1", "HEAD").split(" ");
  assert.equal(parents.length, 3, "a merge commit, not a rebase");
  assert.equal(parents[1], mainBefore);
  assert.equal(sh(fx.mono, "log", "-1", "--format=%s"), "chore(upstream): merge v1.1.0");
  // What upstream changed arrives under the directory ...
  assert.equal(read(fx, `${FORK}/b.txt`), "b1\n");
  assert.equal(read(fx, `${FORK}/c.txt`), "c1\n");
  assert.equal(read(fx, `${FORK}/README.md`), "upstream readme 2\n", "upstream's README edit lands under the directory");
  // ... the fork's own change is not reverted by the merge ...
  assert.equal(read(fx, `${FORK}/a.txt`), "fork one\n");
  // ... and nothing outside the directory is touched, upstream's root files above all.
  assert.equal(read(fx, "README.md"), "monorepo readme\n");
  assert.equal(sh(fx.mono, "diff", "--name-only", "main", "HEAD").split("\n").filter((f) => !f.startsWith(`${FORK}/`)).join(","), "");
  assert.equal(sh(fx.mono, "remote", "get-url", "upstream"), fx.up);
  assert.equal(sh(fx.mono, "remote", "get-url", "--push", "upstream"), PUSH_DISABLED);
  assert.match(r.out, /sync\/v1\.1\.0 is ready: \d+ commit/);
  assert.match(r.out, /npm run frontend/);
  assert.match(r.out, /npm run test:all/);
  assert.match(r.out, /node deploy\/fork\/base-image\.mjs {8}\(builds assistant-librechat:v1\.1\.0-product\.\d{12}\.[0-9a-f]{7}\)/);
  assert.match(r.out, /nothing here pushes for you/);
});

test("release with no tag picks the newest version (a final over its rc, never a chart tag), and a clash with the fork's own edit is listed plainly", (t) => {
  const fx = importedFixture(t);
  const mainBefore = sh(fx.mono, "rev-parse", "main");
  const r = run(fx, "release");
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.out, /newest upstream release tag: v1\.2\.0/);
  assert.match(r.out, /CONFLICTS in 1 file/);
  assert.match(r.out, /^ {2}apps\/librechat\/a\.txt$/m);
  assert.match(r.out, /git merge --abort/);
  assert.ok(existsSync(join(sh(fx.mono, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), "the merge is left in progress for the person resolving it");
  assert.equal(sh(fx.mono, "rev-parse", "main"), mainBefore);
  // resolving it the documented way finishes the merge
  writeFileSync(join(fx.mono, FORK, "a.txt"), "resolved\n");
  sh(fx.mono, "add", `${FORK}/a.txt`);
  sh(fx.mono, "commit", "-q", "--no-edit");
  assert.equal(sh(fx.mono, "log", "-1", "--format=%s"), "chore(upstream): merge v1.2.0");
});

test("release of a tag the fork already contains does nothing", (t) => {
  const fx = importedFixture(t);
  const r = run(fx, "release", "v1.0.0");
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /already contains v1\.0\.0/);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(sh(fx.mono, "branch", "--list", "sync/*"), "");
});

test("pick takes one upstream commit by its full sha under apps/librechat as a cherry-pick that records where it came from", (t) => {
  const fx = importedFixture(t);
  const mainBefore = sh(fx.mono, "rev-parse", "main");
  const r = run(fx, "pick", fx.lone);
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), `sync/${fx.lone.slice(0, 7)}`);
  assert.equal(sh(fx.mono, "rev-parse", "HEAD~1"), mainBefore);
  assert.equal(sh(fx.mono, "log", "-1", "--format=%s"), "fix: d lone");
  assert.match(sh(fx.mono, "log", "-1", "--format=%B"), new RegExp(`\\(cherry picked from commit ${fx.lone}\\)`));
  assert.equal(read(fx, `${FORK}/d.txt`), "d1\n");
  assert.equal(existsSync(join(fx.mono, "d.txt")), false, "never at the repo root");
  assert.match(r.out, /is ready: 1 commit/);
});

test("pick of a commit that clashes with the fork reports the file and leaves the cherry-pick in progress", (t) => {
  const fx = importedFixture(t);
  const r = run(fx, "pick", fx.conflicting);
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.out, /^ {2}apps\/librechat\/a\.txt$/m);
  assert.match(r.out, /git cherry-pick --continue/);
  assert.match(r.out, /git cherry-pick --abort/);
  assert.ok(existsSync(join(sh(fx.mono, "rev-parse", "--absolute-git-dir"), "CHERRY_PICK_HEAD")));
});

test("pick of a PR number fetches pull/<n>/head and takes the PR's own commits, oldest first", (t) => {
  const fx = importedFixture(t);
  const r = run(fx, "pick", "#7");
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), "sync/pr-7");
  assert.match(r.out, /PR #7: 2 commit\(s\) over upstream\/main/);
  assert.deepEqual(sh(fx.mono, "log", "-2", "--format=%s", "--reverse").split("\n"), ["fix: pr part one", "fix: pr part two"]);
  assert.equal(read(fx, `${FORK}/e.txt`), "e2\n");
});

test("pick of a commit already taken is skipped, a second run on the same branch name is refused", (t) => {
  const fx = importedFixture(t);
  const first = run(fx, "pick", fx.lone);
  assert.equal(first.status, 0, first.out + first.err);
  sh(fx.mono, "switch", "-q", "main");
  const again = run(fx, "pick", fx.lone);
  assert.equal(again.status, 1, "the branch name is taken");
  assert.match(again.err, /branch sync\/[0-9a-f]{7} already exists/);
  sh(fx.mono, "switch", "-q", `sync/${fx.lone.slice(0, 7)}`);
  const onIt = run(fx, "pick", fx.lone, "--from", `sync/${fx.lone.slice(0, 7)}`);
  assert.equal(onIt.status, 0);
  assert.match(onIt.out, /already contains that commit/);
});

test("a dirty checkout is refused before anything is switched, an untracked file is not dirt", (t) => {
  const fx = importedFixture(t);
  writeFileSync(join(fx.mono, "scratch.txt"), "not tracked\n");
  writeFileSync(join(fx.mono, "README.md"), "uncommitted\n");
  const r = run(fx, "release", "v1.1.0");
  assert.equal(r.status, 1);
  assert.match(r.err, /uncommitted changes/);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), "main");
  sh(fx.mono, "checkout", "--", "README.md");
  assert.equal(run(fx, "release", "v1.1.0").status, 0);
});

test("a repo whose apps/librechat is still the submodule is sent to import.mjs", (t) => {
  const fx = importedFixture(t);
  sh(fx.mono, "switch", "-q", "--detach", "main~1");
  const r = run(fx, "release", "v1.1.0", "--from", "HEAD");
  assert.equal(r.status, 1);
  assert.match(r.err, /import\.mjs/);
});

test("a merge that fails without a conflict puts the checkout back and removes the branch", (t) => {
  const fx = importedFixture(t);
  // no committer identity at all: git refuses to create the merge commit
  const r = spawnSync(process.execPath, [SCRIPT, "release", "v1.1.0", "--repo", fx.mono, "--from", "main", "--upstream-url", fx.up], {
    encoding: "utf8",
    env: { ...ENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true", GIT_COMMITTER_NAME: "", GIT_COMMITTER_EMAIL: "", GIT_AUTHOR_NAME: "", GIT_AUTHOR_EMAIL: "", EMAIL: "" },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /failed without a conflict/);
  assert.equal(sh(fx.mono, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(sh(fx.mono, "branch", "--list", "sync/*"), "");
});
