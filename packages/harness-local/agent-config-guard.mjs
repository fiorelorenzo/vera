// What a dispatched run's branch changes in the configuration that coding agents load from a repository (LOR-731). A repository's
// `.mcp.json`, `.claude/`, `.omp/`, `.codex/` and `.gemini/` name MCP servers, hooks, permission rules and instructions that every agent
// opening the repository reads, the owner's included, so a change to one is not like a change to source: it reaches whoever next
// runs an agent there. The supervisor asks the run's person before the run pushes such a change (`worker-supervisor.mjs`), and this
// module is what it asks with: what changed against what is already on the remote, a fingerprint of that so one answer covers
// exactly the content it was given for, and the way to take those changes out of the branch.
//
// Git is run through `worktreeGitSync` (`safe-git.mjs`): the worktree is one an agent has been writing in.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worktreeGitSync } from "./safe-git.mjs";

/** The names, as a file or a directory anywhere in the tree, whose content is agent configuration. */
export const AGENT_CONFIG_NAMES = Object.freeze([".mcp.json", ".claude", ".omp", ".codex", ".gemini"]);

/** git's empty tree: the base of a branch that has no ancestor to compare with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Whether a repository-relative path is agent configuration. */
export const isAgentConfigPath = (path) => String(path).split("/").some((segment) => AGENT_CONFIG_NAMES.includes(segment));

const git = (worktree, args, options = {}) => worktreeGitSync(worktree, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });

function gitOk(worktree, args) {
  try {
    return git(worktree, args).trim();
  } catch {
    return null;
  }
}

/**
 * What the branch is compared with: the merge base of HEAD and the first of the run's own branch on the remote (what an earlier push already
 * published), the remote's default branch, then a local `main` or `master`. `null` when there is none: every file then counts as new.
 * @returns {{ commit: string, ref: string } | null}
 */
export function pushBase(worktree, branch) {
  const refs = [branch ? `refs/remotes/origin/${branch}` : null, "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"];
  for (const ref of refs.filter(Boolean)) {
    const commit = gitOk(worktree, ["merge-base", "HEAD", ref]);
    if (commit) return { commit, ref };
  }
  return null;
}

/** One file's state as the fingerprint reads it: its content, where a link points, or gone. */
function stateOf(worktree, path) {
  const full = join(worktree, path);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return "gone";
  }
  if (st.isSymbolicLink()) return `link:${readlinkSync(full)}`;
  if (st.isFile()) return createHash("sha256").update(readFileSync(full)).digest("hex");
  return "other";
}

/**
 * The agent-configuration files a push of this worktree's HEAD could publish: what the commits since the base changed, and what the
 * working tree holds besides (a command that commits and pushes in one line has not committed yet when it is asked about).
 * @param {string} worktree
 * @param {{ branch?: string }} [opts]
 * @returns {{ base: { commit: string, ref: string } | null, files: string[], fingerprint: string }}
 */
export function agentConfigChanges(worktree, { branch } = {}) {
  const base = pushBase(worktree, branch);
  const from = base?.commit ?? EMPTY_TREE;
  const names = new Set();
  for (const out of [
    git(worktree, ["diff", "--name-only", "-z", "--no-renames", from, "HEAD"]),
    git(worktree, ["diff", "--name-only", "-z", "--no-renames", from]),
    git(worktree, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]) {
    for (const name of out.split("\0")) if (name) names.add(name);
  }
  const files = [...names].filter(isAgentConfigPath).sort();
  const fingerprint = createHash("sha256").update(files.map((path) => `${path}\0${stateOf(worktree, path)}`).join("\n")).digest("hex");
  return { base, files, fingerprint };
}

/**
 * Takes `files` out of the branch: the working tree and the index go back to the base's version (or lose a file the base does not have),
 * and the commits since the base become one commit without them, by the same author and date as the last. Nothing else in the tree
 * or the index is touched. Needs a base: a branch with none cannot be told from the configuration it is meant to keep.
 *
 * @param {string} worktree
 * @param {{ base: { commit: string, ref: string } | null, files: string[] }} found `agentConfigChanges`'s answer
 * @returns {{ squashed: number }} how many commits became one (0: nothing was committed)
 */
export function dropAgentConfigChanges(worktree, { base, files }) {
  if (!base) throw new Error("this branch has no base to restore the agent configuration from");
  const inBase = (path) => gitOk(worktree, ["rev-parse", "--verify", "--quiet", `${base.commit}:${path}`]) !== null;
  const ahead = Number(git(worktree, ["rev-list", "--count", `${base.commit}..HEAD`]).trim());
  let squashed = 0;
  if (ahead > 0) {
    const head = git(worktree, ["rev-parse", "HEAD"]).trim();
    const dir = mkdtempSync(join(tmpdir(), "config-drop-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
      git(worktree, ["read-tree", "HEAD"], { env });
      for (const path of files) {
        const listed = inBase(path) ? git(worktree, ["ls-tree", "-z", base.commit, "--", path]) : "";
        const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(listed);
        if (entry) git(worktree, ["update-index", "--add", "--cacheinfo", `${entry[1]},${entry[3]},${path}`], { env });
        else git(worktree, ["update-index", "--force-remove", "--", path], { env });
      }
      const tree = git(worktree, ["write-tree"], { env }).trim();
      const subjects = git(worktree, ["log", "--reverse", "--format=%s", `${base.commit}..HEAD`]).trim().split("\n");
      const [name, email, date] = git(worktree, ["log", "-1", "--format=%an%n%ae%n%aI"]).trim().split("\n");
      const ident = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date };
      const message = `${subjects.at(-1)}\n\n${subjects.map((s) => `- ${s}`).join("\n")}\n\nAgent configuration dropped at the person's request: ${files.join(", ")}\n`;
      const next = git(worktree, ["commit-tree", tree, "-p", base.commit, "-m", message], { env: { ...process.env, ...ident } }).trim();
      git(worktree, ["update-ref", "-m", "drop agent configuration changes", "HEAD", next, head]);
      squashed = ahead;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const path of files) {
    if (inBase(path)) {
      git(worktree, ["restore", `--source=${base.commit}`, "--staged", "--worktree", "--", path]);
    } else {
      git(worktree, ["rm", "-r", "-f", "--cached", "--ignore-unmatch", "-q", "--", path]);
      if (existsSync(join(worktree, path))) rmSync(join(worktree, path), { recursive: true, force: true });
    }
  }
  return { squashed };
}
