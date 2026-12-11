// LOR-752: what `publish-release.sh` refuses before it builds anything or touches an engine (the build and the push are exercised by the workflow that runs it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "publish-release.sh");

/** Runs the script with a `docker` that records every call and fails it: a refusal must happen before the first one. */
function run(args, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "publish-release-test-"));
  try {
    const calls = join(dir, "docker-calls");
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`);
    chmodSync(join(dir, "docker"), 0o755);
    const r = spawnSync("bash", [SCRIPT, ...args], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env },
    });
    return { ...r, dockerCalls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const login = { ASSISTANT_REGISTRY_USER: "someone", ASSISTANT_REGISTRY_TOKEN: `tok-${"z".repeat(12)}` };

test("a publish without the login it pushes with is refused by name, with the token's value nowhere in the output", () => {
  const noToken = run(["--registry", "ghcr.io/owner", "--version", "1.0.0"], { ASSISTANT_REGISTRY_USER: "someone" });
  assert.equal(noToken.status, 1);
  assert.match(noToken.stderr, /ASSISTANT_REGISTRY_TOKEN is not set/);
  const noUser = run(["--registry", "ghcr.io/owner", "--version", "1.0.0"], { ASSISTANT_REGISTRY_TOKEN: login.ASSISTANT_REGISTRY_TOKEN });
  assert.equal(noUser.status, 1);
  assert.match(noUser.stderr, /ASSISTANT_REGISTRY_USER is not set/);
  assert.ok(!(noUser.stdout + noUser.stderr).includes(login.ASSISTANT_REGISTRY_TOKEN));
  assert.equal(noToken.dockerCalls + noUser.dockerCalls, "");
});

test("a registry and a version are required, and a version that is not one is refused before any image is built", () => {
  assert.match(run(["--version", "1.0.0"], login).stderr, /--registry <prefix> .* is required/);
  assert.match(run(["--registry", "ghcr.io/owner"], login).stderr, /--version is required/);
  const bad = run(["--registry", "ghcr.io/owner", "--version", "latest"], login);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /"latest" is not a release version/);
  assert.equal(bad.dockerCalls, "", "the version is checked before the first docker call");
  assert.match(run(["--registry", "ghcr.io/owner", "--version", "1.0.0", "--nope"], login).stderr, /unknown argument --nope/);
});
