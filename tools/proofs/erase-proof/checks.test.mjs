import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge, kindOf, scanTree } from "./checks.mjs";

test("the search finds a marker in a file, in a name, and in a git version that is no longer in the working tree", (t) => {
  const root = mkdtempSync(join(tmpdir(), "erase-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "repo"));
  const git = (...args) => execFileSync("git", ["-c", "user.email=p@example.test", "-c", "user.name=p", "-C", join(root, "repo"), ...args]);
  git("init", "-q");
  writeFileSync(join(root, "repo", "a.md"), "zzada-old-item\n");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  writeFileSync(join(root, "repo", "a.md"), "nothing\n");
  git("commit", "-q", "-am", "two");
  mkdirSync(join(root, "zzada-dir"));
  writeFileSync(join(root, "zzada-dir", "note"), "plain\nzzada-file-item here\n");

  const hits = scanTree([root], ["zzada-"]);
  const texts = hits.map((hit) => hit.text).sort();
  assert.deepEqual(texts, ["name: zzada-dir", "zzada-file-item here", "zzada-old-item"]);
  assert.match(hits.find((hit) => hit.text === "zzada-old-item").location, /repo\/\.git#objects$/);
  assert.throws(() => scanTree([join(root, "absent")], ["x"]), /nothing to search/);
});

test("only the configuration's history and logs may keep a name", () => {
  assert.equal(kindOf("/srv/vera/admin/.config/vera/tenants/.git#objects"), "history");
  assert.equal(kindOf("/srv/vera/admin/.config/vera/tenants/vera/tenant.yaml"), "state");
  assert.equal(kindOf("/srv/vera/home/.local/state/vera/vera/projects/repos/x/.git#objects"), "state");
  assert.equal(kindOf("/srv/vera/data/logs/error.log"), "log");
  assert.equal(kindOf("/srv/vera/home/.local/state/vera/vera/sandbox-egress/logs/u.log"), "state");
});

const STORES = [{ id: "pages", by: "pages", how: "erase" }];
const hit = (text, location = "/srv/vera/pages.json") => ({ location, text });
const good = {
  stores: STORES,
  seeded: { pages: { gone: true, bea: true } },
  before: [hit("zzada-pages-item"), hit("zzbea-pages-item")],
  after: [hit("zzbea-pages-item")],
  record: [{ id: "pages", state: "done", count: 1 }],
  ids: ["ada-id"],
  lostCommits: [],
};

test("a store passes only when it was filled, seen by the erasure, emptied of Ada and left alone for Bea", () => {
  assert.deepEqual(judge(good).failures, []);
  const fails = (change, expected) => assert.match(judge({ ...good, ...change }).failures.join("\n"), expected);
  fails({ seeded: {} }, /not proven: pages/);
  fails({ seeded: { pages: { unfilled: "no service" } } }, /not proven: pages \(no service\)/);
  fails({ record: [{ id: "pages", state: "nothing" }] }, /did not see what was put in/);
  fails({ before: [hit("zzbea-pages-item")] }, /not found before/);
  fails({ after: [hit("zzada-pages-item"), hit("zzbea-pages-item")] }, /line\(s\) of Ada's are left/);
  fails({ after: [hit("zzbea-pages-item changed")] }, /Bea's changed/);
  fails({ after: [...good.after, hit("by ada-id", "/srv/vera/other")] }, /Ada is still named in \/srv\/vera\/other/);
  fails({ lostCommits: ["abc"] }, /lost 1 commit/);
  fails({ stores: [...STORES, { id: "config-history", by: "settings", how: "keep" }] }, /does not say it is kept/);
});
