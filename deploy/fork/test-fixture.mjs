// Throwaway repositories the fork scripts' tests run against (LOR-623, LOR-629): an "upstream"
// with release tags, the fork (a clone of it with one change of its own), and a monorepo whose
// `apps/librechat` is the fork imported by `import.mjs`. Nothing here touches the real fork or
// the network.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const HERE = dirname(fileURLToPath(import.meta.url));
export const IMPORT_SCRIPT = join(HERE, "import.mjs");
export const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

export function sh(dir, ...args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export function commitFile(dir, file, text, message) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
}

/** upstream: v1.0.0, then a fix and v1.1.0-rc1/v1.1.0 (the latter also edits README.md), then a
 * conflicting edit of a.txt (v1.2.0) and a lone fix on main plus a two-commit "PR" under
 * refs/pull/7/head. The fork is a clone of it with `product` on v1.0.0 plus one fork commit that
 * rewrites a.txt's only line. The monorepo (`mono`, branch `main`) has its own README.md and
 * docs/ at the root, and `apps/librechat` as a gitlink on the fork's `product`, in the state
 * `import.mjs` starts from. */
export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "upstream-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const up = join(root, "up");
  const fork = join(root, "fork");
  const mono = join(root, "mono");
  sh(root, "init", "-q", "-b", "main", up);
  commitFile(up, "a.txt", "one\n", "feat: first");
  commitFile(up, "README.md", "upstream readme\n", "docs: readme");
  sh(up, "tag", "v1.0.0");
  commitFile(up, "b.txt", "b1\n", "fix: b one");
  sh(up, "tag", "v1.1.0-rc1");
  commitFile(up, "c.txt", "c1\n", "fix: c one");
  commitFile(up, "README.md", "upstream readme 2\n", "docs: readme again");
  sh(up, "tag", "-a", "-m", "v1.1.0", "v1.1.0");
  sh(up, "tag", "chart-9.9.9");
  const conflicting = commitFile(up, "a.txt", "upstream one\n", "fix: a upstream");
  sh(up, "tag", "v1.2.0-rc1");
  sh(up, "tag", "v1.2.0");
  const lone = commitFile(up, "d.txt", "d1\n", "fix: d lone");
  sh(up, "checkout", "-q", "-b", "pr-seven", "v1.1.0");
  commitFile(up, "e.txt", "e1\n", "fix: pr part one");
  const prHead = commitFile(up, "e.txt", "e2\n", "fix: pr part two");
  sh(up, "update-ref", "refs/pull/7/head", prHead);
  sh(up, "checkout", "-q", "main");
  sh(up, "branch", "-D", "pr-seven");
  sh(root, "clone", "-q", up, fork);
  sh(fork, "remote", "remove", "origin");
  sh(fork, "checkout", "-q", "-b", "product", "v1.0.0");
  const forkCommit = commitFile(fork, "a.txt", "fork one\n", "feat(web-ux): the fork's own change");

  sh(root, "init", "-q", "-b", "main", mono);
  writeFileSync(join(mono, ".gitmodules"), '[submodule "apps/librechat"]\n\tpath = apps/librechat\n\turl = https://example.invalid/librechat.git\n');
  sh(mono, "add", ".gitmodules");
  commitFile(mono, "README.md", "monorepo readme\n", "docs: monorepo");
  commitFile(mono, "docs/x.md", "x\n", "docs: x");
  sh(mono, "update-index", "--add", "--cacheinfo", `160000,${forkCommit},apps/librechat`);
  sh(mono, "commit", "-q", "-m", "chore: pin the fork");
  // An uninitialised submodule is an empty directory in the working tree.
  mkdirSync(join(mono, "apps", "librechat"), { recursive: true });
  return { root, up, fork, mono, conflicting, lone, prHead, forkCommit };
}

/** The fixture with the fork already imported (`import.mjs`, from the local fork repo). */
export function importedFixture(t) {
  const fx = fixture(t);
  const r = spawnSync(process.execPath, [IMPORT_SCRIPT, "--from", fx.fork, "--ref", "product", "--repo", fx.mono], { encoding: "utf8", env: ENV });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return fx;
}
