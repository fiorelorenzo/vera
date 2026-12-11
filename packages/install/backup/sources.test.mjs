// LOR-778: what a service that may not start a container over a host path (Settings, behind its Docker guard) reads of the installation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPlan, treeStep } from "./sources.mjs";

const never = new Proxy({}, { get: () => () => { throw new Error("the engine was asked to read a directory through a container"); } });

test("with a list of what the service has mounted, a tree under it is read here or is not there, and a tree outside it is an error, not a smaller copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "sources-elsewhere-"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "agents.json"), "{}");
  const deps = { docker: never, image: "services:test", visible: [root] };
  const step = await treeStep({ key: "state", base: join(root, "state"), paths: ["agents.json", "missing.json"] }, deps);
  assert.deepEqual(step.meta, { kind: "tree", key: "state", paths: ["agents.json"], whole: false });
  assert.equal(await treeStep({ key: "skills", base: join(root, "skills-not-made"), whole: true }, deps), null, "a directory of a feature that is off is not there, and no container is asked");
  await assert.rejects(treeStep({ key: "artifacts", base: elsewhere, whole: true }, deps), /artifacts is in .* outside the directories this service reads .*assistant backup/);
  await assert.rejects(treeStep({ key: "data", base: `${root}-sibling`, whole: true }, deps), /outside the directories/, "a sibling that shares a prefix");
});

test("a backup of an installation carries the hosted Google accounts' sign-ins with the head's data, also for a service that may only read what it has mounted (LOR-768)", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-gws-"));
  const data = join(root, "state/data");
  mkdirSync(join(data, "gws-accounts/gws-personal/credentials"), { recursive: true });
  mkdirSync(join(data, "images"), { recursive: true });
  writeFileSync(join(data, "gws-accounts/gws-personal/credentials/me@example.test.json"), "{}");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: data,
    mongo: { container: "assistant-mongo", db: "LibreChat" }, composeVolumes: [], project: "librechat",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => null, pathsPresent: async () => [] };
  for (const visible of [undefined, [root]]) {
    const groups = await installPlan(ctx, { docker, visible });
    const dataStep = groups.flatMap((g) => g.steps).find((s) => s.meta.key === "data");
    assert.deepEqual(dataStep.meta.paths, ["images", "gws-accounts"], "the sign-ins are part of the data tree, restored to the same place");
  }
});
