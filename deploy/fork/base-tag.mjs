#!/usr/bin/env node
// The one place the fork's base image tag is derived (`docs/develop/fork.md`, "Building the image"):
//
//   <upstream-tag>-product.<yyyymmddHHMM>.<tree7>        e.g. v0.8.8-rc3-product.202610191432.a1b2c3d
//
// - `<upstream-tag>`: the upstream release the fork is on, as `deploy/fork/upstream.json` records it at
//   the ref (`sync.mjs` rewrites it with each release it merges). It names the release the line is
//   based on, not a promise that nothing newer from upstream was merged in.
// - `<yyyymmddHHMM>`: the committer time, in UTC, of the last commit that changed
//   `apps/librechat`: the time of the source, not of the build, and not of whatever
//   unrelated commit of this repo happens to be HEAD, so one source always gets one tag.
// - `<tree7>`: the first seven characters of the git tree hash of `apps/librechat` at the ref: the
//   content itself, the same value the image's `org.opencontainers.image.revision` label
//   carries (`deploy/fork/base-image.mjs`), and the boot job checks the base against it.
//
// No patch count anywhere. A tag is sortable with a version sort (`sort -V`), the
// timestamp ordering two sources of one upstream release and the upstream tag ordering
// releases; the tags built before 2026-10-19 (`<upstream-tag>-product.<n>`, `<n>` the number
// of commits over the tag, `v0.8.8-rc3-product.57` the last one) have a small `<n>`, so they
// sort before every dated tag of the same release, and stay valid names to roll back to: no
// code here parses a tag back apart. A tag whose last part is a commit sha, not a tree
// (`...-product.202610191432.fc22435`, built from the fork repo before it moved into this one), stays valid too.
//
// `node deploy/fork/base-tag.mjs [<ref>]` prints the tag of this repo at `<ref>` (default
// `HEAD`), which is what the build command in docs/develop/fork.md interpolates.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** `YYYYMMDDHHMM` of a unix timestamp, in UTC. */
export function utcStamp(epochSeconds) {
  const d = new Date(epochSeconds * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

/** The base tag shape, from its three parts (`sha` is the tree hash prefix). Pure, so the format is tested without a repo. */
export function formatBaseTag({ upstreamTag, epochSeconds, sha }) {
  return `${upstreamTag}-product.${utcStamp(epochSeconds)}.${sha}`;
}

export const FORK_PREFIX = "apps/librechat";
/** Where the upstream release the fork is on is recorded: `{ repo, tag, commit, tree }`. */
export const UPSTREAM_RECORD = "deploy/fork/upstream.json";

function git(repoDir, args, what) {
  const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git -C ${repoDir} ${args.join(" ")} failed (${what}): ${(r.stderr || "").trim()}`);
  }
  return r.stdout.trim();
}

/** The git tree hash of the fork's directory at `ref`: what the base image is built from. */
export function forkTree(repoDir, ref = "HEAD", prefix = FORK_PREFIX) {
  return git(repoDir, ["rev-parse", "--verify", `${ref}:${prefix}`], `the tree of ${prefix}`);
}

/** The upstream release record at `ref` in the repo checkout `repoDir`. */
export function readUpstreamRecord(repoDir, ref = "HEAD") {
  const record = JSON.parse(git(repoDir, ["show", `${ref}:${UPSTREAM_RECORD}`], `the upstream record ${UPSTREAM_RECORD}`));
  for (const key of ["repo", "tag", "commit", "tree"]) {
    if (typeof record[key] !== "string" || record[key] === "") throw new Error(`${UPSTREAM_RECORD} at ${ref} has no "${key}"`);
  }
  return record;
}

/** The base tag of `ref` (default `HEAD`) in the repo checkout `repoDir`. */
export function forkBaseTag(repoDir, ref = "HEAD", prefix = FORK_PREFIX) {
  const upstreamTag = readUpstreamRecord(repoDir, ref).tag;
  const tree = forkTree(repoDir, ref, prefix);
  const epoch = git(repoDir, ["log", "-1", "--format=%ct", ref, "--", prefix], `the last commit that changed ${prefix}`);
  if (!epoch) throw new Error(`no commit at ${ref} changed ${prefix}`);
  return formatBaseTag({ upstreamTag, epochSeconds: Number(epoch), sha: tree.slice(0, 7) });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const [ref] = process.argv.slice(2);
    console.log(forkBaseTag(REPO_ROOT, ref));
  } catch (err) {
    console.error(err.message ?? String(err));
    process.exitCode = 1;
  }
}
