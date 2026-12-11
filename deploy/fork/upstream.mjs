#!/usr/bin/env node
// Takes upstream LibreChat into `apps/librechat`, by merge, on a fresh branch (LOR-623, LOR-629).
//
//   node deploy/fork/upstream.mjs release [<tag>]            merge a release tag
//   node deploy/fork/upstream.mjs pick <sha>... | <PR>       cherry-pick upstream commits or a PR
//
//   <tag>   a `v*` upstream tag; omitted, the newest one (a release candidate sorts before its
//           final release). <PR> is `1234`, `#1234` or a github.com/danny-avila/LibreChat/pull URL.
//   --repo <path>          the checkout of this repo (default: the one this script is in)
//   --from <ref>           what the new branch starts from (default `origin/main`)
//   --branch <name>        the new branch (default `sync/<tag>`, `sync/pr-<n>`, `sync/<sha7>`)
//   --upstream-url <url>   only used when the `upstream` remote has to be added
//
// Upstream's tree is the root of its repository and ours is `apps/librechat`, so both modes pass
// `-X subtree=apps/librechat` to git: it shifts upstream's paths under the directory. That only
// lands correctly because the fork's whole history is in this repo (`deploy/fork/import.mjs`
// imports it with history, not squashed): the merge base of a release tag is a real upstream
// commit the fork once merged, so only what upstream changed since arrives, and the fork's own
// changes are never reverted.
//
// Never pushes and never touches `main`: it adds the `upstream` remote when it is missing
// (fetch-only, its push URL is a bogus string so `git push upstream` fails on the URL), fetches,
// switches the checkout to a new branch off `--from`, and merges or cherry-picks there. A
// conflict leaves the branch in progress with the conflicting files listed; an error that is
// not a conflict puts the checkout back where it was. Exit 0: clean, branch ready; 2: conflicts
// to resolve; 1: refused or failed. It prints the checks to run next, `docs/fork.md` ("Taking in
// upstream") is the how-to. Run it in a worktree of this repo, not in the checkout the live
// services run from: it switches branches and rewrites files under `apps/librechat`.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FORK_PREFIX, forkBaseTag } from "./base-tag.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
export const UPSTREAM_URL = "https://github.com/danny-avila/LibreChat.git";
export const PUSH_DISABLED = "DISABLED-never-push-to-upstream";
// Upstream's paths are the root of its repository: this shifts them under the fork's directory.
const SUBTREE = `subtree=${FORK_PREFIX}`;
const TAG_RE = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const PR_RE = /^(?:#|https:\/\/github\.com\/danny-avila\/LibreChat\/pull\/)?(\d+)\/?$/;

export const USAGE = `usage: upstream.mjs release [<tag>] | pick <sha>... | <PR number or URL>
       [--repo <path>] [--from <ref>] [--branch <name>] [--upstream-url <url>]`;

class Refusal extends Error {}

export function parseArgs(argv) {
  const flags = { mode: undefined, targets: [], repo: REPO_ROOT, from: "origin/main", branch: undefined, upstreamUrl: UPSTREAM_URL };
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
  [flags.mode, ...flags.targets] = rest;
  if (flags.mode !== "release" && flags.mode !== "pick") throw new Refusal(USAGE);
  if (flags.mode === "release") {
    if (flags.targets.length > 1) throw new Refusal(`release takes one tag\n${USAGE}`);
    const [tag] = flags.targets;
    if (tag !== undefined && !TAG_RE.test(tag)) throw new Refusal(`"${tag}" is not a v* release tag like v0.8.8 or v0.8.8-rc4`);
  } else {
    if (flags.targets.length === 0) throw new Refusal(`pick needs a commit sha or a PR\n${USAGE}`);
    const prs = flags.targets.filter((t) => PR_RE.test(t) && !SHA_RE.test(t));
    if (prs.length > 0 && flags.targets.length > 1) throw new Refusal(`a PR is taken on its own, not together with other targets\n${USAGE}`);
    for (const t of flags.targets) {
      if (!SHA_RE.test(t) && !PR_RE.test(t)) throw new Refusal(`"${t}" is neither a commit sha (7 to 40 hex digits) nor a PR number or URL`);
    }
  }
  return flags;
}

function makeGit(repo, out) {
  return (args, { allowFail = false, show = false } = {}) => {
    const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (show) {
      if (r.stdout) out(r.stdout.trimEnd());
      if (r.stderr) out(r.stderr.trimEnd());
    }
    if (r.status !== 0 && !allowFail) {
      throw new Refusal(`git ${args.join(" ")} failed:\n${(r.stderr || r.stdout || "").trim()}`);
    }
    return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim() };
  };
}

function ensureUpstream(git, url, out) {
  const urls = git(["remote", "get-url", "upstream"], { allowFail: true });
  if (urls.status === 0) return;
  git(["remote", "add", "upstream", url]);
  git(["remote", "set-url", "--push", "upstream", PUSH_DISABLED]);
  out(`added the fetch-only remote "upstream" -> ${url}`);
}

/** The newest `v*` tag by version, a `-rcN` sorting before its final release. */
function newestTag(git) {
  const listed = git(["-c", "versionsort.suffix=-rc", "-c", "versionsort.suffix=-beta", "tag", "-l", "v*", "--sort=-v:refname"]).stdout;
  const tag = listed.split("\n").find((t) => TAG_RE.test(t));
  if (!tag) throw new Refusal('no v* tag after "git fetch upstream --tags"');
  return tag;
}

function unmerged(git) {
  return git(["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);
}

function resolveBase(git, from) {
  const r = git(["rev-parse", "--verify", "--quiet", `${from}^{commit}`], { allowFail: true });
  if (r.status !== 0) throw new Refusal(`"${from}" does not name a commit in this checkout: fetch it (git fetch origin) or pass --from`);
  return r.stdout;
}

/** The commits a `pick` brings in, oldest first. */
function pickCommits(git, flags, out) {
  const [first] = flags.targets;
  const pr = SHA_RE.test(first) ? null : first.match(PR_RE)[1];
  if (!pr) {
    git(["fetch", "--quiet", "upstream"], { show: true });
    return flags.targets.map((t) => {
      let found = git(["rev-parse", "--verify", "--quiet", `${t}^{commit}`], { allowFail: true });
      if (found.status !== 0) {
        // GitHub serves a reachable commit by its full sha; an abbreviated one cannot be asked for.
        if (t.length === 40) git(["fetch", "--quiet", "upstream", t], { allowFail: true });
        found = git(["rev-parse", "--verify", "--quiet", `${t}^{commit}`], { allowFail: true });
      }
      if (found.status !== 0) throw new Refusal(`commit ${t} is not in upstream's branches: give its full 40-digit sha, or the PR number`);
      const sha = found.stdout;
      const parents = git(["rev-list", "--parents", "-n", "1", sha]).stdout.split(" ").length - 1;
      if (parents > 1) throw new Refusal(`${sha.slice(0, 9)} is a merge commit: pick the commits it brought in, or take a release`);
      return sha;
    });
  }
  git(["fetch", "--quiet", "upstream"], { show: true });
  git(["fetch", "--quiet", "upstream", `pull/${pr}/head`], { show: true });
  const head = git(["rev-parse", "FETCH_HEAD"]).stdout;
  const upstreamMain = git(["rev-parse", "--verify", "--quiet", "refs/remotes/upstream/main^{commit}"], { allowFail: true });
  if (upstreamMain.status !== 0) throw new Refusal("upstream/main is not fetched: cannot tell which commits belong to the PR");
  if (git(["merge-base", "--is-ancestor", head, upstreamMain.stdout], { allowFail: true }).status === 0) {
    throw new Refusal(`PR #${pr}'s head is already inside upstream/main (merged without a squash), so its own commits cannot be told from upstream's: pick them by sha (git log upstream/main --grep "#${pr}")`);
  }
  const mergeBase = git(["merge-base", head, upstreamMain.stdout]).stdout;
  const commits = git(["rev-list", "--reverse", "--no-merges", `${mergeBase}..${head}`]).stdout.split("\n").filter(Boolean);
  if (commits.length === 0) throw new Refusal(`PR #${pr} has no commits of its own over upstream/main`);
  out(`PR #${pr}: ${commits.length} commit(s) over upstream/main at ${mergeBase.slice(0, 9)}`);
  return commits;
}

function reportNext({ git, repo, base, branch, from, out, mode, tag }) {
  const count = git(["rev-list", "--count", `${base}..HEAD`]).stdout;
  out(`\n${branch} is ready: ${count} commit(s) over ${base.slice(0, 9)} (${from} itself is untouched).`);
  const changed = git(["diff", "--name-status", `${base}..HEAD`, "--", FORK_PREFIX]).stdout.split("\n").filter(Boolean);
  const touched = (name) => changed.some((l) => l.split(/\s+/).includes(`${FORK_PREFIX}/${name}`));
  const fork = join(repo, FORK_PREFIX);
  const steps = [];
  if (touched("package-lock.json")) steps.push("npm ci                  (package-lock.json changed)");
  steps.push("npm run frontend        (fails loudly; `docker build` ships the old UI when the client build breaks)");
  steps.push("npm run test:all        (or the specs of the areas the merge touched, docs/fork.md names the seams to keep)");
  out(`\nChecks to run next, in ${fork}:`);
  steps.forEach((s, i) => out(`  ${i + 1}. ${s}`));
  let baseTag = "<run deploy/fork/base-tag.mjs>";
  try {
    baseTag = forkBaseTag(repo);
  } catch (err) {
    out(`  (could not derive the base tag yet: ${String(err.message).split("\n")[0]})`);
  }
  if (mode === "release") {
    const described = git(["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"], { allowFail: true }).stdout;
    if (described !== tag) out(`  note: the nearest v* tag of this branch is ${described || "(none)"}, not ${tag}: the base image would be named for the wrong release`);
  }
  out(`  ${steps.length + 1}. build the base image, then grep a string you changed out of the served client chunk:`);
  out(`     node deploy/fork/base-image.mjs        (builds assistant-librechat:${baseTag})`);
  out(`\nThen land it: push ${branch} and open a PR into main (nothing here pushes for you).`);
  out("Workflow files upstream added under apps/librechat/.github/ are inert: GitHub reads the repository root only.");
}

export async function main(argv, out = console.log) {
  let flags;
  try {
    flags = parseArgs(argv);
    return run(flags, out);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    console.error(err.message);
    return 1;
  }
}

function run(flags, out) {
  const { repo, mode } = flags;
  const git = makeGit(repo, out);
  const top = git(["rev-parse", "--show-toplevel"], { allowFail: true });
  if (top.status !== 0) throw new Refusal(`${repo} is not a git checkout`);
  if (git(["status", "--porcelain", "--untracked-files=no"]).stdout !== "") {
    throw new Refusal(`${repo} has uncommitted changes to tracked files: commit or stash them first, this switches branches`);
  }
  const kind = git(["ls-tree", "HEAD", "--", FORK_PREFIX]).stdout;
  if (!kind || kind.startsWith("160000 ")) {
    throw new Refusal(`${FORK_PREFIX} is not a directory of this repo at HEAD (still the submodule?): node deploy/fork/import.mjs brings the fork in first`);
  }
  ensureUpstream(git, flags.upstreamUrl, out);
  // The trunk the branch starts from, as the remote has it now (best effort: a clone without
  // an `origin`, or offline, branches from what it has).
  if (flags.from === "origin/main") git(["fetch", "--quiet", "origin", "main"], { allowFail: true });
  const base = resolveBase(git, flags.from);

  let tag;
  let commits;
  let defaultBranch;
  if (mode === "release") {
    out("fetching upstream and its tags...");
    git(["fetch", "--quiet", "upstream", "--tags"], { show: true });
    tag = flags.targets[0] ?? newestTag(git);
    if (!flags.targets[0]) out(`newest upstream release tag: ${tag}`);
    const tagCommit = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { allowFail: true });
    if (tagCommit.status !== 0) throw new Refusal(`upstream has no tag ${tag}`);
    commits = [tagCommit.stdout];
    if (git(["merge-base", "--is-ancestor", tagCommit.stdout, base], { allowFail: true }).status === 0) {
      out(`${flags.from} already contains ${tag}; nothing to merge.`);
      return 0;
    }
    defaultBranch = `sync/${tag}`;
  } else {
    commits = pickCommits(git, flags, out);
    // Present either as an ancestor (it came in with a merge) or as the "-x" record of an
    // earlier pick: a cherry-pick has a new sha, so the ancestry check alone cannot see it.
    const present = (c) =>
      git(["merge-base", "--is-ancestor", c, base], { allowFail: true }).status === 0 ||
      git(["log", "-1", "--format=%H", "--fixed-strings", `--grep=(cherry picked from commit ${c})`, base]).stdout !== "";
    const fresh = commits.filter((c) => !present(c));
    if (fresh.length === 0) {
      out(`${flags.from} already contains ${commits.length === 1 ? "that commit" : "all of those commits"}; nothing to pick.`);
      return 0;
    }
    if (fresh.length < commits.length) out(`${commits.length - fresh.length} commit(s) are already in ${flags.from} and are skipped.`);
    commits = fresh;
    const pr = SHA_RE.test(flags.targets[0]) ? null : flags.targets[0].match(PR_RE)[1];
    defaultBranch = pr ? `sync/pr-${pr}` : `sync/${commits[0].slice(0, 7)}`;
  }

  const branch = flags.branch ?? defaultBranch;
  if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true }).status === 0) {
    throw new Refusal(`branch ${branch} already exists: delete it (git branch -D ${branch}) or pass --branch`);
  }
  const symbolic = git(["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true });
  const came = symbolic.status === 0 ? ["switch", symbolic.stdout] : ["switch", "--detach", git(["rev-parse", "HEAD"]).stdout];
  git(["switch", "-c", branch, base]);
  out(`on new branch ${branch}, from ${flags.from} at ${base.slice(0, 9)}`);

  const result =
    mode === "release"
      ? git(["merge", "--no-ff", "-X", SUBTREE, "-m", `chore(upstream): merge ${tag}`, commits[0]], { allowFail: true, show: true })
      : git(["cherry-pick", "-x", "-X", SUBTREE, ...commits], { allowFail: true, show: true });
  const files = result.status === 0 ? [] : unmerged(git);
  if (result.status !== 0 && files.length === 0) {
    git([mode === "release" ? "merge" : "cherry-pick", "--abort"], { allowFail: true });
    git(came, { allowFail: true });
    git(["branch", "-D", branch], { allowFail: true });
    throw new Refusal(`${mode === "release" ? "git merge" : "git cherry-pick"} failed without a conflict, and ${branch} was removed:\n${result.stderr || result.stdout}`);
  }
  if (files.length > 0) {
    const finish = mode === "release" ? "git commit" : "git cherry-pick --continue";
    const abort = mode === "release" ? "git merge --abort" : "git cherry-pick --abort";
    out(`\nCONFLICTS in ${files.length} file(s), the branch is left in progress:`);
    files.forEach((f) => out(`  ${f}`));
    out(`\nResolve them in ${repo}, then \`git add\` each file and run \`${finish}\`.`);
    out(`To give up: \`${abort}\`, \`git switch ${symbolic.status === 0 ? symbolic.stdout : flags.from}\`, \`git branch -D ${branch}\`. ${flags.from} is untouched either way.`);
    out("When a conflicted hunk is one of this fork's own seams, docs/fork.md says which one to keep. After the resolution, run the checks listed for a clean run (npm run frontend, npm run test:all).");
    return 2;
  }
  reportNext({ git, repo, base, branch, from: flags.from, out, mode, tag });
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
