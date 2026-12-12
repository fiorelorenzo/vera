// LOR-768: `doctor` asks `docker compose ps` about a container (the subscription proxy, the search index). The compose file cannot be read without the
// install's own directory and interpolation file (`ASSISTANT_DATA` is required), so a question put without them fails for every service and reads as "container not running", whatever is
// running. The test is a `docker` that behaves like that: it refuses the file unless it is given the project, and answers a running container when it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMeilisearch, checkSubscriptionProxy } from "./lib/doctor.mjs";
import { composeTenant } from "../install/fixture.mjs";

/** A `docker` on PATH that answers `compose ps` like the real one with this file: an interpolation error (exit 1) unless `--env-file` is among the arguments. */
async function withFakeDocker(run) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-ps-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(bin);
  const log = join(dir, "calls.log");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "$@" >> ${log}
case " $* " in
  *" --env-file "*) ;;
  *) echo 'error while interpolating services.api.volumes.[]: required variable ASSISTANT_DATA is missing a value' >&2; exit 1 ;;
esac
echo '{"Service":"'"$(echo "$@" | sed 's/.* ps \\([a-z-]*\\) .*/\\1/')"'","State":"running","Health":""}'
`);
  chmodSync(join(bin, "docker"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.HOME = home;
  try {
    return await run({ home, calls: () => readFileSync(log, "utf8").trim().split("\n") });
  } finally {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
    rmSync(dir, { recursive: true, force: true });
  }
}

const rendered = (home, tenant) => {
  const state = join(home, ".local/state/assistant", tenant.id);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "compose.env"), `ASSISTANT_STATE=${state}\n`);
  return state;
};

test("the subscription proxy's row asks compose the way `up` does, so a proxy that is running is seen running", async () => {
  const tenant = composeTenant({ features: "standard" });
  const clientsDir = mkdtempSync(join(tmpdir(), "doctor-ps-creds-"));
  mkdirSync(join(clientsDir, tenant.id), { recursive: true });
  writeFileSync(join(clientsDir, tenant.id, "subscription-proxy-management.key"), `${"k".repeat(64)}\n`);
  try {
    await withFakeDocker(async ({ home, calls }) => {
      const state = rendered(home, tenant);
      const clientFn = () => ({ accounts: async () => [] });
      const row = await checkSubscriptionProxy(tenant, { compose: "/product/deploy/compose/compose.yml", clientsDir, clientFn, address: null });
      assert.equal(row.status, "pass", row.reason);
      assert.match(calls()[0], new RegExp(`--project-directory ${state} --env-file ${state}/compose.env ps subscription-proxy`));
      // Before the install is rendered there is no project file to name, and the same question fails the way it should: the container is not there to be asked about.
      rmSync(join(state, "compose.env"));
      assert.match((await checkSubscriptionProxy(tenant, { compose: "/product/deploy/compose/compose.yml", clientsDir, clientFn, address: null })).reason, /not running/);
    });
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
  }
});

test("the search index is asked with the project too", async () => {
  const tenant = composeTenant({ features: "standard" });
  await withFakeDocker(({ home, calls }) => {
    const state = rendered(home, tenant);
    // The image reports no health for the fake: the point is that compose answered at all.
    assert.match(checkMeilisearch("/c.yml", undefined, tenant.id).reason, /health is ""/);
    assert.ok(calls().every((c) => c.includes(`--env-file ${state}/compose.env`)));
  });
});
