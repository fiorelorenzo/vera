// LOR-415: the argument/flag surface of `build.mjs`, the docker argv each shape produces, the
// registry-ref derivation, and the state `image` file's contract with `assistant render`. Flat
// at the package root because the test glob is exactly two path segments deep. Nothing here
// runs docker: `--dry-run` renders for real, prints the exact `docker build` / `docker buildx
// build` command it would run, and records nothing - which is what these assertions read. The
// push path's end-to-end proof (a two-platform tag `docker manifest inspect` reads back) is
// in this issue's PR body, run against a local registry: a unit test that builds a 4.4 GB base
// per run is not the same proof and would make `pnpm test` depend on a daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommand, parseArgs, registryPrefix, registryRef, tagOfRef } from "./build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("no --platform keeps the plain local docker build", () => {
  const argv = buildCommand({
    platform: undefined,
    base: "assistant-librechat:vX",
    localTag: "assistant-librechat:vX-t.1",
    pushedRef: null,
    dockerfile: "/abs/Dockerfile",
  });
  assert.equal(argv[0], "build");
  assert.equal(argv.filter((a) => a === "-t").length, 1);
  assert.ok(!argv.some((a) => String(a).includes("platform")));
  assert.equal(argv.at(-1), HERE);
});

test("--push without --platform tags both names on the one plain build", () => {
  const argv = buildCommand({
    platform: undefined,
    base: "b",
    localTag: "assistant-librechat:vX-t.1",
    pushedRef: "ghcr.io/o/assistant-t:vX-t.1",
    dockerfile: "/abs/Dockerfile",
  });
  assert.equal(argv[0], "build");
  assert.deepEqual(
    argv.filter((_a, i) => argv[i - 1] === "-t"),
    ["assistant-librechat:vX-t.1", "ghcr.io/o/assistant-t:vX-t.1"],
  );
});

test("--platform amd64|arm64 goes through buildx --load, adding --push only when pushing", () => {
  const single = buildCommand({ platform: "arm64", base: "b", localTag: "lt", pushedRef: null, dockerfile: "D" });
  assert.deepEqual(single.slice(0, 2), ["buildx", "build"]);
  assert.ok(single.includes("--load"));
  assert.ok(!single.includes("--push"));
  assert.ok(single.includes("linux/arm64"));
  const pushed = buildCommand({ platform: "linux/amd64", base: "b", localTag: "lt", pushedRef: "pr", dockerfile: "D" });
  assert.ok(pushed.includes("--push"));
  assert.ok(pushed.includes("--load"));
  assert.deepEqual(
    pushed.filter((_a, i) => pushed[i - 1] === "-t"),
    ["lt", "pr"],
  );
});

test("--platform both is one buildx invocation, push-only, tagged with the registry ref alone", () => {
  const argv = buildCommand({ platform: "both", base: "b", localTag: "local:1", pushedRef: "reg/repo:1", dockerfile: "D" });
  assert.deepEqual(argv.slice(0, 2), ["buildx", "build"]);
  assert.ok(argv.includes("--push"));
  assert.ok(!argv.includes("--load"));
  assert.ok(argv.includes("linux/amd64,linux/arm64"));
  // exactly one -t, and it is the registry ref: the merged index gets no local name
  assert.deepEqual(
    argv.filter((_a, i) => argv[i - 1] === "-t"),
    ["reg/repo:1"],
  );
});

test("registryRef keeps the tag across repos; tagOfRef reads the tag past a registry port", () => {
  assert.equal(
    registryRef("ghcr.io/example/assistant-t", "assistant-librechat:v0.8.8-rc2-product.242-t.7"),
    "ghcr.io/example/assistant-t:v0.8.8-rc2-product.242-t.7",
  );
  // `localhost:5999/...` is a test push target; the port's colon must not end the tag read.
  assert.equal(tagOfRef("localhost:5999/librechat:v0.8.8-rc2-product.242"), "v0.8.8-rc2-product.242");
  assert.equal(tagOfRef("assistant-librechat:v0.8.8-rc2-product.242"), "v0.8.8-rc2-product.242");
});

test("parseArgs rejects --platform both without --push, --push-repo without --push, and an unknown arch", () => {
  assert.throws(() => parseArgs(["--tenant", "t", "--platform", "both"]), /--platform both needs --push/);
  assert.throws(() => parseArgs(["--tenant", "t", "--push-repo", "r"]), /--push-repo only means something with --push/);
  assert.throws(() => parseArgs(["--tenant", "t", "--platform", "riscv"]), /--platform must be "amd64", "arm64" or "both"/);
  const ok = parseArgs(["--tenant", "t", "--platform", "both", "--push"]);
  assert.equal(ok.platform, "both");
  assert.equal(ok.push, true);
});

/** A tenant fixture dir: `tenant.example.yaml`'s own shape (which `tenant.test.mjs` already
 * proves loads) plus the files its brand/legal/prompt fields name. `ASSISTANT_TENANT_DIR`
 * points the CLI at it - the same override docs/cli.md names and tenant-resolve.mjs
 * implements - so no real tenant directory is ever read. */
function fixtureTenantDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `overlay-build-${label}-`));
  cpSync(join(HERE, "..", "..", "packages", "core", "tenant.example.yaml"), join(dir, "tenant.yaml"));
  mkdirSync(join(dir, "brand"), { recursive: true });
  writeFileSync(join(dir, "brand", "logo.svg"), '<svg viewBox="0 0 45 32"><rect width="45" height="32" fill="#2C1D71"/></svg>');
  mkdirSync(join(dir, "legal"), { recursive: true });
  writeFileSync(join(dir, "legal", "privacy.md"), "# Privacy\n");
  writeFileSync(join(dir, "legal", "terms.md"), "# Terms\n");
  mkdirSync(join(dir, "prompts", "voice"), { recursive: true });
  writeFileSync(join(dir, "prompts", "memory.md"), "memory\n");
  writeFileSync(join(dir, "prompts", "surfaces.md"), "surfaces\n");
  writeFileSync(join(dir, "prompts", "voice", "chat.md"), "chat\n");
  writeFileSync(join(dir, "prompts", "voice", "support.md"), "support\n");
  return dir;
}

/** Runs the real CLI (`--dry-run`: render for real, print the docker command, run and record
 * none of it) against a fixture tenant and a throwaway state dir. */
function runDryRun(tenantDir, stateDir, extra, env = {}) {
  const r = spawnSync(
    process.execPath,
    [join(HERE, "build.mjs"), "--tenant", "example", "--state-dir", stateDir, ...extra, "--dry-run"],
    { encoding: "utf8", env: { ...process.env, ASSISTANT_REGISTRY: "ghcr.io/example", ASSISTANT_TENANT_DIR: tenantDir, ...env } },
  );
  if (r.status !== 0) throw new Error(`build.mjs exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

test("--dry-run --push --platform both prints one buildx invocation pushing the ghcr overlay name, recording nothing", (t) => {
  const tenantDir = fixtureTenantDir("both");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  const out = runDryRun(tenantDir, stateDir, ["--base", "assistant-librechat:v9.9.9-product.0", "--push", "--platform", "both"]);
  assert.match(out, /rendered brand \+ legal for "example"/);
  const line = out.split("\n").find((l) => l.startsWith("docker "));
  assert.match(line, /^docker buildx build /);
  assert.match(line, /--build-arg BASE=assistant-librechat:v9\.9\.9-product\.0/);
  // the derived sequence number keeps docs/overlay.md's convention, not a timestamp
  assert.match(line, /-t ghcr\.io\/example\/assistant-example:v9\.9\.9-product\.0-example\.\d+ /);
  assert.match(line, /--platform linux\/amd64,linux\/arm64 --push /);
  assert.ok(!out.includes("wrote "), "dry-run records nothing");
});

test("the registry prefix is --registry, else ASSISTANT_REGISTRY, with no default", () => {
  assert.equal(registryPrefix({ registry: "reg.example/team/" }, { ASSISTANT_REGISTRY: "ghcr.io/example" }), "reg.example/team");
  assert.equal(registryPrefix({}, { ASSISTANT_REGISTRY: "ghcr.io/example" }), "ghcr.io/example");
  assert.equal(registryPrefix({}, {}), null);
});

test("--push with no registry anywhere is refused with a message naming the setting", (t) => {
  const tenantDir = fixtureTenantDir("noreg");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  assert.throws(
    () => runDryRun(tenantDir, stateDir, ["--base", "assistant-librechat:v9.9.9-product.0", "--push"], { ASSISTANT_REGISTRY: "" }),
    /publishing needs a registry: set ASSISTANT_REGISTRY/,
  );
});

test("--registry overrides ASSISTANT_REGISTRY for the pushed name", (t) => {
  const tenantDir = fixtureTenantDir("regflag");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  const out = runDryRun(tenantDir, stateDir, ["--base", "assistant-librechat:v9.9.9-product.0", "--push", "--registry", "reg.example/team"]);
  assert.match(out.split("\n").find((l) => l.startsWith("docker ")), /-t reg\.example\/team\/assistant-example:v9\.9\.9-product\.0-example\.\d+ /);
});

test("--dry-run with no flags is the unchanged local build, tagged locally only", (t) => {
  const tenantDir = fixtureTenantDir("local");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  const out = runDryRun(tenantDir, stateDir, ["--base", "assistant-librechat:v9.9.9-product.0"]);
  const line = out.split("\n").find((l) => l.startsWith("docker "));
  assert.match(line, /^docker build -f /);
  assert.match(line, /-t assistant-librechat:v9\.9\.9-product\.0-example\.\d+ /);
  assert.ok(!line.includes("ghcr.io"));
});

test("a pushed overlay ref flows through `assistant render compose` into LIBRECHAT_IMAGE", (t) => {
  // The contract `--push` exists for (LOR-415's acceptance: after a --push build, `assistant
  // up` pulls the tag): the state file records the registry ref, `assistant render` reads it
  // into compose.env's LIBRECHAT_IMAGE, and compose.yml interpolates that into `image:`. Both
  // files here are the real ones; only the daemon is not involved.
  const tenantDir = fixtureTenantDir("flow");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  mkdirSync(stateDir, { recursive: true });
  const pushed = "ghcr.io/example/assistant-example:v9.9.9-product.0-example.1";
  writeFileSync(join(stateDir, "image"), `${pushed}\n`);
  const r = spawnSync(
    process.execPath,
    [join(HERE, "..", "..", "packages", "cli", "bin", "assistant.mjs"), "render", "compose", "--tenant", "example", "--out", stateDir],
    { encoding: "utf8", env: { ...process.env, ASSISTANT_TENANT_DIR: tenantDir } },
  );
  assert.equal(r.status, 0, r.stderr);
  const composeEnv = readFileSync(join(stateDir, "compose.env"), "utf8");
  assert.match(composeEnv, /^LIBRECHAT_IMAGE=ghcr\.io\/example\/assistant-example:v9\.9\.9-product\.0-example\.1$/m);
});

test("an overlay is stamped on a base tagged before the patch count was retired, and on one tagged after", (t) => {
  // LOR-622: `--base` reads the tag back out of the ref and never parses it, so the rollback
  // tags (`...-product.57`) keep resolving to an overlay name of the same shape as a dated one.
  const tenantDir = fixtureTenantDir("oldnew");
  const stateDir = join(tenantDir, "state");
  t.after(() => rmSync(tenantDir, { recursive: true, force: true }));
  for (const base of ["v0.8.8-rc3-product.57", "v0.8.9-product.202610191432.a1b2c3d"]) {
    const out = runDryRun(tenantDir, stateDir, ["--base", `assistant-librechat:${base}`]);
    const line = out.split("\n").find((l) => l.startsWith("docker "));
    assert.ok(line.includes(`--build-arg BASE=assistant-librechat:${base} `), line);
    const tag = line.match(/-t (assistant-librechat:\S+)/)[1];
    assert.match(tag, new RegExp(`^assistant-librechat:${base.replaceAll(".", "\\.")}-example\\.\\d+$`));
  }
});

test("with no --base the base tag is derived from the apps/librechat tree by source time and tree hash, not by a count", (t) => {
  const tenantDir = fixtureTenantDir("derived");
  const stateDir = join(tenantDir, "state");
  const repo = mkdtempSync(join(tmpdir(), "overlay-repo-"));
  t.after(() => {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_COMMITTER_DATE: "2026-10-19T14:32:00Z", GIT_AUTHOR_DATE: "2026-10-19T14:32:00Z" };
  const git = (...args) => {
    const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  // The release the fork is on is the one `deploy/fork/upstream.json` records.
  mkdirSync(join(repo, "deploy", "fork"), { recursive: true });
  writeFileSync(join(repo, "deploy", "fork", "upstream.json"), `${JSON.stringify({ repo: "example/upstream", tag: "v1.2.3", commit: "c".repeat(40), tree: "d".repeat(40) })}\n`);
  mkdirSync(join(repo, "apps", "librechat"), { recursive: true });
  writeFileSync(join(repo, "apps", "librechat", "package.json"), "{}\n");
  git("add", "deploy/fork/upstream.json", "apps/librechat/package.json");
  git("commit", "-q", "-m", "feat(web-ux): a change");
  // A later commit that does not touch the fork leaves the source, and so the tag, alone.
  env.GIT_COMMITTER_DATE = "2026-10-20T09:00:00Z";
  git("commit", "-q", "--allow-empty", "-m", "docs: unrelated");
  const tree7 = git("rev-parse", "HEAD:apps/librechat").slice(0, 7);
  const out = runDryRun(tenantDir, stateDir, ["--repo", repo]);
  const line = out.split("\n").find((l) => l.startsWith("docker "));
  assert.ok(line.includes(`--build-arg BASE=assistant-librechat:v1.2.3-product.202610191432.${tree7} `), line);
  assert.match(line, new RegExp(`-t assistant-librechat:v1\\.2\\.3-product\\.202610191432\\.${tree7}-example\\.\\d+ `));
});
