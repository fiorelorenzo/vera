#!/usr/bin/env node
// Brings the LibreChat fork into `apps/librechat` as plain files WITH its history (LOR-629), and
// takes a newer fork tip in later. Repeatable: run it again at the fork's `product` tip.
//
//   node deploy/fork/import.mjs --from <url|path> [--ref <ref>] [--prefix <dir>]
//
//   --from <url|path>   the fork repository (required: the one the submodule pointed at)
//   --ref <ref>         the branch or commit to take (default `product`)
//   --prefix <dir>      where the files live (default `apps/librechat`)
//
// Two states of the current checkout, both ending in a merge commit whose second parent is the
// fork tip, so the fork's whole history (and the upstream release tags inside it) is reachable
// from this repo:
//
//   1. `<prefix>` is still a gitlink (the submodule). The submodule is removed in one commit,
//      then the fork lands as `git merge -s ours --allow-unrelated-histories` plus
//      `git read-tree --prefix=<prefix>/`, which is what `git subtree add` does without
//      `--squash`. NOT squashed on purpose: `deploy/fork/upstream.mjs` later merges an upstream
//      tag with `-X subtree=<prefix>`, and that merge needs a real merge base (the fork's own
//      commits descend from upstream's). A squash import has none, so its first upstream merge
//      would see every upstream line as new and revert our changes.
//   2. `<prefix>` is already a directory of this repo. The new tip is merged with
//      `-X subtree=<prefix>`: its merge base is the tip taken last time, so only what the fork
//      changed since arrives, and whatever this repo changed under `<prefix>` meanwhile stays.
//
// Run it in a worktree of this repo on its own branch, never in the checkout the live services
// run from: state 1 deletes the submodule's working copy and both states rewrite 5,000 files.
// Exit 0: done; 2: a merge conflict (state 2 only) left in progress; 1: refused or failed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
export const DEFAULT_PREFIX = "apps/librechat";
export const USAGE = "usage: import.mjs --from <url|path> [--ref <ref>] [--prefix <dir>] [--repo <path>]";

class Refusal extends Error {}

export function parseArgs(argv) {
  const flags = { from: undefined, ref: "product", prefix: DEFAULT_PREFIX, repo: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Refusal(`${a} needs a value\n${USAGE}`);
      return argv[++i];
    };
    if (a === "--from") flags.from = value();
    else if (a === "--ref") flags.ref = value();
    else if (a === "--prefix") flags.prefix = value().replace(/\/+$/, "");
    else if (a === "--repo") flags.repo = resolve(value());
    else throw new Refusal(`unknown argument ${a}\n${USAGE}`);
  }
  if (!flags.from) throw new Refusal(`--from is required: the fork repository to import (the URL the submodule pointed at)\n${USAGE}`);
  if (!flags.prefix || flags.prefix.startsWith("/") || flags.prefix.includes("..")) {
    throw new Refusal(`--prefix must be a relative path inside the repo, got "${flags.prefix}"`);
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

/** `gitlink`, `directory` or `absent`: what `<prefix>` is at HEAD. */
export function prefixKind(git, prefix) {
  const r = git(["ls-tree", "HEAD", "--", prefix]).stdout;
  if (!r) return "absent";
  return r.startsWith("160000 ") ? "gitlink" : "directory";
}

export function main(argv, out = console.log) {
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

function run({ from, ref, prefix, repo }, out) {
  const git = makeGit(repo, out);
  const top = git(["rev-parse", "--show-toplevel"], { allowFail: true });
  if (top.status !== 0) throw new Refusal(`${repo} is not a git checkout`);
  if (git(["status", "--porcelain", "--untracked-files=no"]).stdout !== "") {
    throw new Refusal("the checkout has uncommitted changes to tracked files: commit or stash them first");
  }
  const kind = prefixKind(git, prefix);
  if (kind === "absent") throw new Refusal(`${prefix} does not exist at HEAD: nothing to import over`);

  out(`fetching ${ref} from ${from}...`);
  git(["fetch", "--quiet", "--no-tags", from, ref], { show: true });
  const tip = git(["rev-parse", "FETCH_HEAD^{commit}"]).stdout;
  const short = tip.slice(0, 9);
  const subject = git(["show", "-s", "--format=%s", tip]).stdout;

  if (git(["merge-base", "--is-ancestor", tip, "HEAD"], { allowFail: true }).status === 0) {
    out(`HEAD already contains the fork at ${short}; nothing to import.`);
    return 0;
  }

  if (kind === "gitlink") return importFirst({ git, repo, prefix, tip, short, subject, out });
  return importLater({ git, prefix, tip, short, subject, out });
}

function importFirst({ git, repo, prefix, tip, short, subject, out }) {
  const dir = join(repo, prefix);
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Refusal(
      `${prefix} is a checked-out submodule here (its working copy is not empty): run this in a fresh worktree of the repo, where the submodule was never initialised`,
    );
  }
  const pin = git(["ls-tree", "HEAD", "--", prefix]).stdout.split(/\s+/)[2];
  git(["rm", "-q", "-f", "--", prefix]);
  git(["commit", "-q", "-m", `chore(fork): drop the ${prefix} submodule\n\nThe fork comes in as plain files with its history in the next commit (LOR-629). The gitlink pinned ${pin}.`]);
  out(`removed the ${prefix} gitlink (it pinned ${pin.slice(0, 9)})`);

  git(["merge", "-s", "ours", "--no-commit", "--allow-unrelated-histories", tip], { show: true });
  git(["read-tree", `--prefix=${prefix}/`, "-u", tip]);
  git([
    "commit",
    "-q",
    "-m",
    `chore(fork): import the LibreChat fork into ${prefix} with its history\n\n` +
      `Fork tip ${tip} (${subject}).\n\n` +
      "Not a squash: the fork's commits are the merge base of every later upstream merge " +
      "(`node deploy/fork/upstream.mjs release <tag>`, which merges with `-X subtree=" + prefix + "`).",
  ]);
  const tree = git(["rev-parse", `HEAD:${prefix}`]).stdout;
  const files = git(["ls-tree", "-r", "--name-only", "HEAD", "--", prefix]).stdout.split("\n").length;
  out(`imported the fork at ${short} into ${prefix}: ${files} files, tree ${tree.slice(0, 12)}`);
  const same = git(["rev-parse", `${tip}^{tree}`]).stdout === tree;
  out(same ? `the imported tree is identical to the fork's tree at ${short}` : "WARNING: the imported tree differs from the fork's tree");
  return same ? 0 : 1;
}

function importLater({ git, prefix, tip, short, subject, out }) {
  const base = git(["merge-base", "HEAD", tip], { allowFail: true });
  if (base.status !== 0 || !base.stdout) {
    throw new Refusal(`HEAD and the fork at ${short} share no history: ${prefix} was not imported by this script (or its history was squashed), so there is nothing to merge against`);
  }
  out(`merging the fork at ${short} (${subject}) over the tip taken last time, ${base.stdout.slice(0, 9)}`);
  const merged = git(["merge", "--no-ff", "-X", `subtree=${prefix}`, "-m", `chore(fork): take the fork's product at ${short}`, tip], { allowFail: true, show: true });
  if (merged.status === 0) return 0;
  const files = git(["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);
  if (files.length === 0) {
    git(["merge", "--abort"], { allowFail: true });
    throw new Refusal(`git merge failed without a conflict:\n${merged.stderr || merged.stdout}`);
  }
  out(`\nCONFLICTS in ${files.length} file(s), the merge is left in progress:`);
  files.forEach((f) => out(`  ${f}`));
  out("\nResolve them, `git add` each file and run `git commit`; or give up with `git merge --abort`.");
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err.stack ?? String(err));
    process.exitCode = 1;
  }
}
