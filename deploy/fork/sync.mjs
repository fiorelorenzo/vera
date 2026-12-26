#!/usr/bin/env node
// Takes upstream LibreChat into `apps/librechat`, on a fresh branch.
//
//   node deploy/fork/sync.mjs [<tag>]               merge a release (omitted: the newest `v*` tag upstream has)
//   node deploy/fork/sync.mjs pick <sha>...         take single upstream commits, each given by its full sha
//
//   --repo <path>          the checkout of this repo (default: the one this script is in)
//   --from <ref>           what the new branch starts from (default `origin/main`)
//   --branch <name>        the new branch (default `sync/<tag>`, `sync/pick-<sha7>`)
//   --upstream-url <url>   where upstream is (default `https://github.com/<repo of the record>.git`)
//
// This repo carries no upstream history, so a three-way merge has to be given its base. `upstream.json`
// records the release the fork is on (repo, tag, commit, and the git tree of that tag), and a release is
// merged like this: the recorded tag and the new one are fetched (shallow, into a scratch repository, so this
// repo never becomes shallow and takes in only the trees), the recorded tag's tree is checked against the
// record (a tag upstream moved would otherwise merge against the wrong base and silently revert the fork),
// both trees are put under `apps/librechat/` as two synthetic commits (the new one a child of the old one),
// and the new one is merged into a branch whose first commit has the old one as a second parent. Nothing
// depends on the ancestry of the published history, so a sync PR may be squash-merged. `-X subtree` is not
// used: the synthetic trees already carry upstream's files under the directory. A pick is the same with one
// commit and its parent in place of the two releases, and no record change.
//
// `dropped-paths.txt` lists what this repo does not carry. Every tree is filtered by it before the merge, so
// a change upstream makes to a dropped path never arrives and never conflicts, however often it comes.
//
// A release's merge commit also rewrites `upstream.json`. Never pushes and never touches `main`; exit 0: clean,
// branch ready; 2: conflicts to resolve; 1: refused or failed. Run it in a worktree of this repo, not in the
// checkout the live services run from: it switches branches and rewrites files under `apps/librechat`.
// `docs/develop/fork.md` ("Taking in upstream") is the how-to.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FORK_PREFIX, UPSTREAM_RECORD, readUpstreamRecord } from "./base-tag.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DROPPED_PATHS = "deploy/fork/dropped-paths.txt";
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:[-.]([0-9A-Za-z.-]+))?$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
// What the synthetic commits are made by: fixed, so rebuilding a base from the same tree gives the same commit.
const SYNTHETIC = {
  GIT_AUTHOR_NAME: "LibreChat upstream",
  GIT_AUTHOR_EMAIL: "upstream@localhost",
  GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "LibreChat upstream",
  GIT_COMMITTER_EMAIL: "upstream@localhost",
  GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

export const USAGE = `usage: sync.mjs [<tag>] | pick <full sha>...
       [--repo <path>] [--from <ref>] [--branch <name>] [--upstream-url <url>]`;

class Refusal extends Error {}

export function parseArgs(argv) {
  const flags = { pick: false, targets: [], repo: REPO_ROOT, from: "origin/main", branch: undefined, upstreamUrl: undefined };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Refusal(`${a} needs a value\n${USAGE}`);
      return argv[++i];
    };
    if (a === "--repo") flags.repo = resolve(value());
    else if (a === "--from") flags.from = value();
    else if (a === "--branch") flags.branch = value();
    else if (a === "--upstream-url") flags.upstreamUrl = value();
    else if (a.startsWith("--")) throw new Refusal(`unknown argument ${a}\n${USAGE}`);
    else rest.push(a);
  }
  flags.pick = rest[0] === "pick";
  flags.targets = flags.pick ? rest.slice(1) : rest;
  if (flags.pick) {
    if (flags.targets.length === 0) throw new Refusal(`pick needs commit shas\n${USAGE}`);
    for (const t of flags.targets) if (!SHA_RE.test(t)) throw new Refusal(`"${t}" is not a full 40-digit commit sha (GitHub serves a commit by its full sha only)`);
  } else {
    if (flags.targets.length > 1) throw new Refusal(`one tag at most\n${USAGE}`);
    const [tag] = flags.targets;
    if (tag !== undefined && !TAG_RE.test(tag)) throw new Refusal(`"${tag}" is not a v* release tag like v0.8.9 or v0.8.9-rc4`);
  }
  return flags;
}

/** Orders release tags by version; `-rc1` and the like sort before their final release. */
export function compareTags(a, b) {
  const [, ...x] = a.match(TAG_RE);
  const [, ...y] = b.match(TAG_RE);
  for (let i = 0; i < 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (x[3] === undefined || y[3] === undefined) return (x[3] === undefined ? 1 : 0) - (y[3] === undefined ? 1 : 0);
  return x[3].localeCompare(y[3], "en", { numeric: true });
}

/** The newest release tag of a list of names (`chart-*` and other tags are not releases of the app). */
export function newestTag(names) {
  const tags = names.filter((n) => TAG_RE.test(n)).sort(compareTags);
  return tags.at(-1);
}

/** The pathspecs of a `dropped-paths.txt`: one a line, `#` comments and blank lines ignored. */
export function parseDropped(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function makeGit(repo) {
  return (args, { allowFail = false, env, input, raw = false } = {}) => {
    const r = spawnSync("git", ["-C", repo, ...args], { encoding: raw ? "buffer" : "utf8", input: typeof input === "string" ? Buffer.from(input) : input, env: { ...process.env, ...env }, maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0 && !allowFail) {
      throw new Refusal(`git ${args.join(" ")} failed:\n${String(r.stderr || r.stdout || "").trim()}`);
    }
    return { status: r.status, stdout: raw ? r.stdout : (r.stdout || "").trim(), stderr: raw ? r.stderr : (r.stderr || "").trim() };
  };
}

/** The tag names upstream has, one `git ls-remote` away. */
function remoteTags(url) {
  const r = spawnSync("git", ["ls-remote", "--tags", "--refs", url, "v*"], { encoding: "utf8" });
  if (r.status !== 0) throw new Refusal(`cannot list the tags of ${url}:\n${(r.stderr || "").trim()}`);
  return r.stdout.split("\n").filter(Boolean).map((l) => l.split("\t")[1].replace(/^refs\/tags\//, ""));
}

/**
 * Fetches `ref` from upstream, `depth` commits deep, into a scratch repository, lets `read` look at it (it
 * returns what the caller wants to know and `revs`, the commits whose trees to take over) and copies those
 * trees into `git`'s repository as a pack of just their objects. `git` itself never becomes shallow and never
 * holds upstream's commits.
 */
function takeFrom(git, url, ref, depth, read) {
  const scratch = mkdtempSync(join(tmpdir(), "upstream-"));
  try {
    const there = makeGit(scratch);
    there(["init", "--bare", "--quiet"]);
    const fetched = there(["fetch", "--quiet", `--depth=${depth}`, "--no-tags", url, ref], { allowFail: true });
    if (fetched.status !== 0) throw new Refusal(`cannot fetch ${ref} from ${url}:\n${fetched.stderr}`);
    const { revs, ...found } = read(there);
    const trees = revs.map((rev) => there(["rev-parse", `${rev}^{tree}`]).stdout);
    const objects = there(["rev-list", "--objects", ...trees]).stdout.split("\n").map((l) => l.split(" ")[0]).join("\n") + "\n";
    git(["index-pack", "--stdin"], { input: there(["pack-objects", "--stdout", "--quiet"], { input: objects, raw: true }).stdout });
    return { ...found, trees };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The commit and the tree of upstream's `tag`, the tree's objects now in `git`'s repository. */
function takeRelease(git, url, tag) {
  const { commit, trees } = takeFrom(git, url, `refs/tags/${tag}`, 1, (there) => ({ commit: there(["rev-parse", "FETCH_HEAD^{commit}"]).stdout, revs: ["FETCH_HEAD"] }));
  return { commit, tree: trees[0] };
}

/** The message, the tree and the parent's tree of upstream's commit `sha`, both trees' objects now in `git`'s repository. */
function takeCommit(git, url, sha) {
  const { message, trees } = takeFrom(git, url, sha, 2, (there) => {
    const parents = there(["rev-list", "--parents", "-n", "1", "FETCH_HEAD"]).stdout.split(" ").slice(1);
    if (parents.length !== 1) throw new Refusal(`${sha.slice(0, 9)} is a ${parents.length === 0 ? "root" : "merge"} commit: pick the commits it brought in, or take a release`);
    return { message: there(["log", "-1", "--format=%B", "FETCH_HEAD"]).stdout, revs: ["FETCH_HEAD", "FETCH_HEAD^"] };
  });
  return { message, tree: trees[0], parentTree: trees[1] };
}

/** A commit of upstream's `tree` placed under the fork's directory, without what `drop` lists. */
function syntheticCommit(git, { tree, drop, parent, message }) {
  const scratch = mkdtempSync(join(tmpdir(), "upstream-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    git(["read-tree", `--prefix=${FORK_PREFIX}/`, tree], { env });
    if (drop.length > 0) {
      git(["rm", "--cached", "-r", "-q", "-f", "--ignore-unmatch", "--pathspec-from-file=-"], { env, input: drop.map((p) => `${FORK_PREFIX}/${p}`).join("\n") + "\n" });
    }
    const filtered = git(["write-tree"], { env }).stdout;
    return git(["commit-tree", filtered, ...(parent ? ["-p", parent] : []), "-m", message], { env: SYNTHETIC }).stdout;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function main(argv, out = console.log) {
  try {
    return run(parseArgs(argv), out);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    console.error(err.message);
    return 1;
  }
}

function run(flags, out) {
  const { repo } = flags;
  const git = makeGit(repo);
  if (git(["rev-parse", "--show-toplevel"], { allowFail: true }).status !== 0) throw new Refusal(`${repo} is not a git checkout`);
  if (git(["status", "--porcelain", "--untracked-files=no"]).stdout !== "") {
    throw new Refusal(`${repo} has uncommitted changes to tracked files: commit or stash them first, this switches branches`);
  }
  // The trunk the branch starts from, as the remote has it now (best effort: a clone without an `origin`, or offline, branches from what it has).
  if (flags.from === "origin/main") git(["fetch", "--quiet", "origin", "main"], { allowFail: true });
  const resolved = git(["rev-parse", "--verify", "--quiet", `${flags.from}^{commit}`], { allowFail: true });
  if (resolved.status !== 0) throw new Refusal(`"${flags.from}" does not name a commit in this checkout: fetch it (git fetch origin) or pass --from`);
  const base = resolved.stdout;
  const record = readUpstreamRecord(repo, base);
  const dropped = git(["show", `${base}:${DROPPED_PATHS}`], { allowFail: true });
  if (dropped.status !== 0) throw new Refusal(`${flags.from} has no ${DROPPED_PATHS}`);
  const ctx = { git, repo, base, record, drop: parseDropped(dropped.stdout), url: flags.upstreamUrl ?? `https://github.com/${record.repo}.git`, flags, out };
  return flags.pick ? pick(ctx) : release(ctx);
}

/** Refuses a taken branch name; says how to put the checkout back where it was (`undo`, which a failure after the switch calls). */
function startBranch({ git }, branch) {
  if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true }).status === 0) {
    throw new Refusal(`branch ${branch} already exists: delete it (git branch -D ${branch}) or pass --branch`);
  }
  const symbolic = git(["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true });
  const came = symbolic.status === 0 ? ["switch", symbolic.stdout] : ["switch", "--detach", git(["rev-parse", "HEAD"]).stdout];
  return { came, undo: () => git(came, { allowFail: true }) };
}

function conflictReport({ git, out, repo, flags }, branch, came, files, finish, abort) {
  const codes = {};
  for (const line of git(["status", "--porcelain", "--untracked-files=no"]).stdout.split("\n")) {
    const code = line.slice(0, 2);
    if (/^(?:DD|AU|UD|UA|DU|AA|UU)$/.test(code)) codes[code] = (codes[code] ?? 0) + 1;
  }
  out(`\nCONFLICTS in ${files.length} file(s) (${Object.entries(codes).map(([c, n]) => `${c} ${n}`).join(", ")}), the branch is left in progress:`);
  files.forEach((f) => out(`  ${f}`));
  out(`\nResolve them in ${repo}, then \`git add\` each file and run \`${finish}\`.`);
  out(`To give up: \`${abort}\`, \`git ${came.join(" ")}\`, \`git branch -D ${branch}\`. ${flags.from} is untouched either way.`);
  out("A conflicted hunk answers one question first: does the fork's change still exist upstream? docs/develop/fork.md says how to resolve a large list and which seams to keep.");
}

const unmerged = (git) => git(["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);

function nextChecks({ git, out, repo, base }, branch) {
  const lock = git(["diff", "--name-only", `${base}..HEAD`, "--", `${FORK_PREFIX}/package-lock.json`]).stdout;
  out(`\nChecks to run next, in ${join(repo, FORK_PREFIX)}:`);
  if (lock) out("  - npm ci                  (package-lock.json changed)");
  out("  - npm run frontend        (fails loudly)");
  out("  - npm run test:all        (or the specs of the areas the change touched; docs/develop/fork.md names the seams to keep)");
  out("  - node deploy/fork/base-image.mjs   (build the base image, then grep a string you changed out of the served client chunk)");
  out(`\nThen land it: push ${branch} and open a PR into main (nothing here pushes for you).`);
}

function release(ctx) {
  const { git, repo, base, record, drop, url, flags, out } = ctx;
  const tag = flags.targets[0] ?? newestTag(remoteTags(url));
  if (!tag) throw new Refusal(`${url} has no v* release tag`);
  if (!flags.targets[0]) out(`newest upstream release tag: ${tag}`);
  if (tag === record.tag) {
    out(`${flags.from} is already on ${tag}; nothing to merge.`);
    return 0;
  }
  const branch = flags.branch ?? `sync/${tag}`;
  const { came, undo } = startBranch(ctx, branch);

  out(`rebuilding the base ${record.tag} and fetching ${tag} from ${url}...`);
  const old = takeRelease(git, url, record.tag);
  if (old.tree !== record.tree || old.commit !== record.commit) {
    throw new Refusal(
      `${record.tag} at ${url} is not what ${UPSTREAM_RECORD} records (tree ${old.tree}, commit ${old.commit}; recorded ${record.tree}, ${record.commit}): upstream moved the tag, or the record is wrong. ` +
        "Merging against a different base would revert the fork's changes, so nothing was done.",
    );
  }
  const fresh = takeRelease(git, url, tag);
  const baseCommit = syntheticCommit(git, { tree: old.tree, drop, message: `LibreChat ${record.tag} (${old.commit})` });
  const incoming = syntheticCommit(git, { tree: fresh.tree, drop, parent: baseCommit, message: `LibreChat ${tag} (${fresh.commit})` });

  git(["switch", "-c", branch, base]);
  // The branch's first commit is the old tree with the rebuilt base as its second parent: that is what gives the merge its base.
  const anchored = git(["commit-tree", `${base}^{tree}`, "-p", base, "-p", baseCommit, "-m", `chore(fork): record LibreChat ${record.tag} as the base of the merge\n\nSynthetic base rebuilt by deploy/fork/sync.mjs from ${UPSTREAM_RECORD}.`]).stdout;
  git(["reset", "--soft", anchored]);
  out(`on new branch ${branch}, from ${flags.from} at ${base.slice(0, 9)}`);

  const merged = git(["merge", "--no-ff", "--no-commit", "-m", `chore(fork): merge upstream LibreChat ${tag}`, incoming], { allowFail: true });
  const files = unmerged(git);
  if (merged.status !== 0 && files.length === 0) {
    git(["merge", "--abort"], { allowFail: true });
    undo();
    git(["branch", "-D", branch], { allowFail: true });
    throw new Refusal(`git merge failed without a conflict, and ${branch} was removed:\n${merged.stderr || merged.stdout}`);
  }
  writeFileSync(join(repo, UPSTREAM_RECORD), `${JSON.stringify({ repo: record.repo, tag, commit: fresh.commit, tree: fresh.tree }, null, 2)}\n`);
  git(["add", "--", UPSTREAM_RECORD]);
  if (files.length > 0) {
    conflictReport(ctx, branch, came, files, "git commit", "git merge --abort");
    return 2;
  }
  git(["commit", "--no-edit", "--quiet"]);
  out(`\n${branch} is ready: the merge of ${tag} is clean (${flags.from} itself is untouched).`);
  nextChecks(ctx, branch);
  return 0;
}

function pick(ctx) {
  const { git, repo, base, drop, url, flags, out } = ctx;
  const branch = flags.branch ?? `sync/pick-${flags.targets[0].slice(0, 7)}`;
  const { came, undo } = startBranch(ctx, branch);
  const changes = flags.targets.map((sha) => {
    const taken = takeCommit(git, url, sha);
    const parent = syntheticCommit(git, { tree: taken.parentTree, drop, message: `upstream parent of ${sha}` });
    return { sha, subject: taken.message.split("\n")[0], message: `${taken.message}\n\n(cherry picked from upstream commit ${sha})`, commit: syntheticCommit(git, { tree: taken.tree, drop, parent, message: taken.message }) };
  });
  git(["switch", "-c", branch, base]);
  out(`on new branch ${branch}, from ${flags.from} at ${base.slice(0, 9)}`);
  const remove = () => {
    git(["reset", "--hard", base], { allowFail: true });
    undo();
    git(["branch", "-D", branch], { allowFail: true });
  };
  for (const [i, change] of changes.entries()) {
    const picked = git(["cherry-pick", "--no-commit", change.commit], { allowFail: true });
    const files = unmerged(git);
    if (picked.status !== 0 && files.length === 0) {
      remove();
      throw new Refusal(`git cherry-pick of ${change.sha} failed without a conflict, and ${branch} was removed:\n${picked.stderr || picked.stdout}`);
    }
    if (files.length > 0) {
      writeFileSync(resolve(repo, git(["rev-parse", "--git-path", "MERGE_MSG"]).stdout), `${change.message}\n`);
      conflictReport(ctx, branch, came, files, "git commit --no-edit", "git reset --hard");
      const rest = changes.slice(i + 1).map((c) => c.sha);
      if (rest.length > 0) out(`Then take the rest: node deploy/fork/sync.mjs pick ${rest.join(" ")} --from ${branch} --branch ${branch}-next`);
      return 2;
    }
    if (git(["diff", "--cached", "--quiet"], { allowFail: true }).status === 0) {
      out(`${change.sha.slice(0, 9)} changes nothing here (already taken in, or only in paths this repo drops): skipped.`);
      continue;
    }
    git(["commit", "--quiet", "-m", change.message]);
    out(`picked ${change.sha.slice(0, 9)}: ${change.subject}`);
  }
  if (git(["rev-list", "--count", `${base}..HEAD`]).stdout === "0") {
    remove();
    out("Nothing to take in; the branch was removed.");
    return 0;
  }
  out(`\n${branch} is ready (${flags.from} itself is untouched).`);
  nextChecks(ctx, branch);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err.stack ?? String(err));
      process.exitCode = 1;
    },
  );
}
