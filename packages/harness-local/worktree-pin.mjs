// LOR-641: which git directory a worktree belongs to, decided by the TRUSTED side when it makes the worktree, never read back from what the agent can write.
// A worktree's `.git` file (`gitdir: <path>`) and the `gitdir` / `commondir` files of `<common>/worktrees/<name>/` are inside the agent's read-write mounts, so a
// prompt-injected agent can point them at a git directory it made (a bare `.evil` with a `filter.x.clean` in its config, and a `.gitattributes` in the worktree that
// names the filter) and the next trusted `git status` would run that command in dispatch. The record lives under `<worktree root>/.pins/`, which no agent container
// mounts; `worktreeGit` (safe-git.mjs) runs git with `GIT_DIR`, `GIT_COMMON_DIR` and `GIT_WORK_TREE` set from it, which makes git ignore those files, and refuses when they
// no longer say what was recorded. `containerLaunch` takes its mounts from the record too.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Whether the repository's own configuration (a file the agent's container reads but cannot write) turns per-worktree configuration on: `<entry>/config.worktree` is then read by git. */
export function worktreeConfigEnabled(commonDir) {
  try {
    const out = execFileSync("git", ["config", "--file", join(commonDir, "config"), "--type=bool", "--default", "false", "--get", "extensions.worktreeConfig"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
    return out === "true";
  } catch {
    return false;
  }
}

const digest = (path) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "");

/** Where the record of `<worktree root>/<repo>/<name>` is: `<worktree root>/.pins/<repo>/<name>.json`. */
export function pinFile(worktree) {
  const path = resolve(worktree);
  return join(dirname(dirname(path)), ".pins", basename(dirname(path)), `${basename(path)}.json`);
}

/** @returns {{ worktree: string, gitDir: string, commonDir: string } | null} */
export function readPin(worktree) {
  const file = pinFile(worktree);
  if (!existsSync(file)) return null;
  const pin = JSON.parse(readFileSync(file, "utf8"));
  if (resolve(pin.worktree) !== resolve(worktree) || !pin.gitDir || !pin.commonDir) throw new Error(`worktree-pin: ${file} does not describe ${worktree}`);
  return pin;
}

/**
 * Records the git directory of a worktree of `repoPath`, from the worktree's pointer file and the repository the TRUSTED side named, without running git (nothing
 * there is yet trusted to run it on): the pointer must name an entry of `<repo>/.git/worktrees/`, and that entry's `commondir` must name `<repo>/.git`. Called
 * when the worktree is made, before any agent has been given it, and for a kept worktree that has no record yet.
 *
 * @returns {{ worktree: string, gitDir: string, commonDir: string }}
 */
export function recordPin(worktree, repoPath) {
  const path = resolve(worktree);
  const commonDir = realpathSync(join(repoPath, ".git"));
  const dotGit = join(path, ".git");
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) throw new Error(`worktree-pin: ${dotGit} is not a pointer file`);
  const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!pointer) throw new Error(`worktree-pin: ${dotGit} names no git directory`);
  const gitDir = realpathSync(resolve(path, pointer));
  if (dirname(gitDir) !== join(commonDir, "worktrees")) throw new Error(`worktree-pin: ${path} has the git directory ${gitDir}, which is not a worktree entry of ${commonDir}`);
  const named = readFileSync(join(gitDir, "commondir"), "utf8").trim();
  if (realpathSync(resolve(gitDir, named)) !== commonDir) throw new Error(`worktree-pin: ${gitDir}/commondir does not name ${commonDir}`);
  // `config.worktree` is read by git (and can name a `core.fsmonitor` or a filter) when the repository enables per-worktree configuration. It is in the agent's reach
  // (the entry directory is mounted read-write), so with the extension on its content is recorded here, the file is made if it was absent so a read-only mount can cover it, and
  // a later change is a mismatch.
  const enabled = worktreeConfigEnabled(commonDir);
  const configWorktree = join(gitDir, "config.worktree");
  if (enabled && !existsSync(configWorktree)) closeSync(openSync(configWorktree, "wx", 0o644));
  const pin = { worktree: path, gitDir, commonDir, worktreeConfig: { enabled, sha256: enabled ? digest(configWorktree) : "" } };
  const file = pinFile(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(pin)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return pin;
}

/**
 * What the agent-writable files say, compared with the record. `null` when they agree.
 * @returns {string | null} the reason they do not.
 */
export function pinMismatch(pin) {
  try {
    return compare(pin);
  } catch (e) {
    return `the pointer cannot be followed (${e.code ?? e.message})`;
  }
}

function compare(pin) {
  const dotGit = join(pin.worktree, ".git");
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return `${dotGit} is not the pointer file it was made as`;
  const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!pointer || realpathSync(resolve(pin.worktree, pointer)) !== pin.gitDir) return `${dotGit} points at ${pointer ?? "nothing"}, not at ${pin.gitDir}`;
  const commondir = join(pin.gitDir, "commondir");
  if (!existsSync(commondir)) return `${commondir} is gone`;
  const named = readFileSync(commondir, "utf8").trim();
  if (realpathSync(resolve(pin.gitDir, named)) !== pin.commonDir) return `${commondir} names ${named}, not ${pin.commonDir}`;
  // Per-worktree configuration: off when recorded and off now (the repository's file is the trusted side's), or on and unchanged. Anything else is a change the agent did not make
  // but could have profited from, and is refused rather than guessed at.
  const enabled = worktreeConfigEnabled(pin.commonDir);
  const recorded = pin.worktreeConfig ?? { enabled: false, sha256: "" };
  if (enabled !== recorded.enabled) return `extensions.worktreeConfig is ${enabled ? "on" : "off"} now and was ${recorded.enabled ? "on" : "off"} when the worktree was recorded`;
  if (enabled && digest(join(pin.gitDir, "config.worktree")) !== recorded.sha256) return `${join(pin.gitDir, "config.worktree")} changed since it was recorded`;
  return null;
}
