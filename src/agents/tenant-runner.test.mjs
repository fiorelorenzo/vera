// The environment the coding agents are given on a compose install, read from `containerHarness.workerEnv`: each name with the value of the credential file it points at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerKeyEnv, containerWorkerEnv, containerWorkerEnvNames } from "./tenant-runner.mjs";

const ENDPOINT = { ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY", ANTHROPIC_BASE_URL: "ANTHROPIC_ENDPOINT_URL" };

/** A tenant whose credentials are files of a temporary clients directory; `files` maps a credential's name to its content (a name left out is a file never provisioned). */
function install(workerEnv, files) {
  const root = mkdtempSync(join(tmpdir(), "agent-env-"));
  const tenant = { id: "t", credentials: Object.fromEntries(Object.keys(files).concat(Object.values(workerEnv)).map((name) => [name, `${name.toLowerCase()}.secret`])), containerHarness: { workerEnv } };
  mkdirSync(join(root, "t"), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, "t", `${name.toLowerCase()}.secret`), content);
  return { tenant, env: { ASSISTANT_CLIENTS_DIR: root }, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("the agents are given exactly what the tenant file names: the key and the endpoint in front of it, by value and by name", () => {
  const { tenant, env, done } = install(ENDPOINT, { ANTHROPIC_API_KEY: "sk-own\n", ANTHROPIC_ENDPOINT_URL: "http://proxy.test:4410\n" });
  try {
    assert.deepEqual(containerWorkerEnv(tenant, env), { ANTHROPIC_API_KEY: "sk-own", ANTHROPIC_BASE_URL: "http://proxy.test:4410" });
    assert.deepEqual(containerKeyEnv(tenant, env), containerWorkerEnv(tenant, env));
    assert.deepEqual(containerWorkerEnvNames(tenant), ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"], "a container run is told to pass them through, by name");
  } finally {
    done();
  }
});

test("a key that is not provisioned is no key: the question finds none, the start of a run is refused", () => {
  const { tenant, env, done } = install(ENDPOINT, { ANTHROPIC_ENDPOINT_URL: "http://proxy.test:4410" });
  try {
    assert.deepEqual(containerKeyEnv(tenant, env), { ANTHROPIC_BASE_URL: "http://proxy.test:4410" });
    assert.throws(() => containerWorkerEnv(tenant, env), /ANTHROPIC_API_KEY/);
  } finally {
    done();
  }
});
