// Test fixture: a real repository with one commit and a worktree made the way worker-runner makes it, with its record (worktree-pin.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordPin } from "./worktree-pin.mjs";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV });

export function realWorktree(name = "lor-9") {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const repo = join(dir, "projects", "repo");
  const wt = join(dir, "worktrees", "repo", name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "a.txt");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "one");
  mkdirSync(join(dir, "worktrees", "repo"), { recursive: true });
  git(repo, "worktree", "add", "-q", "--no-track", "-b", `lor/${name}`, wt, "main");
  const pin = recordPin(wt, repo);
  return { dir, repo, wt, pin };
}
