// `reap.sh` is the entry of the `reap` compose service: it takes the tenant from the service's environment and refuses to guess one, so a service started without it
// fails loudly in its own log instead of reaping the wrong tenant's runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REAP_SH = join(dirname(fileURLToPath(import.meta.url)), "reap.sh");

test("reap.sh with no tenant in the environment exits 1 and says so in the reap log", () => {
  const home = mkdtempSync(join(tmpdir(), "reap-sh-"));
  try {
    const env = { ...process.env, HOME: home };
    delete env.ASSISTANT_TENANT_DIR;
    const run = spawnSync("bash", [REAP_SH], { env, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(readFileSync(join(home, ".local/state/dispatch-reap.log"), "utf8"), /reap\.sh: no tenant: set ASSISTANT_TENANT_DIR/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reap.sh with a tenant directory that holds no tenant runs the reap and logs why it cannot load it", () => {
  const home = mkdtempSync(join(tmpdir(), "reap-sh-"));
  try {
    const env = { ...process.env, HOME: home, ASSISTANT_TENANT_DIR: join(home, "no-such", "tenant") };
    spawnSync("bash", [REAP_SH], { env, encoding: "utf8" });
    assert.match(readFileSync(join(home, ".local/state/dispatch-reap.log"), "utf8"), new RegExp(`${home}/no-such/tenant/tenant.yaml`));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
