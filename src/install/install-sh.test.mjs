import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { needs } from "../../deploy/test-sandbox/prerequisites.mjs";

const SKIP_NO_SOCKET = needs("the container engine's socket path, which install.sh refuses to run without", () => existsSync("/var/run/docker.sock"));
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "deploy", "install", "install.sh");

/** A `docker` on PATH that records what it is asked, and answers the few calls install.sh makes. */
function fakeDocker(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "docker.log");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "ARGS $*" >> "${log}"
case "$1" in
  info) [ "$2" = "--format" ] && [ -n "\${FAKE_DOCKER_ROOT:-}" ] && echo "$FAKE_DOCKER_ROOT"; exit 0 ;;
  login)
    cat > /dev/null
    mkdir -p "$DOCKER_CONFIG"; echo '{"auths":{"r.example":{"auth":"x"}}}' > "$DOCKER_CONFIG/config.json"
    echo "LOGIN-DIR $DOCKER_CONFIG" >> "${log}"; exit 0 ;;
  image) echo "r.example/team/vera-services@sha256:\${FAKE_DIGEST:-aaaa}"; exit 0 ;;
  run)
    case "$*" in
      *"--entrypoint node"*) while [ "$1" != "-e" ]; do shift; done; cd "${REPO}" && exec "${process.execPath}" "$@" ;;
      *"--entrypoint sh"*) exit 0 ;;
      *) echo "RUN-SAW-DIR $(stat -c '%a' "$DOCKER_CONFIG" 2>/dev/null) FILE $(stat -c '%a' "$DOCKER_CONFIG/config.json" 2>/dev/null) PARENT $(stat -c '%a' "$(dirname "$DOCKER_CONFIG")" 2>/dev/null)" >> "${log}"; exit \${FAKE_RUN_EXIT:-0} ;;
    esac ;;
esac
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, log };
}

function run(env, args = [], setup = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "install-sh-"));
  setup(join(dir, "root"));
  const d = fakeDocker(dir);
  const r = spawnSync("sh", [SCRIPT, "--root", join(dir, "root"), "--registry", "r.example/team", "--version", "9", ...args], {
    encoding: "utf8",
    env: { PATH: `${d.bin}:${process.env.PATH}`, HOME: dir, VERA_REGISTRY_USER: "u", VERA_REGISTRY_TOKEN: "tok-xyz", ...env },
  });
  const log = existsSync(d.log) ? readFileSync(d.log, "utf8") : "";
  return { dir, r, log };
}

test("the registry login is in a private temporary directory the installer can read, never on a command line, and gone when the script ends, whatever the installer's exit", { skip: SKIP_NO_SOCKET }, () => {
  for (const exit of ["0", "3"]) {
    const { dir, r, log } = run({ FAKE_RUN_EXIT: exit });
    try {
      assert.equal(r.status, Number(exit), r.stderr);
      const loginDir = log.match(/LOGIN-DIR (.+)/)[1];
      assert.ok(!existsSync(loginDir), "the login directory was removed: the logout ran although the installer is not exec'd");
      assert.ok(!existsSync(dirname(loginDir)), "and its private parent");
      const saw = log.match(/RUN-SAW-DIR (\d+) FILE (\d+) PARENT (\d+)/);
      assert.deepEqual(saw.slice(1), ["711", "644", "700"], "the inner directory is traversable and the file readable for the installer, inside a parent nobody else can enter");
      assert.ok(!log.includes("tok-xyz") && !r.stdout.includes("tok-xyz"), "the token is in no argument and no output");
      assert.match(log, /-v [^ ]+\/docker:\/run\/install-docker-config:ro -e DOCKER_CONFIG=\/run\/install-docker-config/);
      // The user's own docker config is never touched.
      assert.ok(!existsSync(join(dir, ".docker")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("what the project runs is the digest of what was pulled", { skip: SKIP_NO_SOCKET }, () => {
  const { dir, log } = run({ FAKE_DIGEST: "beef" });
  try {
    assert.match(log, /VERA_SERVICES_IMAGE=r\.example\/team\/vera-services@sha256:beef/);
    assert.doesNotMatch(log, /WORKER|vera-worker/, "no worker image is pulled or pinned");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the free space where Docker keeps its images is read on the host and handed to the installer, which judges it", { skip: SKIP_NO_SOCKET }, () => {
  const probe = mkdtempSync(join(tmpdir(), "install-sh-docker-root-"));
  try {
    const { dir, log } = run({ FAKE_DOCKER_ROOT: probe });
    try {
      assert.match(installerRun(log), / -e VERA_DOCKER_ROOT_FREE_KB=[1-9][0-9]* /);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const none = run({});
    try {
      assert.ok(!installerRun(none.log).includes("VERA_DOCKER_ROOT_FREE_KB"), "an engine that names no root leaves the fact out");
    } finally { rmSync(none.dir, { recursive: true, force: true }); }
  } finally { rmSync(probe, { recursive: true, force: true }); }
});

test("the script parses", () => {
  assert.equal(spawnSync("sh", ["-n", SCRIPT]).status, 0);
});

/** The arguments of the one `docker run` that starts the installer's container. */
const installerRun = (log) => log.split("\n").filter((l) => l.startsWith("ARGS run") && l.includes("node src/cli/bin/veractl.mjs")).at(-1) ?? "";

test("`backup` runs the backup command in the installer's container, with the output directory made for the installer's user and mounted, the key file's directory mounted, and the secret file read-only", { skip: SKIP_NO_SOCKET }, () => {
  const probe = mkdtempSync(join(tmpdir(), "install-sh-args-"));
  try {
    const pass = join(probe, "pass");
    writeFileSync(pass, "a long passphrase\n");
    const out = join(probe, "copies");
    const keys = join(probe, "keys", "vera.key");
    const second = (() => {
      const d = mkdtempSync(join(tmpdir(), "install-sh-"));
      const fake = fakeDocker(d);
      const res = spawnSync("sh", [SCRIPT, "--root", join(d, "root"), "--registry", "r.example/team", "--version", "9", "backup", "--out", out, "--new-key-file", keys, "--passphrase-file", pass], {
        encoding: "utf8",
        env: { PATH: `${fake.bin}:${process.env.PATH}`, HOME: d },
      });
      return { d, res, log: existsSync(fake.log) ? readFileSync(fake.log, "utf8") : "" };
    })();
    try {
      assert.equal(second.res.status, 0, second.res.stderr);
      const line = installerRun(second.log);
      assert.match(line, /veractl\.mjs backup --root [^ ]+ --out [^ ]+\/copies --new-key-file [^ ]+\/keys\/vera\.key --passphrase-file \/run\/install-secrets\/1$/);
      assert.ok(!line.includes(" install "), "it is not the installer's own command");
      assert.match(line, new RegExp(`-v ${out}:${out}`), "the directory the copies go to is the same path inside");
      assert.match(line, new RegExp(`-v ${dirname(keys)}:${dirname(keys)}`), "so is the directory the new key is written to");
      assert.match(line, new RegExp(`-v ${pass}:/run/install-secrets/1:ro`), "the passphrase file is mounted read-only");
      assert.ok(existsSync(out) && existsSync(dirname(keys)), "the directories were made");
      assert.match(second.log, /ARGS run --rm --user 0 --network none -v [^ ]+\/copies:\/d --entrypoint chown/, "a directory the script made is given to uid 1000 by a container that is root");
      assert.ok(!second.log.includes("a long passphrase"), "the passphrase is on no command line");
    } finally { rmSync(second.d, { recursive: true, force: true }); }
  } finally { rmSync(probe, { recursive: true, force: true }); }
});

test("`restore` mounts the archive it names read-only and takes a flag's value for a value, not for the archive", { skip: SKIP_NO_SOCKET }, () => {
  const probe = mkdtempSync(join(tmpdir(), "install-sh-args-"));
  const d = mkdtempSync(join(tmpdir(), "install-sh-"));
  try {
    const archive = join(probe, "vera-vera-20261101T030000Z.asbk");
    const key = join(probe, "key");
    writeFileSync(archive, "x");
    writeFileSync(key, "0".repeat(64));
    const fake = fakeDocker(d);
    const res = spawnSync("sh", [SCRIPT, "--root", join(d, "root"), "--registry", "r.example/team", "--version", "9", "restore", "--tenant", "vera", archive, "--key-file", key, "--force"], {
      encoding: "utf8",
      env: { PATH: `${fake.bin}:${process.env.PATH}`, HOME: d },
    });
    assert.equal(res.status, 0, res.stderr);
    const line = installerRun(readFileSync(fake.log, "utf8"));
    assert.match(line, /veractl\.mjs restore --root [^ ]+ --tenant vera \/run\/install-secrets\/1 --key-file \/run\/install-secrets\/2 --force$/);
    assert.match(line, new RegExp(`-v ${archive}:/run/install-secrets/1:ro`));
    assert.match(line, new RegExp(`-v ${key}:/run/install-secrets/2:ro`));
    const missing = spawnSync("sh", [SCRIPT, "--root", join(d, "root"), "--registry", "r.example/team", "--version", "9", "restore", join(probe, "nothing.asbk")], { encoding: "utf8", env: { PATH: `${fake.bin}:${process.env.PATH}`, HOME: d } });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /is not a file/);
  } finally {
    rmSync(probe, { recursive: true, force: true });
    rmSync(d, { recursive: true, force: true });
  }
});

test("`backup` and `restore` on a tagged installation run in the image it runs, with no flag", { skip: SKIP_NO_SOCKET }, () => {
  const d = mkdtempSync(join(tmpdir(), "install-sh-"));
  try {
    const fake = fakeDocker(d);
    const config = join(d, "root", "admin", ".config", "vera");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "install.env"), "VERA_SERVICES_IMAGE=vera-services:1.4.0\n");
    const archive = join(d, "copy.asbk");
    writeFileSync(archive, "x");
    for (const args of [["backup"], ["restore", archive]]) {
      const res = spawnSync("sh", [SCRIPT, "--root", join(d, "root"), ...args], { encoding: "utf8", env: { PATH: `${fake.bin}:${process.env.PATH}`, HOME: d } });
      assert.equal(res.status, 0, res.stderr);
      assert.match(installerRun(readFileSync(fake.log, "utf8")), new RegExp(`vera-services:1\\.4\\.0 node src/cli/bin/veractl\\.mjs ${args[0]} `));
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("run again over an installation with an older version, it refuses before anything is pulled, names both and points at rollback", { skip: SKIP_NO_SOCKET }, () => {
  const installed = (root) => {
    mkdirSync(join(root, "admin/.config/vera"), { recursive: true });
    writeFileSync(join(root, "admin/.config/vera/install.env"), "VERA_SERVICES_IMAGE=r.example/team/vera-services@sha256:aaaa\n");
    mkdirSync(join(root, "admin/.local/state/vera/vera/update"), { recursive: true });
    writeFileSync(join(root, "admin/.local/state/vera/vera/update/release.json"), JSON.stringify({ version: "1.4.0" }));
  };
  for (const args of [["--release", "1.4.0-rc.2"], ["--version", "1.3.9"]]) {
    const { dir, r, log } = run({}, args, installed);
    try {
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, new RegExp(`runs 1\\.4\\.0 and this command names ${args[1].replaceAll(".", "\\.")}, which is older.*veractl rollback`));
      assert.doesNotMatch(log, /^ARGS pull/m);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  for (const version of ["1.4.0", "1.5.0"]) {
    const { dir, r, log } = run({}, ["--version", version], installed);
    try {
      assert.equal(r.status, 0, r.stderr);
      assert.match(log, new RegExp(`^ARGS pull r\\.example/team/vera-services:${version.replaceAll(".", "\\.")}$`, "m"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
