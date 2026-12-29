// What a service that may not start a container over a host path (Settings, behind its Docker guard) reads of the installation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { installPlan, treeStep, adminStatePaths } from "./sources.mjs";
import { passkeyDomainFile } from "../passkey-domain.mjs";
import { Writable } from "node:stream";
import { writeBackup } from "./run.mjs";
import { createDocker } from "./docker.mjs";
import { execFileSync } from "node:child_process";

const HINDSIGHT = "ghcr.io/vectorize-io/hindsight:1.2.1@sha256:abc";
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

test("a backup carries the subscription proxy's sign-ins and none of the refused requests an earlier config wrote beside them", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-proxy-"));
  const data = join(root, "data");
  mkdirSync(join(data, "subscription-proxy/logs"), { recursive: true });
  writeFileSync(join(data, "subscription-proxy/claude-ann.json"), "{}");
  writeFileSync(join(data, "subscription-proxy/logs/error-v1-messages.log"), "=== REQUEST BODY ===");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: data,
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: [], project: "vera",
  };
  const docker = { ...createDocker(), listVolumes: async () => [], volumeLabels: async () => null };
  const step = (await installPlan(ctx, { docker, visible: [root] })).find((s) => s.meta.key === "data");
  const chunks = [];
  for await (const chunk of step.open(() => {})) chunks.push(chunk);
  assert.deepEqual(execFileSync("tar", ["-tf", "-"], { input: Buffer.concat(chunks), encoding: "utf8" }).trim().split("\n").sort(), ["subscription-proxy/", "subscription-proxy/claude-ann.json"]);
  rmSync(root, { recursive: true, force: true });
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

test("the keys are copied after the credential files they seal, so a value saved while those are read is not sealed with a key the copy lacks", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-keys-"));
  for (const dir of ["config/vault-keys", "cred"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "config/vault.key"), "k\n");
  writeFileSync(join(root, "cred/a.token"), "v\n");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: join(root, "state"), svcState: join(root, "svc"), dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: [], project: "vera",
  };
  const steps = (await installPlan(ctx, { docker: { listVolumes: async () => [], volumeLabels: async () => null, pathsPresent: async () => [] } })).map((s) => `${s.meta.kind}:${s.meta.key}`);
  // And still before the database, the first entry a restore renders ahead of.
  assert.deepEqual(steps, ["tree:credentials", "tree:config", "mongo:head"]);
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
  assert.deepEqual(steps.find((s) => s.meta.key === "workspace").meta, { kind: "tree", key: "workspace", paths: [], whole: true, excludes: ["./scratch", "./desktops", "./drafts"] });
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
    const docker = { listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null, stateOf: async () => ({ status: running ? "running" : "exited", image: HINDSIGHT }) };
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
    stateOf: async () => ({ status: "running", image: HINDSIGHT }),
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
  assert.equal(postgres.meta.hindsightImage, HINDSIGHT, "the entry names the Hindsight that made the schema: a restore loads it only into the same one");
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
  docker.stateOf = async () => ({ status: "exited", image: HINDSIGHT });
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

test("Hindsight's files are copied only from a container that has stopped or was never started; a container in any other state is an error, and one that starts before the read stops it", async () => {
  const { ctx, docker, root } = runningInstallation();
  const kinds = async () => (await installPlan(ctx, { docker, visible: [root] })).filter((s) => /hindsight/.test(s.meta.key)).map((s) => `${s.meta.kind}:${s.meta.key}`);
  for (const status of ["exited", "created"]) {
    docker.stateOf = async () => ({ status, image: HINDSIGHT });
    assert.deepEqual(await kinds(), ["volume:compose:hindsight-data"], status);
  }
  docker.stateOf = async () => null;
  assert.deepEqual(await kinds(), ["volume:compose:hindsight-data"], "no container at all: nothing writes to the volume");
  for (const status of ["restarting", "paused", "removing", "dead"]) {
    docker.stateOf = async () => ({ status, image: HINDSIGHT });
    await assert.rejects(installPlan(ctx, { docker, visible: [root] }), new RegExp(`Hindsight is ${status}`), status);
  }
  // Stopped when the plan is made, started by the time its files are read: not read.
  let status = "exited";
  docker.stateOf = async () => ({ status, image: HINDSIGHT });
  const files = (await installPlan(ctx, { docker, visible: [root] })).find((s) => s.meta.key === "compose:hindsight-data");
  status = "running";
  await assert.rejects(async () => { for await (const _ of files.open(() => {})) void _; }, /Hindsight started \(running\) after the backup was planned.*run the backup again/);
  status = "exited";
  const chunks = [];
  for await (const c of files.open(() => {})) chunks.push(c);
  assert.equal(Buffer.concat(chunks).toString(), "volume vera_hindsight-data", "still stopped: its files are read");
});

test("a tar that exits 1 on a tree or a volume read while its service runs is reported by name, and a clean one says nothing", async () => {
  const { ctx, docker, root } = runningInstallation();
  let exit = 1;
  docker.tarVolumeOut = (volume, _image, { onExit }) => (async function* read() { yield Buffer.from(volume); onExit(exit); })();
  docker.stateOf = async () => ({ status: "exited", image: HINDSIGHT });
  const steps = await installPlan(ctx, { docker, visible: [root] });
  const said = [];
  for (const step of steps.filter((s) => s.meta.kind === "volume")) for await (const _ of step.open((text) => said.push(`${step.meta.key}: ${text}`))) void _;
  assert.ok(said.some((t) => /^compose:openwa-data: files of the volume vera_openwa-data changed while they were read, so its copy is not a snapshot/.test(t)));
  assert.equal(said.length, steps.filter((s) => s.meta.kind === "volume").length);
  said.length = 0;
  exit = 0;
  for (const step of steps.filter((s) => s.meta.kind === "volume")) for await (const _ of step.open((text) => said.push(text))) void _;
  assert.deepEqual(said, []);
});

test("a backup carries neither the coding work's run records nor the sealed GitHub App records, and everything else of the same folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-coding-"));
  const state = join(root, "state");
  const svc = join(root, "svc");
  mkdirSync(join(svc, "agent-pickup/runs"), { recursive: true });
  mkdirSync(join(svc, "agent-pickup/worktrees"), { recursive: true });
  mkdirSync(join(svc, "agent-escalation/gates"), { recursive: true });
  writeFileSync(join(svc, "agent-pickup/runs/eng-1.json"), "{}");
  writeFileSync(join(svc, "agent-escalation/gates/g.json"), "{}");
  mkdirSync(join(svc, "vera/vera/code"), { recursive: true });
  writeFileSync(join(svc, "vera/vera/code/claims.json"), "{}");
  mkdirSync(join(state, "settings/github"), { recursive: true });
  writeFileSync(join(state, "settings/github/app.json"), "{}");
  writeFileSync(join(state, "settings/audit.jsonl"), "{}");
  const ctx = {
    tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
    skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: state, svcState: svc, dataDir: join(root, "data"),
    mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: [], project: "vera",
  };
  const docker = { ...createDocker(), listVolumes: async () => [], volumeLabels: async () => null, pathsPresent: async () => [] };
  const steps = await installPlan(ctx, { docker });
  const listing = async (key) => {
    const chunks = [];
    for await (const c of steps.find((s) => s.meta.key === key).open()) chunks.push(c);
    const file = join(root, `${key}.tar`);
    writeFileSync(file, Buffer.concat(chunks));
    return execFileSync("tar", ["-tf", file], { encoding: "utf8" });
  };
  const svcList = await listing("svc-state");
  assert.match(svcList, /agent-escalation\/gates\/g\.json/, "the other services' state is carried");
  assert.match(svcList, /vera\/vera\/code\/claims\.json/, "Vera Code's claims are carried");
  assert.doesNotMatch(svcList, /agent-pickup/, "the run records, transcripts and worktrees are not");
  const stateList = await listing("state");
  assert.match(stateList, /settings\/audit\.jsonl/, "the Settings service's other files are carried");
  assert.doesNotMatch(stateList, /settings\/github/, "the sealed GitHub App records are not");
});

test("a backup carries the domain passkeys were made on, so a restore onto another one is still refused", () => {
  assert.ok(adminStatePaths("/nowhere").includes(basename(passkeyDomainFile("/nowhere"))));
  assert.ok(adminStatePaths("/nowhere").includes("teams-were-on"));
});

test("a memory in an outside database is dumped from there, running Hindsight or not, with its place and mark; none is taken half put back, or without the file that names it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sources-outside-"));
  const state = join(root, "state");
  try {
    mkdirSync(join(state, "update"), { recursive: true });
    const claim = "11111111-1111-4111-8111-111111111111";
    writeFileSync(join(state, "update", "hindsight-database.json"), JSON.stringify({ database: "db.example.test:5432/memory", claim }));
    const ctx = {
      tenantId: "vera", tenant: { credentials: {} }, helperImage: "none:test", hindsightImage: HINDSIGHT, tenantsRoot: join(root, "tenants"), configHome: join(root, "config"), credentialRoot: join(root, "cred"), clientsDir: join(root, "clients"),
      skillsDir: null, svcSkillsDir: null, artifactsDir: null, pushDir: join(root, "push"), stateDir: state, svcState: join(root, "svc"), dataDir: join(root, "data"),
      mongo: { container: "vera-mongo", db: "LibreChat" }, composeVolumes: ["hindsight-data"], project: "vera",
    };
    const reads = [];
    let marked = "0";
    const asked = [];
    const run = async (args) => (asked.push(args), { code: 0, stdout: args[0] === "wait" ? `${marked}\n` : "", stderr: args[0] === "logs" ? "vera: a move left this database behind\n" : "" });
    const docker = { run, listVolumes: async () => [], volumeLabels: async () => ({}), pathsPresent: async () => [], tarVolumeOut: () => null, stateOf: async () => ({ status: "exited", image: HINDSIGHT }), source: (args, _what, opts) => reads.push({ args, env: opts.env }) };
    await assert.rejects(installPlan(ctx, { docker }), /db\.example\.test:5432\/memory.*does not name it/, "a copy around it would look whole");
    const password = ["s3", "cret"].join("");
    writeFileSync(join(state, "hindsight.env"), `HINDSIGHT_API_DATABASE_URL=postgresql://app:${password}@db.example.test/memory\n`);
    const memory = (await installPlan(ctx, { docker })).filter((s) => /hindsight/.test(s.meta.key));
    assert.deepEqual(memory.map((s) => [s.meta.kind, s.meta.key, s.meta.database, s.meta.claim, s.meta.hindsightImage]), [["postgres", "hindsight", "db.example.test:5432/memory", claim, HINDSIGHT]]);
    memory[0].open();
    assert.ok(reads[0].args.includes("pg_dump") && !reads[0].args.some((a) => a.includes(password)));
    assert.equal(reads[0].env.PGPASSWORD, password);
    const check = asked.find((args) => args[0] === "run").at(-1);
    assert.ok(check.includes("pg_database") && !/CREATE TABLE|INSERT INTO/.test(check), "the mark is asked, and nothing is written");

    marked = "3";
    await assert.rejects(installPlan(ctx, { docker }), /backup: .*is refused: a move left this database behind/);
    marked = "0";
    const stamp = join(state, "update", "hindsight-database.json");
    const settled = readFileSync(stamp, "utf8");
    writeFileSync(stamp, JSON.stringify({ ...JSON.parse(settled), moved: "old.example.test:5432/memory" }));
    await assert.rejects(installPlan(ctx, { docker }), /given another address/);
    writeFileSync(stamp, JSON.stringify({ ...JSON.parse(settled), state: "loading", by: "restore" }));
    await assert.rejects(installPlan(ctx, { docker }), /a restore did not finish/);
    writeFileSync(stamp, settled);

    writeFileSync(join(state, "update", "data-copies.json"), JSON.stringify({ copies: [{ copy: "/x/dump", dump: true, phase: "restoring" }] }));
    await assert.rejects(installPlan(ctx, { docker }), /half put back from \/x\/dump/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
