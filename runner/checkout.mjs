// A card's checkout: a clone of its own (the run writes its `.git`, so it is never a linked worktree of anything the machine keeps), made once,
// found again by a later run of the card, and removed only when nothing in it would be lost.
//
// Two ways to run git, because the two repositories are not equally trusted. `git` runs where the runner is, for what touches no file a run
// could write (the clone, asking the remote). `inspect` reads a checkout a run has written, whose configuration may name programs for git to
// run, so for a real run it is git in a container (`docs/develop/servers/run-container.md`); there is no default.
import { execFile } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

/** git with no configuration of the machine or of anybody, no hook and no prompt. */
export async function hostGit(args, { cwd, env: given = {} } = {}) {
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...given };
  const { stdout } = await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** Whether the checkout at `path` has what the remote's `branch` has, or the remote has no such branch. */
async function upToDate({ git, inspect }, path, url, branch) {
  const [tip] = (await git(["ls-remote", "--heads", url, `refs/heads/${branch}`])).split("\t");
  return !tip || inspect(["merge-base", "--is-ancestor", tip, "HEAD"], { cwd: path }).then(() => true, () => false);
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** @param {{ root: string, inspect: typeof hostGit, git?: typeof hostGit }} args */
export function createCheckouts({ root, inspect, git = hostGit }) {
  const pathOf = (key) => {
    if (!KEY.test(key)) throw new Error(`${JSON.stringify(key)} is not the name of a checkout`);
    return join(root, key);
  };

  /** The commits of the remote's branches and tags. */
  const remoteTips = async (url) => (await git(["ls-remote", "--heads", "--tags", url])).split("\n").filter(Boolean).map((line) => line.split("\t")[0]);

  /**
   * Why the checkout at `path` holds work the remote does not, `[]` when it holds none. `ancestor` says whether a commit of it is under a tip of
   * the remote: the checkout itself does, unless it has not seen the remote's latest.
   */
  async function unpushed(path, url, ancestor = (commit, tip) => inspect(["merge-base", "--is-ancestor", commit, tip], { cwd: path })) {
    const reasons = [];
    const read = (...args) => inspect(args, { cwd: path });
    if (await read("status", "--porcelain", "--untracked-files=all")) reasons.push("uncommitted changes");
    if (await read("stash", "list")) reasons.push("stashed changes");
    const local = (await read("for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads")).split("\n").filter(Boolean).map((line) => line.split(" "));
    local.push([await read("rev-parse", "HEAD"), "HEAD"]);
    const tips = await remoteTips(url);
    for (const [commit, name] of local) {
      let kept = tips.includes(commit);
      for (let i = 0; !kept && i < tips.length; i += 1) kept = await ancestor(commit, tips[i]).then(() => true, () => false);
      if (!kept) reasons.push(`${name} has commits the remote does not`);
    }
    return reasons;
  }

  return {
    /**
     * The card's checkout on its branch: the one there is, or a new clone (from the branch on the remote when an earlier run pushed it, else
     * from `base`). With `fresh`, one that lacks what the remote's branch has is not used: a new clone takes its place, and it is removed, or
     * set aside when it holds work of its own.
     */
    async prepare({ key, url, base, branch, fresh = false }) {
      const path = pathOf(key);
      const found = existsSync(path);
      if (found && (!fresh || (await upToDate({ git, inspect }, path, url, branch)))) return path;
      // Cloned aside and renamed in: a clone cut short is never taken for a checkout.
      const partial = `${path}.partial`;
      rmSync(partial, { recursive: true, force: true });
      await git(["clone", "--quiet", "--no-hardlinks", "--branch", base, url, partial]);
      const pushed = await git(["ls-remote", "--heads", url, `refs/heads/${branch}`]);
      await git(["checkout", "--quiet", "-b", branch, ...(pushed ? [`origin/${branch}`] : [])], { cwd: partial });
      if (found) {
        // The new clone has all the remote has, so it says what of the old one was pushed.
        const own = await unpushed(path, url, (commit, tip) => git(["merge-base", "--is-ancestor", commit, tip], { cwd: partial })).catch(() => ["it could not be checked"]);
        if (own.length) renameSync(path, `${path}.aside-${Date.now()}`);
        else rmSync(path, { recursive: true, force: true });
      }
      renameSync(partial, path);
      return path;
    },

    unpushed: (key, url) => unpushed(pathOf(key), url),

    /** Removes the checkout when the remote has all of it: `{ removed, reasons }`. Anything that cannot be told keeps it. */
    async remove({ key, url }) {
      const path = pathOf(key);
      if (!existsSync(path)) return { removed: true, reasons: [] };
      const reasons = await unpushed(path, url).catch((error) => [`it could not be checked: ${error.message}`]);
      if (reasons.length) return { removed: false, reasons };
      rmSync(path, { recursive: true, force: true });
      return { removed: true, reasons: [] };
    },
  };
}
