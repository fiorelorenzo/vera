import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { createDocker } from "./docker.mjs";
import { ArchiveError, createArchiveWriter } from "./format.mjs";
import { buildManifest } from "./manifest.mjs";
import { RestoreError, freshReasons, restoreBackup, treeTarget, verifyArchive } from "./restore.mjs";
import { treeSource } from "./sources.mjs";
import { readStamp, renderedEmbedding } from "../update/reembed.mjs";

const PASS = { passphrase: "a long enough passphrase" };

/** An installation as `veractl install` leaves it, in a temp directory: only what a restore reads. */
function installation(id = "vera") {
  const root = mkdtempSync(join(tmpdir(), "restore-"));
  const home = join(root, "admin");
  const svc = join(root, "home");
  const state = join(home, ".local/state/vera", id);
  const config = join(home, ".config/vera");
  const product = join(root, "product");
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  mongodb:\n    image: mongo:8.0.20\nvolumes:\n  librechat-data:\n  hindsight-data:\n");
  for (const dir of [state, join(state, "data"), join(state, "push"), join(config, "tenants", id), join(config, "credentials", id), join(svc, ".local/state"), join(state, "artifacts-none")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, "tenants", id, "tenant.yaml"), `id: ${id}\n`);
  writeFileSync(join(config, "credentials", id, "JWT_SECRET"), "fresh-secret\n", { mode: 0o600 });
  writeFileSync(join(state, "compose.env"), [
    `VERA_STATE=${state}`, `VERA_REPO=${product}`, `VERA_DATA=${join(state, "data")}`, `VERA_PUSH_STATE=${join(state, "push")}`,
    `VERA_SKILLS=${join(state, "skills-none")}`, `VERA_ARTIFACTS=${join(state, "artifacts-none")}`,
    `VERA_HOME=${home}`, `VERA_SVC_HOME=${svc}`, `VERA_CONFIG_HOME=${config}`, `VERA_TENANT_ID=${id}`,
    `VERA_TENANT_DIR=${join(config, "tenants", id)}`, `VERA_CLIENTS_DIR=${join(config, "credentials")}`,
    "VERA_DB_URI=mongodb://vera:pw@127.0.0.1:27018/LibreChat?authSource=admin", "VERA_SERVICES_IMAGE=services:test",
  ].join("\n") + "\n");
  return { root, state, config, id, creds: join(config, "credentials", id), push: join(state, "push") };
}

/** The real `tar`/`git` children of the docker object, with the engine replaced by a script that records what it was asked. */
function fakeEngine({ counts = { conversations: 0, messages: 0, files: 0, users: 1 } } = {}) {
  const calls = [];
  const real = createDocker();
  const docker = {
    ...real,
    calls,
    async run(args, opts = {}) {
      calls.push(args.join(" "));
      if (opts.cmd) return real.run(args, opts);
      if (args.some((a) => /mongosh/.test(a))) return { code: 0, stdout: `${JSON.stringify(counts)}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async must(args) { calls.push(args.join(" ")); return { code: 0, stdout: "", stderr: "" }; },
    async isRunning() { return true; },
    async stop(names) { calls.push(`stop ${names.join(",")}`); },
    async start(names) { calls.push(`start ${names.join(",")}`); },
    async listVolumes() { return []; },
    async runningWithLabels() { return []; },
    async removeContainers() {},
  };
  return docker;
}

const deps = (record = []) => ({ render: async () => { record.push("render"); }, up: async () => { record.push("up"); return { exitCode: 0 }; }, buildHead: async () => { record.push("buildHead"); } });

/** An archive file with a manifest and the given entries: `[{ meta, bytes }]`. */
async function archiveOf(dir, { tenantId = "vera", entries, secret = PASS, skipFromManifest = false }) {
  const file = join(dir, "backup.asbk");
  const manifest = buildManifest({ tenantId, entries: entries.map((e) => e.meta) });
  if (skipFromManifest) manifest.entries = manifest.entries.slice(0, -1);
  const out = createWriteStream(file);
  const writer = await createArchiveWriter(out, secret);
  await writer.addBuffer({ kind: "manifest", key: "manifest" }, Buffer.from(JSON.stringify(manifest)));
  for (const e of entries) await writer.addBuffer(e.meta, e.bytes);
  await writer.close();
  return file;
}

/** A real tar of a few files, as a tree entry carries it. */
async function tarOf(files) {
  const dir = mkdtempSync(join(tmpdir(), "tar-"));
  for (const [rel, text, mode] of files) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text, { mode: mode ?? 0o644 });
  }
  const chunks = [];
  for await (const c of treeSource({ base: dir, paths: ["."] }, { docker: createDocker(), what: "test" })) chunks.push(c);
  return Buffer.concat(chunks);
}

test("a restore onto an installation that holds a conversation is refused, and nothing was stopped or written", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[]"]]) }] });
  const docker = fakeEngine({ counts: { conversations: 3, messages: 40, files: 1, users: 2 } });
  await assert.rejects(
    restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), sleep: async () => {} }),
    (err) => err instanceof RestoreError && /not empty: it holds 3 conversations, 40 messages, 1 uploaded file/.test(err.message) && /--force/.test(err.message),
  );
  assert.ok(!docker.calls.some((c) => / stop$/.test(c) || c.startsWith("stop ")), "the installation was not stopped");
  assert.deepEqual(readdirSync(fx.push), [], "no file was written");
});

test("an installation that holds only what the installer made is fresh: its two accounts do not count, a third does", () => {
  assert.deepEqual(freshReasons({ counts: { conversations: 0, messages: 0, files: 0, users: 2 } }), []);
  assert.deepEqual(freshReasons({ counts: { conversations: 0, messages: 0, files: 0, users: 3 } }), ["3 accounts (the installer makes at most 2)"]);
  assert.deepEqual(freshReasons({ counts: { conversations: 0, messages: 0, files: 0, users: 1 }, artifactEntries: 2, madeProfiles: ["shop"] }), ["2 saved artifacts", "1 browser profile made in Settings (shop)"]);
});

test("the workspace tree goes back to the workspace folder of the data directory, and a workspace that holds files makes the installation not fresh", () => {
  assert.deepEqual(treeTarget("workspace", { workspaceDir: "/data/workspace" }), { base: "/data/workspace", secret: false });
  assert.deepEqual(freshReasons({ counts: { conversations: 0, messages: 0, files: 0, users: 1 }, workspaceEntries: 1 }), ["1 workspace folder"]);
  assert.deepEqual(freshReasons({ counts: { conversations: 0, messages: 0, files: 0, users: 1 }, workspaceEntries: 0 }), []);
});

test("a wrong passphrase stops a restore before the machine is looked at, let alone changed", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) }] });
  const docker = fakeEngine();
  await assert.rejects(restoreBackup({ open: () => createReadStream(file), secret: { passphrase: "some other passphrase" }, stateDir: fx.state, docker, deps: deps() }), (err) => err instanceof ArchiveError && err.code === "wrong_secret");
  assert.deepEqual(docker.calls, [], "the engine was not asked anything");
});

test("a backup of another tenant is refused, naming the id to install with", async () => {
  const fx = installation("vera");
  const file = await archiveOf(fx.root, { tenantId: "other", entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) }] });
  await assert.rejects(restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker: fakeEngine(), deps: deps() }), (err) => err instanceof RestoreError && /--id other/.test(err.message));
});

test("an archive whose manifest does not match what it carries is refused whole, before anything changes", async () => {
  const fx = installation();
  const entries = [
    { meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) },
    { meta: { kind: "tree", key: "svc-state", paths: [], whole: true }, bytes: await tarOf([["b", "2"]]) },
  ];
  const file = await archiveOf(fx.root, { entries, skipFromManifest: true });
  await assert.rejects(verifyArchive({ open: () => createReadStream(file), secret: PASS }), (err) => err instanceof RestoreError && /not consistent/.test(err.message));
});

// `install.sh --skip-up` starts nothing: no head, and no database either. A restore onto that installation starts the database itself, to ask whether it is empty, and needs no other container.
test("a restore onto an installation made with --skip-up (nothing running) starts the database itself and restores", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[1]"]]) }] });
  const docker = fakeEngine();
  docker.isRunning = async () => false;
  const record = [];
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(record), skipUp: true, sleep: async () => {} });
  assert.ok(docker.calls.some((c) => /up -d mongodb$/.test(c)), "the database was started to be asked");
  assert.deepEqual(result.applied, ["tree:push"]);
  assert.deepEqual(readdirSync(fx.push), ["subscriptions.json"]);
  assert.deepEqual(record, ["render"], "--skip-up on the restore starts nothing more");
});

test("a forced restore stops the installation, replaces the credentials and the push state whole, keeps a private mode, renders with the restored files and starts", async () => {
  const fx = installation();
  writeFileSync(join(fx.push, "stale.json"), "old");
  const entries = [
    { meta: { kind: "tree", key: "config", paths: ["vault.key", "identity/vera.key"], whole: false }, bytes: await tarOf([["vault.key", "VAULT", 0o600], ["identity/vera.key", "IDENT", 0o600]]) },
    { meta: { kind: "tree", key: "credentials", paths: [], whole: true }, bytes: await tarOf([["JWT_SECRET", "restored-secret", 0o600], ["MONGO_PASSWORD", "mp", 0o600]]) },
    { meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[1]"]]) },
  ];
  const file = await archiveOf(fx.root, { entries });
  const record = [];
  const docker = fakeEngine({ counts: { conversations: 9, messages: 9, files: 0, users: 5 } });
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(record), force: true, sleep: async () => {} });

  assert.deepEqual(result.applied, ["tree:config", "tree:credentials", "tree:push"]);
  assert.equal(readFileSync(join(fx.creds, "JWT_SECRET"), "utf8"), "restored-secret", "the credentials are the backup's, not the fresh ones");
  assert.ok(existsSync(join(fx.creds, "MONGO_PASSWORD")));
  assert.equal(statSync(join(fx.creds, "JWT_SECRET")).mode & 0o777, 0o600);
  assert.equal(statSync(fx.creds).mode & 0o777, 0o700, "the credentials directory stays private");
  assert.equal(statSync(join(fx.config, "identity")).mode & 0o777, 0o700, "a directory made for a key is private");
  assert.equal(readFileSync(join(fx.config, "vault.key"), "utf8"), "VAULT");
  assert.deepEqual(readdirSync(fx.push), ["subscriptions.json"], "the push state is replaced, not merged");
  assert.ok(docker.calls.some((c) => c.endsWith(" stop")), "the project was stopped");
  assert.deepEqual(record, ["render", "buildHead", "up"], "render once the credentials are in, the head's image, then up");
});

const memoryVolume = (embedding) => ({ meta: { kind: "volume", key: "compose:hindsight-data", volume: "vera_hindsight-data", role: "compose", logical: "hindsight-data", labels: {}, ...(embedding ? { embedding } : {}) }, bytes: Buffer.alloc(0) });

test("a backup whose memory was embedded with another model than this release configures is refused before anything is stopped or written: restored, it would answer every recall with the wrong memories", async () => {
  for (const [embedding, label] of [[undefined, "a backup from before the model was written down (the image's own)"], ["local:default", "a backup that says so"]]) {
    const fx = installation();
    const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) }, memoryVolume(embedding)] });
    const docker = fakeEngine();
    await assert.rejects(
      restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), sleep: async () => {} }),
      (err) => err instanceof RestoreError && /embedded with local:default and this release configures onnx:intfloat\/multilingual-e5-small.*wrong memories.*release it was taken under/s.test(err.message),
      label,
    );
    assert.ok(!docker.calls.some((c) => / stop$/.test(c) || c.startsWith("stop ")), "the installation was not stopped");
    assert.equal(readStamp(fx.state), null, "nothing was written");
  }
});

test("a backup of memory embedded with this release's model is restored, and the stamp of the installation says so before the render that checks it", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) }, memoryVolume(renderedEmbedding())] });
  const seen = [];
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker: { ...fakeEngine(), volumeLabels: async () => ({}), createVolume: async () => {}, tarVolumeIn: async (_name, _image, stream) => { for await (const chunk of stream) void chunk; } }, deps: { ...deps(), render: async () => { seen.push(readStamp(fx.state)); } }, skipUp: true, force: true, sleep: async () => {} });
  assert.ok(result.applied.includes("volume:compose:hindsight-data"));
  assert.deepEqual(seen, [renderedEmbedding()]);
});
