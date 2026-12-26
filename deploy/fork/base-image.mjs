#!/usr/bin/env node
// Builds the fork's base image from `apps/librechat` of this checkout, and is the one
// place that says which source an image was built from.
//
//   node deploy/fork/base-image.mjs [--ensure] [--prune] [--no-release-tag] [--push <registry> [--source <repository url>]]
//
// The image is labelled `org.opencontainers.image.revision=<tree hash of apps/librechat at
// HEAD>` and tagged
//   - `vera-librechat:src-<tree12>`: a name that is a function of the source, the cache key
//     the boot and det jobs look the base up by (`sourceImage`), and
//   - `vera-librechat:<base tag>` (`base-tag.mjs`), the name a deployment and the overlay build use,
//     unless `--no-release-tag` (CI's depth-one checkout cannot date the source).
//
// `--ensure` builds only when no image tagged `src-<tree12>` carries that tree in its label: the
// 7-minute `npm ci` plus `npm run frontend` build (docs/develop/fork.md) is then paid once per source
// and never for a change that does not touch `apps/librechat`. `--prune` removes `src-*` tags of
// images older than a week. A working copy that differs from HEAD under `apps/librechat` is
// refused, because the label would then name a tree the image was not built from. It also fails
// when `/app/client/dist/assets` is empty in the image, whatever `docker build` said.
//
// `--push <registry>` publishes the base the way a release names it, `<registry>/librechat:<base tag>`
// (linux/amd64: the platform of the machine that built it), and prints `pushed <ref>@<digest>` as its last line. The pushed image is the built one plus a label layer,
// `org.opencontainers.image.source=<--source>`, which is what links a GHCR package to its repository (so that the
// repository's own workflows may read it with their `GITHUB_TOKEN`); the push logs in with whatever `docker` is logged in with.
//
//   node deploy/fork/base-image.mjs --published <registry>
//
// prints `published <ref>@<digest>` when `<registry>/librechat:<base tag>` already carries this checkout's tree in its revision label, and
// nothing when it does not (or the registry cannot say): the release publisher then neither streams nor pushes a base it already has.
// It asks the registry's API with `VERA_REGISTRY_USER` and `VERA_REGISTRY_TOKEN`, never `docker`'s own login.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOfPush } from "../../src/install/update/publish.mjs";
import { createRegistry } from "../../src/install/update/registry.mjs";
import { FORK_PREFIX, forkBaseTag, forkTree } from "./base-tag.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const IMAGE_REPO = "vera-librechat";

/** The label a base image carries to say which source it was built from: the git tree hash of
 * `apps/librechat`. `docker build` does not set it by itself. */
export const REVISION_LABEL = "org.opencontainers.image.revision";

/** The label that says which `/app/mcp` lockfile a base image carries (`deploy/overlay/mcp`, the fork Dockerfile's `mcp-pins`). */
export const MCP_LABEL = "com.vera.mcp-lock";

/** What `MCP_LABEL` holds for the checkout at `repoRoot`. */
export const mcpLock = (repoRoot = REPO_ROOT) => createHash("sha256").update(readFileSync(join(repoRoot, "deploy/overlay/mcp/package-lock.json"))).digest("hex");

/** The tag a base built from `tree` always has, whatever else it is called. */
export function sourceImage(tree) {
  return `${IMAGE_REPO}:src-${tree.slice(0, 12)}`;
}

/** The base image for the checkout at `repoRoot`: the one the boot and det jobs run on. */
export function defaultBaseImage(repoRoot = REPO_ROOT) {
  return sourceImage(forkTree(repoRoot));
}

function docker(args, { allowFail = false } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0 && !allowFail) throw new Error(`docker ${args.join(" ")} failed:\n${(r.stderr || r.stdout || "").trim()}`);
  return { status: r.status, stdout: (r.stdout || "").trim() };
}

/** The revision label of a local image, or `null` when there is no such image. */
export function imageRevision(ref, label = REVISION_LABEL) {
  const r = docker(["image", "inspect", "-f", `{{index .Config.Labels "${label}"}}`, ref], { allowFail: true });
  return r.status === 0 ? r.stdout : null;
}

/** The built client must be in the image: a frontend build that failed has shipped an image with
 * no `client/dist` before (the Dockerfile now fails the build too; this is the check from outside,
 * on whatever image carries the tag, including one built earlier). */
export function assertClientDist(ref) {
  const r = docker(["run", "--rm", "--entrypoint", "sh", ref, "-c", 'test -n "$(ls /app/client/dist/assets 2>/dev/null)"'], { allowFail: true });
  if (r.status !== 0) throw new Error(`${ref} has no built client: /app/client/dist/assets is missing or empty (the frontend build failed or was skipped)`);
}

export function parseArgs(argv) {
  const usage = "usage: base-image.mjs [--ensure] [--prune] [--no-release-tag] [--push <registry> [--source <repository url>]]";
  const flags = { ensure: false, prune: false, releaseTag: true, push: null, source: null };
  const value = (i, name) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${name} needs a value\n${usage}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ensure") flags.ensure = true;
    else if (a === "--prune") flags.prune = true;
    else if (a === "--no-release-tag") flags.releaseTag = false;
    else if (a === "--push") flags.push = pushPrefix(value(i++, a));
    else if (a === "--source") flags.source = value(i++, a);
    else throw new Error(`unknown argument ${a}\n${usage}`);
  }
  if (flags.source && !flags.push) throw new Error(`--source only means something with --push\n${usage}`);
  if (flags.push && !flags.releaseTag) throw new Error(`--push publishes the release tag: it cannot be combined with --no-release-tag\n${usage}`);
  return flags;
}

/** The registry prefix a push publishes under, with no trailing slash. */
export function pushPrefix(registry) {
  const prefix = String(registry).replace(/\/+$/, "");
  if (!prefix) throw new Error("--push needs a registry prefix (ghcr.io/<owner>)");
  return prefix;
}

/** What a release names the head's base image: `<registry>/librechat:<base tag>`. */
export function registryRef(prefix, baseTag) {
  return `${pushPrefix(prefix)}/librechat:${baseTag}`;
}

/** The label layer the pushed image carries over the built one: the repository the package belongs to (a Dockerfile value has no newline, quote, `$` or backslash). */
export function relabelDockerfile(from, source) {
  if (/[\n\r$"\\]/.test(source)) throw new Error(`--source ${JSON.stringify(source)} has a character a Dockerfile would read as syntax`);
  return `FROM ${from}\nLABEL org.opencontainers.image.source="${source}"\n`;
}

/** Tags the built image for the registry (with the source label when there is one), pushes it, and returns `<ref>@<digest>` of what the registry answered. */
function push({ prefix, baseTag, from, source }) {
  const ref = registryRef(prefix, baseTag);
  if (source) {
    const built = spawnSync("docker", ["build", "-q", "-t", ref, "-"], { input: relabelDockerfile(from, source), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    if (built.status !== 0) throw new Error(`labelling ${from} as ${ref} failed:\n${(built.stderr || built.stdout || "").trim()}`);
  } else docker(["tag", from, ref]);
  const pushed = spawnSync("docker", ["push", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (pushed.status !== 0) throw new Error(`docker push ${ref} failed:\n${(pushed.stderr || pushed.stdout || "").trim().split("\n").slice(-3).join("\n")}`);
  return `${ref}@${digestOfPush(`${pushed.stdout}${pushed.stderr}`)}`;
}

/**
 * The base this checkout's release would push, when the registry already has it: `<ref>@<digest>` of `<prefix>/librechat:<base tag>` if that image's revision label is
 * `tree`, else null. The base tag names the source (`base-tag.mjs`), so a release whose `apps/librechat` did not change finds the base of an earlier one here; a tag that
 * names another tree (a rebuilt history) is not taken. A registry that cannot answer is the same as one that does not have it: the base is then pushed as before.
 */
export async function publishedBase({ prefix, baseTag, tree, user, token, fetch: fetchImpl = fetch, log = () => {} }) {
  let found;
  try {
    found = await createRegistry({ registry: pushPrefix(prefix), user, token, fetch: fetchImpl }).labelsOf("librechat", baseTag);
  } catch (err) {
    log(`${registryRef(prefix, baseTag)} is not in the registry (${err.message})`);
    return null;
  }
  if (found.labels?.[REVISION_LABEL] !== tree) {
    log(`${registryRef(prefix, baseTag)} is in the registry, built from another tree (${found.labels?.[REVISION_LABEL] || "no revision label"})`);
    return null;
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(found.digest ?? "")) return null;
  return `${registryRef(prefix, baseTag)}@${found.digest}`;
}

function dirty(repoRoot) {
  const r = spawnSync("git", ["-C", repoRoot, "status", "--porcelain", "--", FORK_PREFIX], { encoding: "utf8" });
  return r.stdout.trim();
}

function prune() {
  const old = docker(["image", "ls", "--filter", `reference=${IMAGE_REPO}:src-*`, "--filter", "until=168h", "--format", "{{.Repository}}:{{.Tag}}"]).stdout;
  for (const ref of old.split("\n").filter(Boolean)) {
    if (docker(["rmi", ref], { allowFail: true }).status === 0) console.log(`pruned ${ref}`);
  }
}

export function main(argv, repoRoot = REPO_ROOT) {
  const flags = parseArgs(argv);
  const changed = dirty(repoRoot);
  if (changed) throw new Error(`${FORK_PREFIX} differs from HEAD, so the label would name a tree the image was not built from:\n${changed}`);
  const tree = forkTree(repoRoot);
  const src = sourceImage(tree);
  const tags = [src];
  let baseTag = null;
  if (flags.releaseTag) {
    baseTag = forkBaseTag(repoRoot);
    tags.push(`${IMAGE_REPO}:${baseTag}`);
  }

  const mcp = mcpLock(repoRoot);
  if (flags.ensure && imageRevision(src) === tree && imageRevision(src, MCP_LABEL) === mcp) {
    console.log(`${src} is already built from tree ${tree.slice(0, 12)}`);
    for (const t of tags.slice(1)) docker(["tag", src, t]);
  } else {
    console.log(`building ${tags.join(" + ")} from tree ${tree}`);
    const args = ["build", "--label", `${REVISION_LABEL}=${tree}`, "--label", `${MCP_LABEL}=${mcp}`, "--build-context", `mcp-pins=${join(repoRoot, "deploy/overlay/mcp")}`];
    for (const t of tags) args.push("-t", t);
    args.push(join(repoRoot, FORK_PREFIX));
    const r = spawnSync("docker", args, { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`docker build exited ${r.status}`);
  }
  assertClientDist(src);
  console.log(`${src}: /app/client/dist/assets is not empty`);
  if (flags.prune) prune();
  if (flags.push) console.log(`pushed ${push({ prefix: flags.push, baseTag, from: src, source: flags.source })}`);
  return tags;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  try {
    if (argv[0] === "--published") {
      if (argv.length !== 2) throw new Error("usage: base-image.mjs --published <registry>");
      const ref = await publishedBase({
        prefix: argv[1],
        baseTag: forkBaseTag(REPO_ROOT),
        tree: forkTree(REPO_ROOT),
        user: process.env.VERA_REGISTRY_USER,
        token: process.env.VERA_REGISTRY_TOKEN,
        log: (line) => console.error(line),
      });
      if (ref) console.log(`published ${ref}`);
    } else main(argv);
  } catch (err) {
    console.error(err.message ?? String(err));
    process.exitCode = 1;
  }
}
