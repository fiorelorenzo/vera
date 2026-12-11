#!/usr/bin/env node
// `node deploy/overlay/build.mjs --tenant <id> [--base <image>] [--tag <tag>] [--repo <path>]
// [--platform <arch|both>] [--push [--registry <prefix>]] [--state-dir <dir>] [--dry-run]` (LOR-376):
// renders one tenant's brand into `deploy/overlay/build/` (gitignored), then builds the overlay
// image on top of the fork's own base (`docs/fork.md`: the fork holds code, this holds brand and
// config, the tenant file holds the values). Never shells out to `docker build` for the fork
// itself - that is the base's own multi-minute step (`deploy/fork/base-image.mjs`; its registry
// publishing is not wired yet: `--base` names a locally built tag, `docs/fork.md`) - only for
// this thin layer on top of an image.
//
// `--platform` (LOR-415) routes the build through `docker buildx build`: one arch builds and
// `--load`s the result, so an EC2 (arm64, Graviton) overlay can be stamped from an amd64 build
// host under qemu; `both` builds both arches in one invocation and can only export a push. `--push`
// publishes the same tag under `<registry>/assistant-<tenant>`, where `<registry>` is the install
// setting `ASSISTANT_REGISTRY` (a registry prefix such as `ghcr.io/<owner>`; `--registry` overrides
// it, and there is no default: publishing without one is refused). `--push-repo` names the whole
// repository instead (a `localhost:` registry is how this file's own tests exercise the push
// path). The state `image` file then records the registry ref, the name a fresh host can pull.
// Without either flag the flow is unchanged: a plain local `docker build` and a local tag.
//
// `--dry-run` still renders for real (the render step is what LOR-376's own tests and this
// issue's acceptance check), it only prints the `docker build` command instead of running it.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { forkBaseTag } from "../fork/base-tag.mjs";
import { stageBrowserGuard, stageConnect, stageMcpPackages, stageStdioPackages } from "./stage.mjs";
import { loadTenant } from "../../packages/core/tenant.mjs";
import { loadInstallEnv, tenantDirFor } from "../../packages/core/install.mjs";
import { renderAvatars } from "../../packages/core/brand/render-avatars.mjs";
import { renderBrand } from "../../packages/core/brand/render-brand.mjs";
import { renderLegal } from "../../packages/core/render-legal.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");

function usage() {
  return "usage: build.mjs --tenant <id> [--base <image>] [--tag <tag>] [--repo <path>] [--platform <arch|both>] [--push] [--registry <prefix>] [--state-dir <dir>] [--dry-run]";
}

export function parseArgs(argv) {
  const flags = {
    tenant: undefined,
    base: undefined,
    tag: undefined,
    repo: REPO_ROOT,
    platform: undefined,
    push: false,
    pushRepo: undefined,
    registry: undefined,
    stateDir: undefined,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--tenant":
        flags.tenant = argv[++i];
        break;
      case "--base":
        flags.base = argv[++i];
        break;
      case "--tag":
        flags.tag = argv[++i];
        break;
      case "--repo":
        flags.repo = argv[++i];
        break;
      case "--platform":
        flags.platform = argv[++i];
        break;
      case "--push":
        flags.push = true;
        break;
      case "--push-repo":
        flags.pushRepo = argv[++i];
        break;
      case "--registry":
        flags.registry = argv[++i];
        break;
      case "--state-dir":
        flags.stateDir = argv[++i];
        break;
      case "--dry-run":
        flags.dryRun = true;
        break;
      default:
        throw new Error(`unknown argument "${arg}"\n${usage()}`);
    }
  }
  if (!flags.tenant) throw new Error(`--tenant is required\n${usage()}`);
  if (flags.platform && !/^(?:linux\/)?(?:amd64|arm64|both)$/.test(flags.platform)) {
    throw new Error(`--platform must be "amd64", "arm64" or "both" (got "${flags.platform}")`);
  }
  if (flags.platform === "both" && !flags.push) {
    throw new Error(`--platform both needs --push: a multi-arch build has no single local image to load, so its only honest output is the pushed manifest list\n${usage()}`);
  }
  if (flags.pushRepo && !flags.push) {
    throw new Error(`--push-repo only means something with --push\n${usage()}`);
  }
  if (flags.registry && !flags.push) {
    throw new Error(`--registry only means something with --push\n${usage()}`);
  }
  return flags;
}

// Registry conventions LOR-415: the fork's base image publishes as `<registry>/librechat:<base tag>`
// and a tenant's overlay as `<registry>/assistant-<tenant>`, both private (a package created by a
// workflow on a private repo starts private). `<registry>` is an install setting, never a constant
// of this repo: `--registry`, else `ASSISTANT_REGISTRY` (which is what `.github/workflows/images.yml`
// sets), else nothing, and a push with nothing is refused. `--base`/`--push-repo` redirect either
// side, and a `localhost:` registry is exactly how a push gets exercised without an account.

/** The registry prefix a push publishes under: `--registry`, else `ASSISTANT_REGISTRY`, no trailing
 * slash, or `null` when neither is set. */
export function registryPrefix(flags, env = process.env) {
  const prefix = flags.registry ?? env.ASSISTANT_REGISTRY;
  return prefix ? prefix.replace(/\/+$/, "") : null;
}

/** The registry form of a local tag: swap the repository, keep the tag. Overlay tags always
 * carry exactly one colon after the repo (`assistant-librechat:<base>-<tenant>.<m>`,
 * `docs/overlay.md`), so the pushed name keeps the same base+tenant+sequence convention. */
export function registryRef(pushedRepo, localTag) {
  return `${pushedRepo}:${localTag.slice(localTag.lastIndexOf(":") + 1)}`;
}

/** Derive the base name (`<upstream-tag>-product.<yyyymmddHHMM>.<tree7>`, or an older
 * `<upstream-tag>-product.<n>`, `deploy/fork/base-tag.mjs`) from a `--base` ref with no
 * upstream tags to hand: everything after the LAST colon, so a registry carrying a port
 * (`localhost:5999/librechat:<tag>`, the shape this file's tests push to) still yields the tag
 * and not `5999/librechat:<tag>`. A `@sha256:` digest ref is not a supported `--base` shape.
 * A CI runner's checkout of THIS repo cannot run `forkBaseTag` - the `v*` release tags live on
 * the `upstream` remote, and `origin` alone carries none (`docs/fork.md`) - so CI
 * passes the full `--base` ref and the name is read back out of it. */
export function tagOfRef(ref) {
  return ref.slice(ref.lastIndexOf(":") + 1);
}

/** `assistant-librechat:<forkBaseTag>-<tenant>.<m>`, `m` one past the highest tag already built
 * for this exact base+tenant pair - so rebuilding after a brand-only tweak (no fork change)
 * never collides with, or silently reuses, a tag `docker compose` might already be pinned to.
 * With `pushRepo` (LOR-415) `m` also counts that registry's own tags for the same base+tenant
 * suffix, through `gh api` (the package of `<owner>/assistant-<t>` is named
 * `assistant-<t>`, the repo's last path segment): once CI has published `.2` for a base, a box
 * holding no local copy of it must not build its own `.2`. Any failure in the probe - no `gh`,
 * no credential, a package that does not exist yet, a push target outside GitHub - degrades to
 * counting local tags only, which is exactly the pre-LOR-415 rule. */
function nextTag(baseTag, tenantId, pushRepo) {
  const suffix = `${baseTag}-${tenantId}.`;
  const prefix = `assistant-librechat:${suffix}`;
  const result = spawnSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"], { encoding: "utf8" });
  const lines = result.status === 0 ? result.stdout.split("\n") : [];
  let max = 0;
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const n = Number(line.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  if (pushRepo) {
    // Owner is the path segment after the registry host; the users/ endpoint is the one that
    // reads the package of a personal account. On a workstation the probe often degrades by
    // design (the host gh token may carry no read:packages scope - checked 2026-09-22, a bare
    // `gh api /users/<owner>/packages` 403s asking for exactly that): the local count is then
    // what such a build uses, and CI's own GITHUB_TOKEN (packages: write, which does read the
    // package once it is linked to the repo) is where the registry-side count actually applies.
    const owner = pushRepo.split("/")[1] ?? "";
    const pkg = pushRepo.slice(pushRepo.lastIndexOf("/") + 1);
    const listed = spawnSync(
      "gh",
      ["api", `users/${owner}/packages/container/${pkg}/versions`, "--paginate", "--jq", ".[].metadata.tags[]?.name"],
      { encoding: "utf8" },
    );
    if (listed.status === 0) {
      for (const tag of listed.stdout.split("\n").map((line) => line.trim())) {
        if (!tag.startsWith(suffix)) continue;
        const n = Number(tag.slice(suffix.length));
        if (Number.isInteger(n) && n > max) max = n;
      }
    }
  }
  return `${prefix}${max + 1}`;
}

/** The docker/docker-buildx argv for one overlay build (LOR-415). Three shapes:
 *   - no `--platform`: exactly the plain local `docker build` that has always been the default. With
 *     `--push` the registry name rides along as a second `-t`, and `main` daemon-pushes it
 *     after the build (plain `docker build` has no `--push` of its own).
 *   - `--platform amd64|arm64`: `docker buildx build --platform linux/<arch> --load`, so an
 *     arm64 (EC2, Graviton) overlay can be stamped on an amd64 host under qemu and still
 *     land in the local daemon. qemu runs this layer's pure-`node` patch steps fine (measured
 *     2026-09-22: `RUN node` on linux/arm64 under qemu-aarch64 printed and compressed); it is
 *     the fork's own `npm ci` base build that SIGILLs under qemu, which is why the base stays
 *     native-per-arch - upstream's own `docker-publish.yml` header says the same about its
 *     images ("Building linux/arm64 on an amd64 runner needs QEMU, measured 5-6x slower").
 *     `--push` here goes through buildx's own `--push`, tagging both names in one invocation.
 *   - `--platform both` (needs `--push`): one buildx invocation for both arches, exported
 *     `--push` only, tagging only the registry name - a manifest list is published the moment
 *     it is built, so there is nothing half-published to merge, and deliberately no
 *     `--load`: loading a multi-arch index needs a containerd-snapshotter daemon (a build host
 *     has one, measured 2026-09-22; a stock docker install does not), so a `both` build's
 *     only output is the pushed tag, and `docker manifest inspect` of it is what LOR-415's
 *     acceptance uses to prove the two platforms. */
export function buildCommand({ platform, base, localTag, pushedRef, dockerfile, context = HERE }) {
  const tags = [];
  if (platform === "both") tags.push("-t", pushedRef);
  else {
    tags.push("-t", localTag);
    if (pushedRef) tags.push("-t", pushedRef);
  }
  const tail = ["-f", dockerfile, "--build-arg", `BASE=${base}`, ...tags];
  if (!platform) return ["build", ...tail, context];
  if (platform === "both") {
    return ["buildx", "build", ...tail, "--platform", "linux/amd64,linux/arm64", "--push", context];
  }
  const arch = platform.startsWith("linux/") ? platform.slice("linux/".length) : platform;
  const args = ["buildx", "build", ...tail, "--platform", `linux/${arch}`, "--load"];
  if (pushedRef) args.push("--push");
  return args.concat(context);
}

async function main(argv) {
  // The box's install settings (`<config home>/install.env`): ASSISTANT_REGISTRY, the tenants root.
  loadInstallEnv();
  const args = parseArgs(argv);
  // docs/cli.md's "Resolving a tenant": ASSISTANT_TENANT_DIR overrides the directory entirely,
  // else the tenant is `<ASSISTANT_TENANTS_ROOT>/<id>`, the same convention tenant-resolve.mjs and
  // sync-agents.mjs use (and what build.mjs's own tests point at a fixture directory with).
  const tenantDir = tenantDirFor(args.tenant);
  if (!existsSync(join(tenantDir, "tenant.yaml"))) {
    throw new Error(`no tenant "${args.tenant}" at ${tenantDir} (set ASSISTANT_TENANTS_ROOT or ASSISTANT_TENANT_DIR)`);
  }

  const baseTag = args.base ? tagOfRef(args.base) : forkBaseTag(resolve(args.repo));
  const registry = registryPrefix(args);
  if (args.push && !registry && !(args.pushRepo && args.base)) {
    throw new Error("publishing needs a registry: set ASSISTANT_REGISTRY (a prefix such as ghcr.io/<owner>) or pass --registry <prefix> (or both --push-repo and --base)");
  }
  const pushedRepo = args.push ? args.pushRepo ?? `${registry}/assistant-${args.tenant}` : null;
  const base = args.base ?? `${args.push ? `${registry}/librechat` : "assistant-librechat"}:${baseTag}`;
  const localTag = args.tag ?? nextTag(baseTag, args.tenant, pushedRepo);
  const pushedRef = pushedRepo ? registryRef(pushedRepo, localTag) : null;

  const tenant = loadTenant(tenantDir);
  // `ASSISTANT_OVERLAY_WORKDIR` (LOR-641): where the build context is assembled when this checkout is read-only, as the
  // installer's image is. Unset, the context is this directory, as it has always been.
  const work = process.env.ASSISTANT_OVERLAY_WORKDIR ? resolve(process.env.ASSISTANT_OVERLAY_WORKDIR) : HERE;
  if (work !== HERE) {
    mkdirSync(work, { recursive: true });
    for (const file of ["Dockerfile", "compressed-siblings.mjs", "patch-index.mjs", "patch-css.mjs"]) copyFileSync(join(HERE, file), join(work, file));
    stageMcpPackages(work);
  }
  const buildRoot = join(work, "build");
  mkdirSync(buildRoot, { recursive: true });
  // LOR-766: what the image carries of the product's own tree (the browser guard); from this tree, not `--repo`, which is the fork's source.
  stageBrowserGuard(buildRoot, REPO_ROOT);
  stageConnect(buildRoot, REPO_ROOT);
  // LOR-1161: the packages the tenant's `npx` servers run, fetched into the image once (the Dockerfile's last RUN of `/app/mcp`).
  stageStdioPackages(buildRoot, tenant);

  await renderAvatars(tenant, { outDir: buildRoot, tenantDir });
  renderBrand(tenant, { buildDir: buildRoot, outDir: buildRoot });
  renderLegal(tenant, tenantDir, buildRoot);
  console.log(`rendered brand + legal for "${args.tenant}" into ${buildRoot}`);

  const dockerfile = join(work, "Dockerfile");
  const dockerArgs = buildCommand({ platform: args.platform, base, localTag, pushedRef, dockerfile, context: work });
  console.log(`docker ${dockerArgs.join(" ")}`);
  const daemonPush = pushedRef && !args.platform;

  if (args.dryRun) {
    console.log("[dry-run] not running docker build");
    return 0;
  }

  // buildx (the services image carries it, LOR-962) keeps its state under `$DOCKER_CONFIG/buildx`, and the installer mounts DOCKER_CONFIG read-only (the registry
  // login): the build then failed with `mkdir .../buildx: read-only file system` (the registry proof of 0.1.0-rc.54). Unless the caller chose one, a build gets a
  // directory of its own for that state, removed when it ends; the login stays where it is.
  const buildxConfig = process.env.BUILDX_CONFIG ? null : mkdtempSync(join(tmpdir(), "overlay-buildx-"));
  let result;
  try {
    result = spawnSync("docker", dockerArgs, { stdio: "inherit", env: buildxConfig ? { ...process.env, BUILDX_CONFIG: buildxConfig } : process.env });
  } finally {
    if (buildxConfig) rmSync(buildxConfig, { recursive: true, force: true });
  }
  if (result.status !== 0) {
    throw new Error(`docker ${args.platform ? "buildx build" : "build"} failed (exit ${result.status})`);
  }
  if (daemonPush) {
    const pushed = spawnSync("docker", ["push", pushedRef], { stdio: "inherit" });
    if (pushed.status !== 0) throw new Error(`docker push ${pushedRef} failed (exit ${pushed.status})`);
  }
  // The tag the deployment should run: `assistant render` reads it into LIBRECHAT_IMAGE from
  // the tenant's state dir, so a build is followed by `assistant up` and nothing else has to be
  // typed. With `--push` (LOR-415) that is the registry ref - the name an EC2 host can pull,
  // and under `--platform both` the only name that exists anywhere as one image. Without, the
  // local tag, unchanged from the plain local flow.
  const stateDir = args.stateDir ?? join(homedir(), ".local", "state", "assistant", args.tenant);
  mkdirSync(stateDir, { recursive: true });
  const imageRef = pushedRef ?? localTag;
  writeFileSync(join(stateDir, "image"), `${imageRef}\n`);
  console.log(`wrote ${join(stateDir, "image")} = ${imageRef}`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((err) => {
      console.error(err.message ?? String(err));
      process.exitCode = 1;
    });
}
