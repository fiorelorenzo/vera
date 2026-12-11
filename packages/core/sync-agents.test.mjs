// `sync-agents.mjs` does its tenant work at module load, before it talks to the head, and no unit
// test imported it: a name lost in a merge (`REPO_ROOT`, 2026-10-19) shipped green and broke
// `assistant up` on the live box. This runs the script against the example tenant with a config
// path that does not exist, so it must get as far as reading that file and stop there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "sync-agents.mjs");
const EXAMPLE = join(HERE, "..", "..", "examples", "tenants", "example");

test("sync-agents loads the tenant and its skill scopes, then stops at the missing config file", () => {
  const missing = join(HERE, "no-such-librechat.yaml");
  const out = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, ASSISTANT_TENANT_DIR: EXAMPLE, LIBRECHAT_CONFIG: missing, LIBRECHAT_URL: "http://127.0.0.1:9" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(out.status, 0);
  assert.doesNotMatch(out.stderr, /ReferenceError|TypeError|SyntaxError/);
  assert.match(out.stderr, /ENOENT[^\n]*no-such-librechat\.yaml/);
});
