// What a service that may not start a container over a host path (Settings, behind its Docker guard) reads of the installation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPlan, treeStep } from "./sources.mjs";
import { Writable } from "node:stream";
import { writeBackup } from "./run.mjs";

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
    const steps = await installPlan(ctx, { docker, visible });
    const dataStep = steps.find((s) => s.meta.key === "data");
    assert.deepEqual(dataStep.meta.paths, ["images", "gws-accounts"], "the sign-ins are part of the data tree, restored to the same place");
  }
});

test("OpenWA's and Telegram's volumes are carried, as they are while their containers run, only when the tenant hosts that server", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-chat-"));
  const base = {
    tenantId: "vera", helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: ["librechat-data", "openwa-data", "telegram-data"], project: "librechat",
  };
  const docker = { listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null };
  const plan = async (kinds) => {
    const tenant = { credentials: {}, servers: kinds.map((kind) => ({ name: kind, hosted: { kind, account: kind } })) };
    return (await installPlan({ ...base, tenant }, { docker })).map((s) => s.meta.key);
  };
  const chat = (all) => all.filter((k) => /openwa|telegram/.test(k));
  assert.deepEqual(chat(await plan(["openwa", "telegram"])), ["compose:openwa-data", "compose:telegram-data"]);
  assert.deepEqual(chat(await plan(["telegram"])), ["compose:telegram-data"]);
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
  const steps = await installPlan(ctx, { docker, visible: [root] });
  assert.deepEqual(steps.find((s) => s.meta.key === "workspace").meta, { kind: "tree", key: "workspace", paths: [], whole: true });
  const without = await installPlan({ ...ctx, workspaceDir: join(root, "no-such-folder") }, { docker, visible: [root] });
  assert.ok(!without.some((s) => s.meta.key === "workspace"), "a feature that is off has no folder and no entry");
});

test("Hindsight's entry says which embedding model made its vectors: the stamp, else the file that named it, whether it is dumped or its volume is copied", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-embedding-"));
  const state = join(root, "state");
  mkdirSync(join(state, "update"), { recursive: true });
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: state, svcState: join(root, "svc"), dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: ["hindsight-data"], project: "vera",
  };
  for (const [running, entry] of [[false, "volume:compose:hindsight-data"], [true, "postgres:hindsight"]]) {
    const docker = { listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null, isRunning: async () => running };
    const modelOf = async () => {
      const step = (await installPlan(ctx, { docker })).find((s) => `${s.meta.kind}:${s.meta.key}` === entry);
      assert.ok(step, `the plan has ${entry} when Hindsight ${running ? "runs" : "does not run"}`);
      return step.meta.embedding;
    };
    rmSync(join(state, "hindsight.env"), { force: true });
    rmSync(join(state, "update", "hindsight-embedding.json"), { force: true });
    assert.equal(await modelOf(), undefined, "nothing says: a restore takes it to be the image's own");
    writeFileSync(join(state, "hindsight.env"), "HINDSIGHT_API_EMBEDDINGS_PROVIDER=local\n");
    assert.equal(await modelOf(), "local:default");
    writeFileSync(join(state, "update", "hindsight-embedding.json"), JSON.stringify({ model: "onnx:m:f" }));
    assert.equal(await modelOf(), "onnx:m:f", "the stamp wins over the file: it is what the vectors are");
  }
});

/** A running installation: the engine says everything runs, answers any stop, start or restart with a failure, and records every child it is asked to read. */
function runningInstallation() {
  const root = mkdtempSync(join(tmpdir(), "sources-live-"));
  const data = join(root, "state/data");
  mkdirSync(join(data, "images"), { recursive: true });
  const ctx = {
    tenantId: "vera", tenant: { credentials: {}, servers: [{ name: "wa", hosted: { kind: "openwa", account: "a" } }, { name: "tg", hosted: { kind: "telegram", account: "a" } }] },
    helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: data,
    mongo: { container: "vera-mongo", user: "vera", password: "pw", db: "LibreChat" }, project: "vera",
    composeVolumes: ["librechat-data", "hindsight-data", "openwa-data", "telegram-data", "proxy-data", "proxy-config"],
  };
  const reads = [];
  const forbidden = (what) => async () => { throw new Error(`a backup of a running installation must not ${what}`); };
  const docker = {
    isRunning: async () => true,
    listVolumes: async () => ["vera--shop--profile"],
    volumeLabels: async () => ({}),
    pathsPresent: async () => [],
    runningWithLabels: async () => ["vera-browser-shop"],
    stop: forbidden("stop a container"),
    start: forbidden("start a container"),
    run: async (args) => { if (args.some((a) => ["stop", "start", "restart", "kill", "pause"].includes(a))) throw new Error(`a backup must not ${args[0]}`); return { code: 0, stdout: "", stderr: "" }; },
    source: (args) => { reads.push(args); return (async function* read() { yield Buffer.from(`bytes of ${args.slice(0, 3).join(" ")}`); })(); },
    tarVolumeOut: (volume) => { reads.push(["volume", volume]); return (async function* read() { yield Buffer.from(`volume ${volume}`); })(); },
  };
  return { ctx, docker, reads, root };
}

test("the plan of a running installation stops and restarts nothing: the head, Hindsight, OpenWA, Telegram and every browser profile are read while they run", async () => {
  const { ctx, docker, reads, root } = runningInstallation();
  const steps = await installPlan(ctx, { docker, visible: [root] });
  assert.ok(Array.isArray(steps) && steps.every((s) => typeof s.open === "function" && !("quiesce" in s) && !("leaveStopped" in s)), "a plan is steps, with no group that names what to stop");
  const ids = steps.map((s) => `${s.meta.kind}:${s.meta.key}`);
  assert.deepEqual(ids.filter((id) => /mongo|postgres|openwa|telegram|browser|hindsight|librechat-data/.test(id)), [
    "mongo:head", "volume:compose:librechat-data", "postgres:hindsight", "volume:compose:openwa-data", "volume:compose:telegram-data", "volume:browser:vera--shop--profile",
  ]);
  await writeBackup({ about: { tenantId: "vera" }, steps, sink: new Writable({ write: (_c, _e, cb) => cb() }), secret: { passphrase: "a long enough passphrase" } });
  assert.ok(reads.length >= 4, "every database and volume was read");
});

test("the head's database is dumped by mongodump and Hindsight's by pg_dump, each inside its own container, and Hindsight's files are not copied while it runs", async () => {
  const { ctx, docker, reads, root } = runningInstallation();
  const steps = await installPlan(ctx, { docker, visible: [root] });
  const mongo = steps.find((s) => s.meta.kind === "mongo");
  assert.equal(mongo.meta.encoding, "mongodump-archive-gzip");
  const postgres = steps.find((s) => s.meta.kind === "postgres");
  assert.equal(postgres.meta.encoding, "pg_dump-custom");
  assert.ok(!steps.some((s) => s.meta.key === "compose:hindsight-data"), "Hindsight's volume is not copied as files while its database runs");
  for await (const _ of mongo.open()) void _;
  for await (const _ of postgres.open()) void _;
  const [mongoCall, pgCall] = reads;
  assert.deepEqual(mongoCall.slice(0, 3), ["exec", "-i", "-e"]);
  assert.ok(mongoCall.includes("vera-mongo") && mongoCall.some((a) => /exec mongodump .*--archive --gzip/.test(a)), "mongodump --archive --gzip in the database's container");
  assert.ok(!mongoCall.some((a) => a === "pw"), "the password is handed over by name, never in the arguments");
  assert.deepEqual(pgCall.slice(0, 2), ["exec", "vera-hindsight"]);
  assert.ok(pgCall.includes("pg_dump") && pgCall.includes("--format=custom"), "pg_dump in custom format in Hindsight's container");
  assert.ok(pgCall.some((a) => a.includes("instance.json")), "the connection is read from the instance's own file inside the container, not written in an argument");
});

test("a Hindsight that is not running is read as its volume's files: a stopped database is a consistent copy, and nothing is started for it", async () => {
  const { ctx, docker, root } = runningInstallation();
  docker.isRunning = async (name) => name !== "vera-hindsight";
  const steps = await installPlan(ctx, { docker, visible: [root] });
  assert.ok(steps.some((s) => s.meta.kind === "volume" && s.meta.key === "compose:hindsight-data"));
  assert.ok(!steps.some((s) => s.meta.kind === "postgres"));
});

test("an installation with no Hindsight volume has no memory entry, running or not", async () => {
  const { ctx, docker, root } = runningInstallation();
  docker.volumeLabels = async (name) => (name === "vera_hindsight-data" ? null : {});
  const steps = await installPlan(ctx, { docker, visible: [root] });
  assert.ok(!steps.some((s) => s.meta.kind === "postgres" || s.meta.key === "compose:hindsight-data"));
});
