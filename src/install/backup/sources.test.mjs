// What a service that may not start a container over a host path (Settings, behind its Docker guard) reads of the installation.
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
  await assert.rejects(treeStep({ key: "artifacts", base: elsewhere, whole: true }, deps), /artifacts is in .* outside the directories this service reads .*veractl backup/);
  await assert.rejects(treeStep({ key: "data", base: `${root}-sibling`, whole: true }, deps), /outside the directories/, "a sibling that shares a prefix");
});

test("a backup of an installation carries the hosted Google accounts' sign-ins with the head's data, also for a service that may only read what it has mounted", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-gws-"));
  const data = join(root, "state/data");
  mkdirSync(join(data, "gws-accounts/gws-personal/credentials"), { recursive: true });
  mkdirSync(join(data, "images"), { recursive: true });
  writeFileSync(join(data, "gws-accounts/gws-personal/credentials/me@example.test.json"), "{}");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: data,
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: [], project: "vera",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => null, pathsPresent: async () => [] };
  for (const visible of [undefined, [root]]) {
    const groups = await installPlan(ctx, { docker, visible });
    const dataStep = groups.flatMap((g) => g.steps).find((s) => s.meta.key === "data");
    assert.deepEqual(dataStep.meta.paths, ["images", "gws-accounts"], "the sign-ins are part of the data tree, restored to the same place");
  }
});

test("OpenWA's and Telegram's volumes are carried, each read while its own container is stopped, only when the tenant hosts that server", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-chat-"));
  const base = {
    tenantId: "vera", helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: ["librechat-data", "openwa-data", "telegram-data"], project: "librechat",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null };
  const plan = async (kinds) => {
    const tenant = { credentials: {}, servers: kinds.map((kind) => ({ name: kind, hosted: { kind, account: kind } })) };
    const groups = await installPlan({ ...base, tenant }, { docker });
    return groups.flatMap((g) => g.steps.map((s) => ({ key: s.meta.key, quiesce: g.quiesce })));
  };
  const chat = (all) => all.filter((e) => /openwa|telegram/.test(e.key));
  assert.deepEqual(chat(await plan(["openwa", "telegram"])), [
    { key: "compose:openwa-data", quiesce: ["vera-openwa"] },
    { key: "compose:telegram-data", quiesce: ["vera-telegram-mcp"] },
  ]);
  assert.deepEqual(chat(await plan(["telegram"])).map((e) => e.key), ["compose:telegram-data"]);
  assert.deepEqual(chat(await plan([])), [], "a tenant that hosts neither carries neither");
});

test("every person's workspace files are a tree of their own, read without stopping anything, and only when the folder exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-workspace-"));
  const data = join(root, "state/data");
  mkdirSync(join(data, "workspace/user-1/chat"), { recursive: true });
  writeFileSync(join(data, "workspace/user-1/chat/notes.md"), "hello");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, workspaceDir: join(data, "workspace"), pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: data,
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: [], project: "vera",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => null, pathsPresent: async () => [] };
  const groups = await installPlan(ctx, { docker, visible: [root] });
  const at = groups.findIndex((g) => g.steps.some((s) => s.meta.key === "workspace"));
  assert.deepEqual(groups[at].steps.find((s) => s.meta.key === "workspace").meta, { kind: "tree", key: "workspace", paths: [], whole: true });
  assert.deepEqual(groups[at].quiesce, [], "the service writes live files, as the artifacts service does: nothing is stopped for it");
  const without = await installPlan({ ...ctx, workspaceDir: join(root, "no-such-folder") }, { docker, visible: [root] });
  assert.ok(!without.flatMap((g) => g.steps).some((s) => s.meta.key === "workspace"), "a feature that is off has no folder and no entry");
});

test("the Hindsight volume's entry says which embedding model made its vectors: the stamp, else the file that named it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-embedding-"));
  const state = join(root, "state");
  mkdirSync(join(state, "update"), { recursive: true });
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: state, svcState: join(root, "svc"), dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: ["hindsight-data"], project: "vera",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null };
  const modelOf = async () => (await installPlan(ctx, { docker })).flatMap((g) => g.steps).find((s) => s.meta.key === "compose:hindsight-data").meta.embedding;
  assert.equal(await modelOf(), undefined, "nothing says: a restore takes it to be the image's own");
  writeFileSync(join(state, "hindsight.env"), "HINDSIGHT_API_EMBEDDINGS_PROVIDER=local\n");
  assert.equal(await modelOf(), "local:default");
  writeFileSync(join(state, "update", "hindsight-embedding.json"), JSON.stringify({ model: "onnx:m:f" }));
  assert.equal(await modelOf(), "onnx:m:f", "the stamp wins over the file: it is what the vectors are");
});
