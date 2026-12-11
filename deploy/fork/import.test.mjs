// LOR-629: `import.mjs` against a throwaway fork and monorepo. The first import keeps the fork's
// history, so a later upstream merge has a real merge base (the reason it is not a squash); a
// second run takes only what the fork changed since and keeps this repo's own edits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, prefixKind, DEFAULT_PREFIX } from "./import.mjs";
import { ENV, IMPORT_SCRIPT, commitFile, fixture, importedFixture, sh } from "./test-fixture.mjs";

const run = (fx, ...args) => {
  const r = spawnSync(process.execPath, [IMPORT_SCRIPT, "--from", fx.fork, "--repo", fx.mono, ...args], { encoding: "utf8", env: ENV });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

test("parseArgs needs the fork, defaults to its product branch into apps/librechat and refuses a path outside the repo", () => {
  assert.throws(() => parseArgs([]), /--from is required/);
  const flags = parseArgs(["--from", "https://example.invalid/fork.git"]);
  assert.equal(flags.from, "https://example.invalid/fork.git");
  assert.equal(flags.ref, "product");
  assert.equal(flags.prefix, DEFAULT_PREFIX);
  assert.equal(parseArgs(["--from", "x", "--prefix", "apps/other/"]).prefix, "apps/other");
  assert.throws(() => parseArgs(["--from", "x", "--prefix", "../x"]), /relative path/);
  assert.throws(() => parseArgs(["--from", "x", "--prefix", "/x"]), /relative path/);
  assert.throws(() => parseArgs(["--from", "x", "--nope"]), /unknown argument/);
});

test("the first import replaces the gitlink with the fork's files and keeps its history", (t) => {
  const fx = fixture(t);
  const mainBefore = sh(fx.mono, "rev-parse", "main");
  const r = run(fx, "--ref", "product");
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /identical to the fork's tree/);
  assert.equal(sh(fx.mono, "rev-parse", "HEAD:apps/librechat"), sh(fx.fork, "rev-parse", "product^{tree}"));
  assert.equal(prefixKind((args) => ({ stdout: sh(fx.mono, ...args) }), "apps/librechat"), "directory");
  assert.equal(existsSync(join(fx.mono, ".gitmodules")) ? readFileSync(join(fx.mono, ".gitmodules"), "utf8") : "", "", "the submodule entry is gone");
  const parents = sh(fx.mono, "rev-list", "--parents", "-n", "1", "HEAD").split(" ");
  assert.equal(parents.length, 3);
  assert.equal(parents[2], fx.forkCommit, "the fork tip is the second parent");
  // The fork's own commits, and upstream's under them, are reachable: the future merge base.
  sh(fx.mono, "merge-base", "--is-ancestor", fx.forkCommit, "HEAD");
  assert.equal(sh(fx.mono, "log", "--format=%s", `${mainBefore}..HEAD`).includes("the fork's own change"), true);
  assert.equal(readFileSync(join(fx.mono, "README.md"), "utf8"), "monorepo readme\n", "root files are untouched");
});

test("a second run at the same tip has nothing to do, at a newer tip it merges only the difference and keeps local edits under the directory", (t) => {
  const fx = importedFixture(t);
  const same = run(fx);
  assert.equal(same.status, 0);
  assert.match(same.out, /already contains the fork/);

  // A local edit under the directory, and a newer fork commit touching other files.
  commitFile(fx.mono, "apps/librechat/b-local.txt", "ours\n", "feat(web-ux): a local change in the monorepo");
  commitFile(fx.fork, "f.txt", "f1\n", "feat(web-ux): a later fork change");
  const next = run(fx);
  assert.equal(next.status, 0, next.out + next.err);
  assert.match(next.out, /merging the fork at/);
  assert.equal(readFileSync(join(fx.mono, "apps/librechat/f.txt"), "utf8"), "f1\n");
  assert.equal(readFileSync(join(fx.mono, "apps/librechat/b-local.txt"), "utf8"), "ours\n");
  assert.equal(existsSync(join(fx.mono, "f.txt")), false, "never at the repo root");
  assert.match(sh(fx.mono, "log", "-1", "--format=%s"), /^chore\(fork\): take the fork's product at [0-9a-f]{9}$/);
});

test("a second run that conflicts leaves the merge in progress and exits 2", (t) => {
  const fx = importedFixture(t);
  commitFile(fx.mono, "apps/librechat/a.txt", "monorepo edit\n", "feat(web-ux): edit a");
  commitFile(fx.fork, "a.txt", "fork edit\n", "feat(web-ux): edit a in the fork");
  const r = run(fx);
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.out, /apps\/librechat\/a\.txt/);
  writeFileSync(join(fx.mono, "apps/librechat/a.txt"), "resolved\n");
  sh(fx.mono, "add", "apps/librechat/a.txt");
  sh(fx.mono, "commit", "-q", "--no-edit");
});

test("a checkout whose submodule is initialised is refused, so its working copy is never deleted", (t) => {
  const fx = fixture(t);
  // An initialised submodule has its files in the working tree (git ignores them in the status).
  writeFileSync(join(fx.mono, "apps/librechat/placeholder.txt"), "stand-in for an initialised submodule\n");
  const r = run(fx);
  assert.equal(r.status, 1);
  assert.match(r.err, /fresh worktree/);
  assert.equal(existsSync(join(fx.mono, "apps/librechat/placeholder.txt")), true);
});

test("a dirty checkout is refused", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.mono, "README.md"), "dirty\n");
  const r = run(fx);
  assert.equal(r.status, 1);
  assert.match(r.err, /uncommitted changes/);
});
