// LOR-622: the base image tag no longer carries a patch count. The format, its UTC clock, its
// order against the older `<upstream-tag>-product.<n>` tags and its stability per source tree (LOR-629).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forkBaseTag, forkTree, formatBaseTag, readUpstreamRecord, utcStamp } from "./base-tag.mjs";

const versionSort = (tags) => [...tags].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

test("utcStamp is the commit time in UTC to the minute, whatever the box's timezone", () => {
  assert.equal(utcStamp(Date.UTC(2026, 9, 19, 14, 32, 59) / 1000), "202610191432");
  assert.equal(utcStamp(Date.UTC(2027, 0, 2, 3, 4) / 1000), "202701020304");
});

test("formatBaseTag is <upstream-tag>-product.<stamp>.<tree7>", () => {
  const epochSeconds = Date.UTC(2026, 9, 19, 14, 32) / 1000;
  assert.equal(formatBaseTag({ upstreamTag: "v0.8.9", epochSeconds, sha: "a1b2c3d" }), "v0.8.9-product.202610191432.a1b2c3d");
});

test("dated tags sort after the retired count tags of their release and in commit order", () => {
  const tags = [
    "v0.8.8-rc3-product.202610201015.00ff00f",
    "v0.8.8-rc3-product.57",
    "v0.8.8-rc3-product.202610191432.ffffff0",
    "v0.8.8-rc3-product.9",
  ];
  assert.deepEqual(versionSort(tags), [
    "v0.8.8-rc3-product.9",
    "v0.8.8-rc3-product.57",
    "v0.8.8-rc3-product.202610191432.ffffff0",
    "v0.8.8-rc3-product.202610201015.00ff00f",
  ]);
});

function repoWith(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const at = (iso) => {
    env.GIT_COMMITTER_DATE = iso;
    env.GIT_AUTHOR_DATE = iso;
  };
  const touch = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
    git("add", file);
  };
  git("init", "-q", "-b", "main");
  return { dir, git, at, touch };
}

const record = (tag) => `${JSON.stringify({ repo: "example/upstream", tag, commit: "c".repeat(40), tree: "d".repeat(40) })}\n`;

test("forkBaseTag names the recorded release and gives one source one tag", (t) => {
  const { dir, git, at, touch } = repoWith(t, "base-tag-");
  at("2026-10-19T14:32:00Z");
  touch("deploy/fork/upstream.json", record("v1.0.0"));
  touch("apps/librechat/a.txt", "one\n");
  git("commit", "-q", "-m", "one");
  const one = forkBaseTag(dir);
  assert.equal(one, `v1.0.0-product.202610191432.${git("rev-parse", "HEAD:apps/librechat").slice(0, 7)}`);

  // A commit outside apps/librechat, a day later, is a new HEAD and the same source: same tag.
  at("2026-10-20T09:00:00Z");
  touch("docs/x.md", "x\n");
  git("commit", "-q", "-m", "docs");
  assert.equal(forkBaseTag(dir), one, "an unrelated commit does not rename the base");

  // A change to the fork is a new tree and a new time: a new tag, and the old one is still derivable.
  at("2026-10-21T10:15:00Z");
  touch("apps/librechat/a.txt", "two\n");
  git("commit", "-q", "-m", "two");
  const two = forkBaseTag(dir);
  assert.notEqual(one, two);
  assert.match(two, /^v1\.0\.0-product\.202610211015\.[0-9a-f]{7}$/);
  assert.equal(forkBaseTag(dir, "HEAD~2"), one, "the same source always gets the same tag");

  // A sync that moves the record to a new release names the next base for it, and the old ref keeps its name.
  at("2026-10-22T08:00:00Z");
  touch("deploy/fork/upstream.json", record("v1.1.0"));
  touch("apps/librechat/a.txt", "three\n");
  git("commit", "-q", "-m", "three");
  assert.match(forkBaseTag(dir), /^v1\.1\.0-product\.202610220800\.[0-9a-f]{7}$/);
  assert.equal(forkBaseTag(dir, "HEAD~1"), two);
});

test("forkBaseTag refuses a repo with no upstream record, or an incomplete one", (t) => {
  const { dir, touch, git } = repoWith(t, "base-tag-none-");
  touch("apps/librechat/a.txt", "x\n");
  git("commit", "-q", "-m", "x");
  assert.throws(() => forkBaseTag(dir), /deploy\/fork\/upstream\.json/);
  touch("deploy/fork/upstream.json", `${JSON.stringify({ repo: "example/upstream", tag: "v1.0.0" })}\n`);
  git("commit", "-q", "-m", "record");
  assert.throws(() => readUpstreamRecord(dir), /has no "commit"/);
});

test("forkTree is the tree hash of apps/librechat, and refuses a repo without it", (t) => {
  const { dir, touch, git } = repoWith(t, "base-tree-");
  git("commit", "-q", "--allow-empty", "-m", "empty");
  assert.throws(() => forkTree(dir), /the tree of apps\/librechat/);
  touch("apps/librechat/a.txt", "x\n");
  git("commit", "-q", "-m", "x");
  assert.equal(forkTree(dir), git("rev-parse", "HEAD:apps/librechat"));
});
