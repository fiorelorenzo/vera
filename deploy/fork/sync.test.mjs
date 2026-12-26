// `sync.mjs` against a throwaway "upstream" and a monorepo that holds no upstream history, only
// `deploy/fork/upstream.json`, the list of dropped paths and the fork's files under `apps/librechat`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareTags, newestTag, parseArgs, parseDropped } from "./sync.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "sync.mjs");
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  // Git's background upkeep goes on writing after a command ends, and the cleanup then finds the directory not empty.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
};

function git(dir, ...args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

function commit(dir, message, files = {}, remove = []) {
  write(dir, files);
  for (const file of remove) rmSync(join(dir, file));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

function sync(repo, up, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, "--repo", repo, "--from", "main", "--upstream-url", up, ...args], { encoding: "utf8", env: ENV });
  return { code: r.status, out: r.stdout + r.stderr };
}

/**
 * upstream: v1.0.0, then v1.1.0 (a clean edit, a new file, and changes under two paths the fork drops), then v1.2.0 (an edit
 * of a line the fork rewrote and the removal of a file the fork edited), plus a `chart-*` tag that is not a release.
 * mono: one root commit, no upstream history, on v1.0.0 as the fork keeps it: without the dropped paths, with its own edits.
 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const up = join(root, "up");
  const mono = join(root, "mono");
  git(root, "init", "-q", "-b", "main", up);
  commit(up, "v1.0.0", {
    "a.txt": "one\n",
    "b.txt": "b1\n",
    "docs/guide.md": "guide\n",
    ".github/workflows/ci.yml": "ci 1\n",
    "helm/chart.yaml": "chart 1\n",
  });
  git(up, "tag", "v1.0.0");
  commit(up, "v1.1.0", { "b.txt": "b2\n", "c.txt": "c1\n", ".github/workflows/ci.yml": "ci 2\n", ".github/workflows/new.yml": "new\n", "helm/chart.yaml": "chart 2\n" });
  git(up, "tag", "v1.1.0-rc1");
  git(up, "tag", "-a", "-m", "v1.1.0", "v1.1.0");
  git(up, "tag", "chart-9.9.9");
  commit(up, "v1.2.0", { "a.txt": "upstream one\n" }, ["docs/guide.md"]);
  git(up, "tag", "v1.2.0");
  // Commits after the last release: a fix that also touches a dropped path, one that edits the line the fork rewrote, and a merge.
  commit(up, "fix: d", { "d.txt": "d1\n", ".github/workflows/ci.yml": "ci 3\n" });
  const lone = git(up, "rev-parse", "HEAD");
  commit(up, "fix: a again", { "a.txt": "upstream two\n" });
  const clashing = git(up, "rev-parse", "HEAD");
  git(up, "switch", "-q", "-c", "side", "v1.2.0");
  commit(up, "side", { "side.txt": "s\n" });
  git(up, "switch", "-q", "main");
  git(up, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const merge = git(up, "rev-parse", "HEAD");

  git(root, "init", "-q", "-b", "main", mono);
  const dir = join(mono, "apps", "librechat");
  mkdirSync(dir, { recursive: true });
  const tar = spawnSync("sh", ["-c", `git -C '${up}' archive v1.0.0 | tar -x -C '${dir}'`], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  rmSync(join(dir, ".github"), { recursive: true });
  rmSync(join(dir, "helm"), { recursive: true });
  write(mono, {
    "README.md": "the monorepo\n",
    "apps/librechat/a.txt": "fork one\n",
    "apps/librechat/docs/guide.md": "fork guide\n",
    "apps/librechat/tenant/x.txt": "the fork's own file\n",
    "deploy/fork/dropped-paths.txt": "# what the fork does not carry\n.github\nhelm\n",
    "deploy/fork/upstream.json": `${JSON.stringify({ repo: "example/upstream", tag: "v1.0.0", commit: git(up, "rev-parse", "v1.0.0^{commit}"), tree: git(up, "rev-parse", "v1.0.0^{tree}") }, null, 2)}\n`,
  });
  git(mono, "add", "-A");
  git(mono, "commit", "-q", "-m", "the whole tree, as one root commit");
  return { root, up, mono, dir, lone, clashing, merge };
}

const recordOf = (mono) => JSON.parse(readFileSync(join(mono, "deploy/fork/upstream.json"), "utf8"));

test("release tags sort by version, a release candidate before its final, and chart tags are not releases", () => {
  assert.equal(newestTag(["v0.8.8", "chart-1.2.3", "v0.8.9-rc1", "v0.8.9", "v0.8.10-rc2", "v0.8.9-rc10"]), "v0.8.10-rc2");
  assert.equal(newestTag(["v1.1.0-rc1", "v1.1.0", "v1.0.9"]), "v1.1.0");
  assert.equal(newestTag(["v1.1.0-rc2", "v1.1.0-rc10", "v1.0.0"]), "v1.1.0-rc10");
  assert.equal(newestTag(["chart-1.0.0"]), undefined);
  assert.ok(compareTags("v0.8.9", "v0.8.10") < 0);
});

test("the dropped list is read as pathspecs, comments and blank lines left out", () => {
  assert.deepEqual(parseDropped("# why\n\n.github\n  helm  \n# more\ne2e/playwright.config.a.ts\n"), [".github", "helm", "e2e/playwright.config.a.ts"]);
});

test("arguments: one optional release tag, or pick with full shas, and nothing else a person could mistype", () => {
  assert.deepEqual(parseArgs([]).targets, []);
  assert.deepEqual(parseArgs(["v0.8.9-rc4"]).targets, ["v0.8.9-rc4"]);
  assert.equal(parseArgs(["pick", "a".repeat(40)]).pick, true);
  assert.throws(() => parseArgs(["pick", "abc1234"]), /full 40-digit/);
  assert.throws(() => parseArgs(["pick"]), /pick needs commit shas/);
  assert.throws(() => parseArgs(["main"]), /not a v\* release tag/);
  assert.throws(() => parseArgs(["v1.0.0", "v1.1.0"]), /one tag at most/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("a clean release lands the upstream change on a branch, keeps the fork's own, leaves dropped paths out and records the new release", (t) => {
  const { up, mono, dir } = fixture(t);
  const before = git(mono, "rev-parse", "main");
  const { code, out } = sync(mono, up, "v1.1.0");
  assert.equal(code, 0, out);
  assert.equal(git(mono, "branch", "--show-current"), "sync/v1.1.0");
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "b2\n", "what upstream changed arrives");
  assert.equal(readFileSync(join(dir, "c.txt"), "utf8"), "c1\n");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "fork one\n", "what the fork changed is not reverted");
  assert.equal(readFileSync(join(dir, "tenant/x.txt"), "utf8"), "the fork's own file\n");
  assert.equal(existsSync(join(dir, ".github")), false, "a dropped path changed upstream does not come in");
  assert.equal(existsSync(join(dir, "helm")), false);
  assert.deepEqual(recordOf(mono), { repo: "example/upstream", tag: "v1.1.0", commit: git(up, "rev-parse", "v1.1.0^{commit}"), tree: git(up, "rev-parse", "v1.1.0^{tree}") });
  assert.equal(git(mono, "log", "-1", "--format=%s"), "chore(fork): merge upstream LibreChat v1.1.0");
  assert.equal(git(mono, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3, "a merge commit");
  assert.equal(git(mono, "status", "--porcelain"), "");
  assert.equal(git(mono, "rev-parse", "main"), before, "main is untouched");
  assert.equal(git(mono, "rev-parse", "--is-shallow-repository"), "false", "taking a release in does not make this repository shallow");
  assert.equal(git(mono, "rev-list", "--count", "main"), "1");
});

test("a release taken in with a squash merge leaves the next sync nothing to guess: the base is rebuilt from the record", (t) => {
  const { up, mono, dir } = fixture(t);
  assert.equal(sync(mono, up, "v1.1.0").code, 0);
  // The sync branch lands as one squashed commit: upstream's synthetic commits are no ancestor of main.
  git(mono, "switch", "-q", "main");
  git(mono, "merge", "--squash", "sync/v1.1.0");
  git(mono, "commit", "-q", "-m", "chore(fork): merge upstream LibreChat v1.1.0 (squashed)");
  git(mono, "branch", "-D", "sync/v1.1.0");
  assert.equal(git(mono, "rev-list", "--count", "main"), "2");

  const { code, out } = sync(mono, up, "v1.2.0");
  assert.equal(code, 2, out);
  const conflicts = git(mono, "diff", "--name-only", "--diff-filter=U").split("\n").sort();
  assert.deepEqual(conflicts, ["apps/librechat/a.txt", "apps/librechat/docs/guide.md"], "only what both sides changed since v1.1.0, nothing the first merge already settled");
  assert.match(out, /apps\/librechat\/a\.txt/);
  assert.match(out, /CONFLICTS in 2 file/);
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "b2\n", "the release already taken in stays as it is");
});

test("conflicts leave the merge in progress with the record staged, and finishing it is one commit", (t) => {
  const { up, mono, dir } = fixture(t);
  const { code, out } = sync(mono, up, "v1.2.0");
  assert.equal(code, 2, out);
  assert.equal(existsSync(join(mono, ".git", "MERGE_HEAD")), true);
  assert.deepEqual(git(mono, "diff", "--name-only", "--diff-filter=U").split("\n").sort(), ["apps/librechat/a.txt", "apps/librechat/docs/guide.md"]);
  assert.match(git(mono, "diff", "--cached", "--name-only"), /deploy\/fork\/upstream\.json/);
  assert.equal(recordOf(mono).tag, "v1.2.0");
  assert.match(readFileSync(join(dir, "a.txt"), "utf8"), /<<<<<<<[\s\S]*fork one[\s\S]*upstream one[\s\S]*>>>>>>>/);
  writeFileSync(join(dir, "a.txt"), "both\n");
  git(mono, "add", "apps/librechat/a.txt");
  git(mono, "rm", "-q", "apps/librechat/docs/guide.md");
  git(mono, "commit", "-q", "--no-edit");
  assert.equal(git(mono, "status", "--porcelain"), "");
  assert.equal(git(mono, "log", "-1", "--format=%s"), "chore(fork): merge upstream LibreChat v1.2.0");
  assert.equal(recordOf(mono).tag, "v1.2.0");
});

test("without a tag the newest release is taken; on that release already, there is nothing to do", (t) => {
  const { up, mono } = fixture(t);
  const first = sync(mono, up);
  assert.match(first.out, /newest upstream release tag: v1\.2\.0/);
  assert.equal(first.code, 2, first.out);
  git(mono, "merge", "--abort");
  git(mono, "switch", "-q", "main");
  git(mono, "branch", "-D", "sync/v1.2.0");
  writeFileSync(
    join(mono, "deploy/fork/upstream.json"),
    `${JSON.stringify({ repo: "example/upstream", tag: "v1.2.0", commit: git(up, "rev-parse", "v1.2.0^{commit}"), tree: git(up, "rev-parse", "v1.2.0^{tree}") })}\n`,
  );
  git(mono, "commit", "-q", "-am", "on v1.2.0");
  const again = sync(mono, up);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /already on v1\.2\.0/);
  assert.equal(git(mono, "branch", "--list", "sync/*"), "");
});

test("a tag upstream moved is refused before anything is changed: its tree is not the recorded one", (t) => {
  const { root, mono } = fixture(t);
  const moved = join(root, "moved");
  git(root, "init", "-q", "-b", "main", moved);
  commit(moved, "v1.0.0 again", { "a.txt": "something else\n" });
  git(moved, "tag", "v1.0.0");
  commit(moved, "v1.1.0", { "a.txt": "something else again\n" });
  git(moved, "tag", "v1.1.0");
  const { code, out } = sync(mono, moved, "v1.1.0");
  assert.equal(code, 1, out);
  assert.match(out, /not what deploy\/fork\/upstream\.json records/);
  assert.equal(git(mono, "branch", "--list", "sync/*"), "", "no branch was left behind");
  assert.equal(git(mono, "branch", "--show-current"), "main");
  assert.equal(git(mono, "status", "--porcelain"), "");
});

test("a checkout with uncommitted changes, a taken branch name or an unknown tag is refused", (t) => {
  const { up, mono } = fixture(t);
  writeFileSync(join(mono, "README.md"), "edited\n");
  assert.match(sync(mono, up, "v1.1.0").out, /uncommitted changes/);
  git(mono, "checkout", "--", "README.md");
  git(mono, "branch", "sync/v1.1.0");
  assert.match(sync(mono, up, "v1.1.0").out, /branch sync\/v1\.1\.0 already exists/);
  git(mono, "branch", "-D", "sync/v1.1.0");
  const unknown = sync(mono, up, "v9.9.9");
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /cannot fetch refs\/tags\/v9\.9\.9/);
  assert.equal(git(mono, "branch", "--list", "sync/*"), "");
});

test("a pick takes one upstream commit under its own message, without the paths this repo drops, and records no release", (t) => {
  const { up, mono, dir, lone } = fixture(t);
  const record = readFileSync(join(mono, "deploy/fork/upstream.json"), "utf8");
  const { code, out } = sync(mono, up, "pick", lone);
  assert.equal(code, 0, out);
  assert.equal(git(mono, "branch", "--show-current"), `sync/pick-${lone.slice(0, 7)}`);
  assert.equal(readFileSync(join(dir, "d.txt"), "utf8"), "d1\n");
  assert.equal(existsSync(join(dir, ".github")), false);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "fork one\n");
  assert.equal(git(mono, "log", "-1", "--format=%s"), "fix: d");
  assert.match(git(mono, "log", "-1", "--format=%b"), new RegExp(`\\(cherry picked from upstream commit ${lone}\\)`));
  assert.equal(readFileSync(join(mono, "deploy/fork/upstream.json"), "utf8"), record);
  assert.equal(git(mono, "rev-list", "--count", "main..HEAD"), "1");
  assert.equal(git(mono, "rev-parse", "--is-shallow-repository"), "false");
  assert.equal(git(mono, "status", "--porcelain"), "");
});

test("a pick that conflicts is left in progress with its message ready; one already taken in is skipped and the branch removed", (t) => {
  const { up, mono, dir, lone, clashing } = fixture(t);
  const hit = sync(mono, up, "pick", lone, clashing);
  assert.equal(hit.code, 2, hit.out);
  assert.match(hit.out, /picked [0-9a-f]{9}: fix: d/);
  assert.match(hit.out, /apps\/librechat\/a\.txt/);
  assert.deepEqual(git(mono, "diff", "--name-only", "--diff-filter=U").split("\n"), ["apps/librechat/a.txt"]);
  writeFileSync(join(dir, "a.txt"), "resolved\n");
  git(mono, "add", "apps/librechat/a.txt");
  git(mono, "commit", "-q", "--no-edit");
  assert.equal(git(mono, "log", "-1", "--format=%s"), "fix: a again");
  assert.match(git(mono, "log", "-1", "--format=%b"), new RegExp(`cherry picked from upstream commit ${clashing}`));
  assert.equal(git(mono, "rev-list", "--count", "main..HEAD"), "2");

  const again = sync(mono, up, "pick", lone, "--from", git(mono, "branch", "--show-current"), "--branch", "again");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /changes nothing here/);
  assert.match(again.out, /Nothing to take in/);
  assert.equal(git(mono, "branch", "--list", "again"), "");
});

test("a merge commit cannot be picked, and nothing is left behind", (t) => {
  const { up, mono, merge } = fixture(t);
  const { code, out } = sync(mono, up, "pick", merge);
  assert.equal(code, 1, out);
  assert.match(out, /is a merge commit/);
  assert.equal(git(mono, "branch", "--list", "sync/*"), "");
  assert.equal(git(mono, "branch", "--show-current"), "main");
});
