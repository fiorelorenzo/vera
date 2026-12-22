import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckouts, hostGit } from "./checkout.mjs";

const AUTHOR = ["-c", "user.name=Run", "-c", "user.email=run@example.com"];

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "checkout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const url = join(dir, "remote.git");
  const seed = join(dir, "seed");
  await hostGit(["init", "-q", "--bare", "-b", "main", url]);
  await hostGit(["clone", "-q", url, seed]);
  writeFileSync(join(seed, "README.md"), "app\n");
  await hostGit(["add", "-A"], { cwd: seed });
  await hostGit([...AUTHOR, "commit", "-q", "-m", "initial"], { cwd: seed });
  await hostGit(["push", "-q", "origin", "HEAD:main"], { cwd: seed });
  const checkouts = createCheckouts({ root: join(dir, "cards"), inspect: hostGit });
  const card = { key: "APP-1", url, base: "main", branch: "vera/app-1" };
  const path = await checkouts.prepare(card);
  const git = (...args) => hostGit([...AUTHOR, ...args], { cwd: path });
  const commit = async (name) => {
    writeFileSync(join(path, name), `${name}\n`);
    await git("add", "-A");
    await git("commit", "-q", "-m", name);
  };
  return { dir, checkouts, card, path, git, commit };
}

test("a card has a clone of its own on its branch, found again, and made from what an earlier run pushed", async (t) => {
  const { checkouts, card, path, git, commit } = await setup(t);
  assert.equal(await git("branch", "--show-current"), "vera/app-1");
  await commit("work");
  assert.equal(await checkouts.prepare(card), path);
  await git("push", "-q", "origin", "vera/app-1");
  assert.deepEqual(await checkouts.remove(card), { removed: true, reasons: [] });
  assert.equal(existsSync(path), false);
  await checkouts.prepare(card);
  assert.ok(existsSync(join(path, "work")), "the pushed branch is taken up again");
  await assert.rejects(checkouts.prepare({ ...card, key: "../escape" }), /not the name/);
});

test("nothing the remote does not have is ever removed", async (t) => {
  const { checkouts, card, path, git, commit } = await setup(t);
  const kept = async (why) => {
    const result = await checkouts.remove(card);
    assert.equal(result.removed, false, why);
    assert.ok(result.reasons.some((reason) => reason.includes(why)), `${why}: ${result.reasons}`);
    assert.ok(existsSync(path));
  };
  writeFileSync(join(path, "loose"), "x\n");
  await kept("uncommitted");
  await git("stash", "-u", "-q");
  await kept("stashed");
  await git("stash", "drop", "-q");
  await commit("local");
  await kept("vera/app-1 has commits");
  // A remote-tracking ref the run wrote itself proves nothing: the remote is asked.
  await git("update-ref", "refs/remotes/origin/vera/app-1", "HEAD");
  await kept("vera/app-1 has commits");
  await git("checkout", "-q", "--detach", "main");
  await git("branch", "-q", "other", "vera/app-1");
  await kept("other has commits");
  assert.deepEqual((await createCheckouts({ root: join(path, ".."), inspect: async () => Promise.reject(new Error("no container")) }).remove(card)).removed, false);
  await git("push", "-q", "origin", "vera/app-1");
  assert.deepEqual(await checkouts.remove(card), { removed: true, reasons: [] });
});
