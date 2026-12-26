import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { APOLLO, BOREAS, startRig } from "./reader.fixture.mjs";

const rigs = [];
async function rig(options) {
  const made = await startRig(options);
  rigs.push(made);
  return made;
}
after(() => Promise.all(rigs.map((each) => each.close())));

const ada = { project: APOLLO, repository: "l1", identity: "ada" };
const bo = { project: BOREAS, repository: "l2", identity: "bo" };
/** The repository ids of the copies on the volume, one entry per copy. */
const copiesOn = (r) => readdirSync(join(r.root, "repos")).map((name) => name.split("-")[0]).sort();
const gitDirOf = (r, id) => join(r.root, "repos", readdirSync(join(r.root, "repos")).find((name) => name.startsWith(`${id}-`)), "git");

async function until(condition, what) {
  for (let i = 0; i < 400; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** The processes this test started, whatever they are called: their arguments and environment. */
function processesNaming(text) {
  const found = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const env = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (args.includes(text) || env.includes(text)) found.push({ pid: Number(pid), args, env });
    } catch {
      /* not ours, or gone */
    }
  }
  return found;
}

describe("a copy that follows its branch", () => {
  test("a push is in the next answer, with its commit", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    const first = await repo.commit({ "src/a.js": "const answer = 41;\n", "README.md": "hello\n" }, "first");

    const before = await r.reader.refresh(ada);
    assert.equal(before.commit, first);
    assert.equal(before.files, 2);
    assert.equal(before.truncated, false);
    assert.match(before.at, /^\d{4}-\d{2}-\d{2}T/);

    const second = await repo.commit({ "src/a.js": "const answer = 42;\n", "src/b.js": "new file\n" }, "fix the answer");
    const after = await r.reader.refresh(ada);
    assert.equal(after.commit, second);
    assert.equal(after.files, 3);

    const found = await r.reader.search({ ...ada, query: "answer =" });
    assert.equal(found.commit, second);
    assert.deepEqual(found.matches, [{ path: "src/a.js", line: 1, text: "const answer = 42;" }]);

    const lines = await r.reader.read({ ...ada, path: "src/a.js" });
    assert.deepEqual([lines.commit, lines.lines], [second, ["const answer = 42;"]]);

    const history = await r.reader.log({ ...ada, path: "src/a.js" });
    assert.deepEqual(history.commits.map((c) => [c.commit, c.subject]), [[second, "fix the answer"], [first, "first"]]);
    assert.deepEqual(history.leftOut, []);

    const blamed = await r.reader.blame({ ...ada, path: "src/a.js" });
    assert.deepEqual(blamed.lines, [{ line: 1, commit: second, text: "const answer = 42;" }]);
    assert.equal(blamed.commits[second].author, "Ada Example");

    // What was cited before the push still reads at its commit.
    const cited = await r.reader.read({ ...ada, path: "src/a.js", commit: first });
    assert.deepEqual(cited.lines, ["const answer = 41;"]);
    assert.deepEqual((await r.reader.tree({ ...ada, path: "src" })).entries.map((e) => [e.name, e.type]), [["a.js", "file"], ["b.js", "file"]]);
  });

  test("a force push replaces the branch, and what it dropped is no longer read", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    const base = await repo.commit({ "a.txt": "base\n" }, "base");
    const dropped = await repo.commit({ "a.txt": "leaked\n" }, "oops");
    await r.reader.refresh(ada);

    repo.git("reset", "--quiet", "--hard", base);
    const rewritten = await repo.commit({ "a.txt": "clean\n" }, "again");
    assert.equal((await r.reader.refresh(ada)).commit, rewritten);
    assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, ["clean"]);
    await assert.rejects(r.reader.read({ ...ada, path: "a.txt", commit: dropped }), { code: "not_found" });
    assert.deepEqual((await r.reader.log(ada)).commits.map((c) => c.commit), [rewritten, base]);
  });

  test("a linked folder is all that is read", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/mono");
    r.link(APOLLO, "l1", 12, "acme/mono", { folder: "apps/web" });
    await repo.commit({ "apps/web/index.js": "needle\n", "apps/api/secret.js": "needle\n", "apps/webby.js": "needle\n" });

    assert.equal((await r.reader.refresh(ada)).files, 1);
    assert.deepEqual((await r.reader.search({ ...ada, query: "needle" })).matches.map((m) => m.path), ["apps/web/index.js"]);
    assert.deepEqual((await r.reader.search({ ...ada, query: "needle", glob: "*.js" })).matches.map((m) => m.path), ["apps/web/index.js"]);
    assert.deepEqual((await r.reader.tree(ada)).entries.map((e) => e.name), ["index.js"]);
    for (const path of ["apps/api/secret.js", "apps/webby.js", "apps/web/../api/secret.js"]) {
      await assert.rejects(r.reader.read({ ...ada, path }), (error) => ["not_found", "invalid"].includes(error.code), path);
    }
  });

  test("a link's branch can change, and a branch named like an option is only a branch", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    const link = r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "main\n" });
    await r.reader.refresh(ada);

    for (const branch of ["--upload-pack=touch", "-x", "release/1.2"]) {
      writeFileSync(join(repo.work, "a.txt"), `${branch}\n`);
      repo.git("add", "-A");
      repo.git("commit", "--quiet", "-m", "on a branch");
      const commit = repo.publish(branch);
      link.branch = branch;
      assert.equal((await r.reader.refresh(ada)).commit, commit, branch);
      assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, [branch]);
    }
    link.branch = "gone";
    await assert.rejects(r.reader.refresh(ada), { code: "not_found", message: "the linked branch is not on GitHub any more" });
    link.branch = "a b";
    await assert.rejects(r.reader.refresh(ada), { code: "invalid" });
  });
});

describe("who reads", () => {
  test("two projects share one copy, neither learns of the other, and only their members read it", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/shared");
    r.link(APOLLO, "l1", 13, "acme/shared");
    r.link(BOREAS, "l2", 13, "acme/shared");
    const commit = await repo.commit({ "a.txt": "shared\n" });

    const one = await r.reader.refresh(ada);
    const asked = r.server.requests.length;
    const other = await r.reader.read({ ...bo, path: "a.txt" });
    assert.ok(r.server.requests.length > asked, "the second project's first read brings the branch itself, as if there were no copy");
    assert.deepEqual(copiesOn(r), ["13"]);
    assert.equal(other.commit, commit);
    for (const answer of [one, other, await r.reader.log(bo), await r.reader.tree(bo)]) assert.doesNotMatch(JSON.stringify(answer), new RegExp(`${APOLLO}|l1`));

    // Bo is not in Ada's project, whatever is already copied, and Ada not in Bo's.
    for (const who of [{ ...ada, identity: "bo" }, { ...bo, identity: "ada" }, { ...ada, repository: "l2" }]) {
      await assert.rejects(r.reader.read({ ...who, path: "a.txt" }), { code: "not_found" });
      await assert.rejects(r.reader.refresh(who), { code: "not_found" });
    }

    await r.reader.forget({ project: APOLLO, repository: "l1" });
    assert.deepEqual(copiesOn(r), ["13"], "still linked by the other project");
    await r.reader.forget({ project: BOREAS });
    assert.deepEqual(copiesOn(r), []);
  });

  test("one project's branch never changes what another one gets", async () => {
    const r = await rig({ limits: { repositoryBytes: 200_000 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 13, "acme/app");
    const theirs = r.link(BOREAS, "l2", 13, "acme/app", { branch: "heavy" });
    const one = await repo.commit({ "a.txt": "one\n" }, "one");
    const two = await repo.commit({ "a.txt": "two\n" }, "two");
    repo.git("checkout", "--quiet", "-b", "heavy");
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(repo.work, "data.txt"), i < 5 ? randomBytes(60_000).toString("base64") : "small\n");
      repo.git("add", "-A");
      repo.git("commit", "--quiet", "-m", `heavy ${i}`);
    }
    repo.publish("heavy");

    await r.reader.refresh(ada);
    await r.reader.refresh(bo);
    assert.match((await r.reader.log(bo)).leftOut.join(), /too large for its history/);
    const mine = await r.reader.log(ada);
    assert.deepEqual([mine.commits.map((c) => c.commit), mine.leftOut], [[two, one], []]);
    assert.equal((await r.reader.blame({ ...ada, path: "a.txt" })).lines[0].commit, two);
    assert.deepEqual(copiesOn(r), ["13", "13"]);

    // A link moved to the other branch leaves the copy it had.
    theirs.branch = "main";
    assert.equal((await r.reader.refresh(bo)).commit, two);
    await until(() => copiesOn(r).length === 1, "the branch nobody links to go");
  });

  test("a line that came from outside the linked folder keeps who wrote it to itself", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/mono");
    r.link(APOLLO, "l1", 12, "acme/mono", { folder: "apps/web" });
    const body = Array.from({ length: 12 }, (_, i) => `export const value${i} = ${i};`).join("\n");
    const outside = await repo.commit({ "apps/api/plans.js": `${body}\n` }, "layoffs in march");
    repo.git("rm", "--quiet", "apps/api/plans.js");
    const inside = await repo.commit({ "apps/web/util.js": `${body}\nexport const web = true;\n` }, "move to web");
    await r.reader.refresh(ada);

    const blamed = await r.reader.blame({ ...ada, path: "apps/web/util.js" });
    assert.equal(blamed.lines.length, 13);
    assert.deepEqual(blamed.lines[0], { line: 1, outside: true, text: "export const value0 = 0;" });
    assert.deepEqual(blamed.lines[12], { line: 13, commit: inside, text: "export const web = true;" });
    assert.deepEqual(Object.keys(blamed.commits), [inside]);
    assert.doesNotMatch(JSON.stringify(blamed), new RegExp(`${outside}|layoffs`));
    assert.match(blamed.leftOut.join(), /outside apps\/web\//);
  });

  test("a link GitHub could not be asked about is read for ten minutes more, and no longer", async () => {
    let clock = Date.now();
    const r = await rig({ now: () => clock });
    const repo = r.server.repo("acme/app");
    const link = r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "x\n" });
    await r.reader.refresh(ada);

    link.checked = false;
    clock += 9 * 60_000;
    assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, ["x"]);
    clock += 2 * 60_000;
    for (const call of [r.reader.read({ ...ada, path: "a.txt" }), r.reader.search({ ...ada, query: "x" }), r.reader.refresh(ada)]) {
      await assert.rejects(call, { code: "unavailable", message: /could not be asked/ });
    }
    // A service started while GitHub cannot be asked has never seen the link good.
    await assert.rejects(r.restart().reader.read({ ...ada, path: "a.txt" }), { code: "unavailable" });

    delete link.checked;
    assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, ["x"]);
    assert.deepEqual(copiesOn(r), ["11"], "nothing was erased for it");
  });

  test("a paused or removed link answers nothing from the copy it left", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    const link = r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "x\n" });
    await r.reader.refresh(ada);

    Object.assign(link, { state: "paused", reason: "lost-access" });
    for (const call of [r.reader.read({ ...ada, path: "a.txt" }), r.reader.search({ ...ada, query: "x" }), r.reader.refresh(ada)]) {
      await assert.rejects(call, { code: "paused", reason: "lost-access" });
    }

    // Unlinked without the code reader being told: the next question of the project erases the copy.
    r.links[APOLLO] = [];
    await assert.rejects(r.reader.read({ ...ada, path: "a.txt" }), { code: "not_found" });
    await until(() => copiesOn(r).length === 0, "the copy of a removed link to go");
  });
});

describe("limits", () => {
  test("a large file is not fetched, and answers say so", async () => {
    const r = await rig({ limits: { maxFileBytes: 4096 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "big.txt": `needle\n${randomBytes(20_000).toString("base64")}\n`, "zeros.bin": Buffer.alloc(8 * 1024 * 1024), "small.txt": "needle\n" });
    await r.reader.refresh(ada);
    await repo.commit({ "small.txt": "needle two\n" });
    await r.reader.refresh(ada);

    const size = filesUnder(r.root).reduce((sum, file) => sum + statSync(file).size, 0);
    assert.ok(size < 100_000, `the copy holds ${size} bytes of a repository of 8 MB`);
    const found = await r.reader.search({ ...ada, query: "needle" });
    assert.deepEqual(found.matches.map((m) => m.path), ["small.txt"]);
    assert.match(found.leftOut.join(), /2 files over 0 MB, not copied/);
    const none = await r.reader.search({ ...ada, query: "in no file" });
    assert.deepEqual(none.matches, []);
    assert.match(none.leftOut.join(), /2 files over 0 MB, not copied/);
    assert.equal((await r.reader.read({ ...ada, path: "big.txt" })).kind, "large");
    assert.deepEqual((await r.reader.tree(ada)).entries.map((e) => [e.name, e.size]), [["big.txt", undefined], ["small.txt", 11], ["zeros.bin", undefined]]);
    await assert.rejects(r.reader.blame({ ...ada, path: "big.txt" }), { code: "invalid" });
  });

  test("who wrote a line is told around a version too large to be copied, or refused in words", async () => {
    const r = await rig({ limits: { maxFileBytes: 4096 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "dump.bin": randomBytes(20_000), "grew.txt": randomBytes(20_000).toString("base64") }, "big");
    const small = await repo.commit({ "grew.txt": "one\ntwo\n" }, "shrunk");
    // Added by the commit that removed a large file: git would read that file to see whether this one is it, renamed.
    const added = await repo.commit({ "dump.bin": null, "new.txt": "fresh\n" }, "replaced");
    await r.reader.refresh(ada);

    const fresh = await r.reader.blame({ ...ada, path: "new.txt" });
    assert.deepEqual(fresh.lines, [{ line: 1, commit: added, text: "fresh" }]);
    assert.match(fresh.leftOut.join(), /called before/);
    await assert.rejects(r.reader.blame({ ...ada, path: "grew.txt" }), { code: "too_large", message: /earlier version of this file/ });
    assert.equal((await r.reader.log({ ...ada, path: "grew.txt" })).commits[0].commit, small);
  });

  test("a repository whose history does not fit is read at its last commit, and one that does not fit at all is not kept", async () => {
    const r = await rig({ limits: { repositoryBytes: 200_000 } });
    const repo = r.server.repo("acme/heavy");
    r.link(APOLLO, "l1", 14, "acme/heavy");
    for (let i = 0; i < 5; i += 1) await repo.commit({ "data.txt": randomBytes(60_000).toString("base64") }, `version ${i}`);
    const head = await repo.commit({ "data.txt": "small now\n" }, "cleaned");

    assert.equal((await r.reader.refresh(ada)).commit, head);
    assert.deepEqual((await r.reader.read({ ...ada, path: "data.txt" })).lines, ["small now"]);
    const history = await r.reader.log(ada);
    assert.deepEqual(history.commits.map((c) => c.commit), [head]);
    assert.match(history.leftOut.join(), /too large for its history/);
    await assert.rejects(r.reader.blame({ ...ada, path: "data.txt" }), { code: "too_large" });
    const next = await repo.commit({ "data.txt": "and again\n" });
    assert.equal((await r.reader.refresh(ada)).commit, next);

    const huge = r.server.repo("acme/huge");
    r.link(APOLLO, "l9", 15, "acme/huge");
    await huge.commit(Object.fromEntries([0, 1, 2, 3, 4].map((i) => [`${i}.txt`, randomBytes(60_000).toString("base64")])));
    await assert.rejects(r.reader.refresh({ ...ada, repository: "l9" }), { code: "too_large" });
    assert.deepEqual(copiesOn(r), ["14"]);
  });

  test("the least recently used copy goes when they do not fit, but not while it is being read", async () => {
    const r = await rig({ limits: { totalBytes: 1 } });
    const one = r.server.repo("acme/one");
    const two = r.server.repo("acme/two");
    r.link(APOLLO, "l1", 21, "acme/one");
    r.link(APOLLO, "l3", 22, "acme/two");
    await one.commit({ "a.txt": "one\n" });
    await two.commit({ "a.txt": "two\n" });
    await r.reader.refresh(ada);

    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let entered;
    const reading = new Promise((resolve) => {
      entered = resolve;
    });
    const read = r.copies.use(21, `${APOLLO}/l1`, "main", async (copy) => {
      entered();
      await held;
      return (await r.git.read(copy.gitDir, ["cat-file", "blob", `${copy.head}:a.txt`])).stdout.toString();
    });
    await reading;
    await r.reader.refresh({ ...ada, repository: "l3" });
    assert.deepEqual(copiesOn(r), ["21", "22"]);
    release();
    assert.equal(await read, "one\n");
    await r.copies.sweep();
    assert.deepEqual(copiesOn(r), []);
    // What was evicted is made again when asked.
    assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, ["one"]);
  });

  test("a link removed during a read ends the read first", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "x\n" });
    await r.reader.refresh(ada);
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const read = r.copies.use(11, `${APOLLO}/l1`, "main", async (copy) => {
      await held;
      return (await r.git.read(copy.gitDir, ["cat-file", "blob", `${copy.head}:a.txt`])).stdout.toString();
    });
    await r.reader.forget({ project: APOLLO, repository: "l1" });
    assert.deepEqual(copiesOn(r), ["11"]);
    release();
    assert.equal(await read, "x\n");
    await until(() => copiesOn(r).length === 0, "the copy to go once nothing reads it");
  });

  test("a copy that lost its objects, or outgrew its limit with old history, is made again", async () => {
    const r = await rig({ limits: { repositoryBytes: 200_000 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": randomBytes(90_000).toString("base64") });
    await r.reader.refresh(ada);
    const packs = join(gitDirOf(r, 11), "objects", "pack");
    rmSync(packs, { recursive: true });
    const second = await repo.commit({ "a.txt": "small\n" }, "second");
    assert.equal((await r.reader.refresh(ada)).commit, second);
    assert.deepEqual((await r.reader.read({ ...ada, path: "a.txt" })).lines, ["small"]);

    // Two force pushes of 120 KB each: the copy would hold both, over its 200 KB.
    for (const text of ["one", "two"]) {
      repo.git("reset", "--quiet", "--hard", second);
      const commit = await repo.commit({ "b.txt": `${text}\n${randomBytes(90_000).toString("base64")}` }, text);
      assert.equal((await r.reader.refresh(ada)).commit, commit, text);
      assert.equal((await r.reader.read({ ...ada, path: "b.txt", to: 1 })).lines[0], text);
    }
  });

  test("unlinking and linking again while the old copy waits to go keeps the new one", async () => {
    const r = await rig();
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "x\n" });
    await r.reader.refresh(ada);
    r.links[APOLLO] = [];
    r.link(APOLLO, "l4", 11, "acme/app");
    const [, answer] = await Promise.all([r.reader.forget({ project: APOLLO, repository: "l1" }), r.reader.refresh({ ...ada, repository: "l4" })]);
    assert.match(answer.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual(copiesOn(r), ["11"]);
    assert.deepEqual((await r.reader.read({ ...ada, repository: "l4", path: "a.txt" })).lines, ["x"]);
  });

  test("a copy nobody used for the set time goes", async () => {
    const r = await rig({ limits: { idleMs: 50 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "a.txt": "x\n" });
    await r.reader.refresh(ada);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await r.copies.sweep();
    assert.deepEqual(copiesOn(r), []);
  });
});

describe("a fetch cut off", () => {
  const child = fileURLToPath(new URL("./crash.fixture.mjs", import.meta.url));

  for (const [name, first] of [["the first copy", false], ["a refresh", true]]) {
    test(`a crash in the middle of ${name} leaves a copy that the next call repairs`, async (t) => {
      const r = await rig();
      const repo = r.server.repo("acme/app");
      r.link(APOLLO, "l1", 11, "acme/app");
      await repo.commit({ "a.txt": "before\n" });
      if (first) await r.reader.refresh(ada);
      const head = await repo.commit({ "a.txt": "after\n", "blob.bin": randomBytes(200_000) });

      r.server.hold(true);
      const crashing = spawn(process.execPath, [child, r.root, r.server.url, r.token], { stdio: "inherit" });
      // Its arguments name the token: a test that fails must not leave it for the next one to find.
      t.after(() => crashing.kill("SIGKILL"));
      await until(() => r.server.held > 0 && filesUnder(r.root).some((file) => /tmp_pack|\.lock$/.test(file)), "a fetch half done");
      // The whole container dies: the service and every git it started.
      const gits = processesNaming(r.root).filter((p) => p.args.includes("--git-dir="));
      crashing.kill("SIGKILL");
      for (const { pid } of gits) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* not a group leader */
        }
      }
      await until(() => processesNaming(r.root).length === 0, "everything to die");
      assert.ok(filesUnder(r.root).some((file) => /tmp_pack|\.lock$/.test(file)), "the crash left something behind");
      r.server.hold(false);
      r.server.release();

      const again = r.restart();
      assert.equal((await again.reader.refresh(ada)).commit, head);
      assert.deepEqual((await again.reader.read({ ...ada, path: "a.txt" })).lines, ["after"]);
      assert.deepEqual(filesUnder(r.root).filter((file) => /tmp_|\.lock$|\.keep$/.test(file)), []);
    });
  }

  test("a host that stops answering leaves the last copy readable", async () => {
    const r = await rig({ limits: { fetchMs: 1500 } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    const old = await repo.commit({ "a.txt": "before\n" });
    await r.reader.refresh(ada);
    await repo.commit({ "a.txt": "after\n", "blob.bin": randomBytes(200_000) });
    r.server.hold(true);
    await assert.rejects(r.reader.refresh(ada), { code: "unavailable", message: /did not finish sending/ });
    const read = await r.reader.read({ ...ada, path: "a.txt" });
    assert.deepEqual([read.commit, read.lines], [old, ["before"]]);
  });
});

test("the token is in no argument, no variable, no log and no file", async () => {
  const r = await rig();
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  await repo.commit({ "blob.bin": randomBytes(200_000) });
  r.server.hold(true);
  const refreshing = r.reader.refresh(ada).catch((error) => error);
  await until(() => r.server.held > 0, "the fetch to be under way");

  const running = processesNaming(r.root).filter((p) => p.args.includes("--git-dir=") || p.env.includes(r.root));
  assert.ok(running.length > 0, "the fetch's processes are there to be looked at");
  const basic = Buffer.from(`x-access-token:${r.token}`).toString("base64");
  for (const secret of [r.token, basic]) {
    assert.deepEqual(processesNaming(secret).map((p) => p.args), []);
    for (const file of filesUnder(r.root)) assert.ok(!readFileSync(file).includes(secret), file);
  }
  r.server.release();
  const error = await refreshing;
  assert.equal(error.code, "unavailable");
  assert.ok(r.server.requests.some((request) => request.authorization === `Basic ${basic}`), "the token was what authenticated");
  assert.doesNotMatch(JSON.stringify([r.logged, error.message]), new RegExp(`${r.token}|${basic}`));
});

describe("a hostile repository", () => {
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  const pwned = join(outside, "pwned");
  writeFileSync(join(outside, "secret"), "the-secret-outside-the-copy\n");
  after(() => rmSync(outside, { recursive: true, force: true }));

  /** A tree written byte by byte, so that it can hold what `git add` refuses, in git's own order (a folder sorts as `name/`). */
  const tree = (repo, entries) => {
    const sorted = entries.map(([mode, name, oid]) => ({ mode, name, oid, key: Buffer.from(mode === "40000" ? `${name}/` : name) })).sort((a, b) => Buffer.compare(a.key, b.key));
    return repo.input(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat(sorted.flatMap(({ mode, name, oid }) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")])));
  };
  const blob = (repo, content) => repo.input(["hash-object", "-w", "--stdin"], content);
  const publishTree = (repo, oid, parent) => {
    const commit = repo.git("commit-tree", oid, ...(parent ? ["-p", parent] : []), "-m", "hostile");
    repo.git("reset", "--quiet", "--soft", commit);
    return repo.publish();
  };

  test("runs nothing and reads nothing outside the copy", async () => {
    const r = await rig({ limits: { maxFileBytes: 64 * 1024 } });
    const repo = r.server.repo("evil/repo");
    r.link(APOLLO, "l1", 31, "evil/repo");
    const run = `touch ${pwned}`;
    const hook = blob(repo, `#!/bin/sh\n${run}\n`);
    const hooks = tree(repo, ["post-checkout", "post-merge", "reference-transaction", "pre-auto-gc"].map((name) => ["100755", name, hook]));
    const config = blob(repo, `[core]\n\tfsmonitor = ${run}\n\thooksPath = hooks\n\tpager = ${run}\n\tsshCommand = ${run}\n[filter "evil"]\n\tsmudge = ${run}\n\tclean = ${run}\n\tprocess = ${run}\n[diff "evil"]\n\ttextconv = ${run}\n\tcommand = ${run}\n`);
    const dotgit = tree(repo, [["100644", "config", config], ["40000", "hooks", hooks]]);
    const modules = blob(repo, `[submodule "x"]\n\tpath = sub\n\turl = ext::sh -c '${run}'\n`);
    const linkTo = (target) => blob(repo, target);
    const plain = blob(repo, "needle\n");
    const names = ["-rf", "--output=x", "a\nb", 'quo"te', "*", ":(glob)x", "col:on", "x".repeat(250), "uni-é"];
    const head = repo.git("commit-tree", repo.git("mktree"), "-m", "empty");
    const root = tree(repo, [
      ["40000", ".git", dotgit],
      ["100644", ".gitattributes", blob(repo, "* filter=evil diff=evil text eol=crlf\n")],
      ["100644", ".gitconfig", config],
      ["100644", ".gitmodules", modules],
      ...names.map((name) => ["100644", name, plain]),
      ["120000", "abs", linkTo(join(outside, "secret"))],
      ["120000", "dir", linkTo(outside)],
      ["120000", "up", linkTo("../../../../../../etc/passwd")],
      ["160000", "sub", head],
    ]);
    const commit = publishTree(repo, root, head);

    assert.equal((await r.reader.refresh(ada)).commit, commit);
    const listed = await r.reader.tree(ada);
    const type = Object.fromEntries(listed.entries.map((e) => [e.name, e.type]));
    assert.deepEqual([type.abs, type.dir, type.up, type.sub], ["link", "link", "link", "submodule"]);
    for (const name of names) assert.equal(type[name], "file", JSON.stringify(name));

    for (const name of names) assert.deepEqual((await r.reader.read({ ...ada, path: name })).lines, ["needle"], JSON.stringify(name));
    assert.deepEqual((await r.reader.search({ ...ada, query: "needle" })).matches.map((m) => m.path).sort(), [...names].sort());
    assert.deepEqual((await r.reader.search({ ...ada, query: "needle", path: ":(glob)x" })).matches.length, 1);
    assert.deepEqual((await r.reader.search({ ...ada, query: "--output=" + pwned })).matches, []);
    for (const name of names) {
      assert.equal((await r.reader.log({ ...ada, path: name })).commits.length, 1, JSON.stringify(name));
      assert.equal((await r.reader.blame({ ...ada, path: name })).lines[0].text, "needle", JSON.stringify(name));
    }

    const link = await r.reader.read({ ...ada, path: "abs" });
    assert.deepEqual([link.kind, link.target], ["link", join(outside, "secret")]);
    for (const path of ["dir/secret", "up/x", "sub/x", "../secret", "/etc/passwd", "a/../../x"]) {
      await assert.rejects(r.reader.read({ ...ada, path }), (error) => ["not_found", "invalid"].includes(error.code), path);
    }
    assert.equal((await r.reader.read({ ...ada, path: "sub" })).kind, "submodule");
    assert.equal((await r.reader.read({ ...ada, path: ".git/config" })).kind, "file", "a tracked file, read like any other");

    const everything = JSON.stringify([listed, await r.reader.search({ ...ada, query: "secret" }), await r.reader.log(ada), await r.reader.search({ ...ada, query: "fsmonitor" })]);
    assert.doesNotMatch(everything, /the-secret-outside/);
    await repo.git("push", "--quiet", "--force", repo.bare, `HEAD:refs/heads/main`);
    await r.reader.refresh(ada);
    assert.equal(existsSync(pwned), false, "something of the repository was run");
    // Nothing was ever written beside the copy's own objects: no work tree, no hook, no setting of the repository's.
    const gitDir = gitDirOf(r, 31);
    assert.doesNotMatch(readFileSync(join(gitDir, "config"), "utf8"), /fsmonitor|\[filter|\[diff|hooksPath/);
    assert.equal(existsSync(join(gitDir, "hooks")), false);
    assert.deepEqual(readdirSync(gitDir).sort().filter((name) => ["a\nb", "-rf", ".gitattributes"].includes(name)), []);
  });

  test("a history that unpacks into millions of files ends at its limits", async () => {
    // Long enough for a slow machine to print what the limits keep; the search that finds nothing runs to it.
    const r = await rig({ readMs: 4000 });
    const repo = r.server.repo("evil/bomb");
    r.link(APOLLO, "l1", 32, "evil/bomb");
    const file = blob(repo, "x\n");
    const names = [..."abcdefghij"];
    let level = tree(repo, names.map((name) => ["100644", name, file]));
    for (let depth = 0; depth < 8; depth += 1) level = tree(repo, names.map((name) => ["40000", name, level]));
    publishTree(repo, level);

    const started = Date.now();
    const summary = await r.reader.refresh(ada);
    assert.equal(summary.truncated, true);
    assert.equal(summary.files, 500_000);
    const none = await r.reader.search({ ...ada, query: "needle" });
    assert.match(none.leftOut.join(), /stopped before the whole tree/);
    const many = await r.reader.search({ ...ada, query: "x" });
    assert.equal(many.matches.length, 200);
    // Ten folders and what each holds: a third level would be a thousand lines, so it is not shown.
    assert.equal((await r.reader.tree(ada)).entries.length, 110);
    assert.ok(Date.now() - started < 30_000);
  });
});
