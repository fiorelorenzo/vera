import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { spawnSync } from "node:child_process";
import { createDocker } from "./docker.mjs";
import { ArchiveError, createArchiveWriter } from "./format.mjs";
import { buildManifest } from "./manifest.mjs";
import { RestoreError, freshReasons, restoreBackup, treeTarget, verifyArchive } from "./restore.mjs";
import { treeSource, treeStep } from "./sources.mjs";
import { readStamp, renderedEmbedding } from "../update/reembed.mjs";

const PASS = { passphrase: "a long enough passphrase" };
const HINDSIGHT_IMAGE = "ghcr.io/vectorize-io/hindsight:1.2.1@sha256:abc";

/** An installation as `veractl install` leaves it, in a temp directory: only what a restore reads. */
function installation(id = "vera") {
  const root = mkdtempSync(join(tmpdir(), "restore-"));
  const home = join(root, "admin");
  const svc = join(root, "home");
  const state = join(home, ".local/state/vera", id);
  const config = join(home, ".config/vera");
  const product = join(root, "product");
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  mongodb:\n    image: mongo:8.0.20\n  hindsight:\n    image: " + HINDSIGHT_IMAGE + "\nvolumes:\n  librechat-data:\n  hindsight-data:\n");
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
async function archiveOf(dir, { tenantId = "vera", entries, secret = PASS, skipFromManifest = false, storage }) {
  const file = join(dir, "backup.asbk");
  const manifest = buildManifest({ tenantId, storage, entries: entries.map((e) => e.meta) });
  if (skipFromManifest) manifest.entries = manifest.entries.slice(0, -1);
  const out = createWriteStream(file);
  const writer = await createArchiveWriter(out, secret);
  await writer.addBuffer({ kind: "manifest", key: "manifest" }, Buffer.from(JSON.stringify(manifest)));
  for (const e of entries) await writer.addBuffer(e.meta, e.bytes);
  await writer.close();
  return file;
}

/** A real tar of a few files, as a tree entry carries it. */
async function tarOf(files, paths = ["."]) {
  const dir = mkdtempSync(join(tmpdir(), "tar-"));
  for (const [rel, text, mode] of files) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text, { mode: mode ?? 0o644 });
  }
  const chunks = [];
  for await (const c of treeSource({ base: dir, paths }, { docker: createDocker(), what: "test" })) chunks.push(c);
  return Buffer.concat(chunks);
}

test("a backup made on the Cloudflare tunnel is refused in words, before the installation is looked at or changed", async () => {
  const fx = installation();
  const docker = fakeEngine();
  const tenant = "id: vera\ndeploy:\n  ingress:\n    kind: tunnel\n    tunnelTokenRef: TUNNEL_TOKEN\n";
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "tenant", paths: ["vera"], whole: false }, bytes: await tarOf([["vera/tenant.yaml", tenant]], ["vera"]) }] });
  await assert.rejects(
    restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps() }),
    (err) => err instanceof RestoreError && /Cloudflare tunnel was removed: use deploy\.ingress\.kind acme/.test(err.message) && /release it was taken under/.test(err.message),
  );
  assert.deepEqual(docker.calls, []);
});

test("a copy whose files are in a bucket names the bucket, and is refused before anything changes when the bucket does not answer", async () => {
  const fx = installation();
  const storage = { kind: "s3", bucket: "vera-files", region: "eu-central-1" };
  const file = await archiveOf(fx.root, { storage, entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[]"]]) }] });
  const docker = fakeEngine();
  const asked = [];
  const log = [];
  await assert.rejects(
    restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, log: (l) => log.push(l), sleep: async () => {}, deps: { ...deps(), checkBucket: async (s) => { asked.push(s); throw new Error("the bucket vera-files does not answer"); } } }),
    (err) => err instanceof RestoreError && /vera-files does not answer.*nothing was changed/.test(err.message),
  );
  assert.deepEqual(asked, [storage]);
  assert.ok(log.some((l) => /not in the backup: they are in the bucket vera-files/.test(l)));
  assert.ok(!docker.calls.some((c) => / stop$/.test(c) || c.startsWith("stop ")), "the installation was not stopped");
  assert.deepEqual(readdirSync(fx.push), []);
});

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

/** Every path under `root` as `relative path -> kind, mode and (for a file) content`, so a round trip is one deepEqual. */
function treeOf(root, base = root, out = {}) {
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name);
    const st = lstatSync(full);
    const rel = full.slice(base.length + 1);
    if (st.isDirectory()) {
      out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
      treeOf(full, base, out);
    } else out[rel] = `file ${(st.mode & 0o777).toString(8)} ${readFileSync(full, "utf8")}`;
  }
  return out;
}

test("two people's workspace folders, with their voices, homes and trash and files of different modes, come back from a backup with the same content and modes, and what the installation held there is replaced", async () => {
  const fx = installation();
  const source = mkdtempSync(join(tmpdir(), "workspace-source-"));
  const files = [
    ["people/u-uA/files/elia/notes.md", "alice's notes", 0o644],
    ["people/u-uA/files/elia/invoices/2026-11/Fattura.pdf", "%PDF alice", 0o600],
    ["people/u-uA/files/lucia/run.sh", "#!/bin/sh\necho alice", 0o755],
    ["people/u-uA/home/elia/.local/pypkgs/pkg.py", "x = 1", 0o640],
    ["people/u-uA/trash/elia/2026-12-01T10-00-00-000Z-abc123/item", "deleted by alice", 0o664],
    ["people/u-uB/files/elia/return.txt", "bob's tax return", 0o400],
    ["people/u-uB/files/elia/shared/readme.txt", "bob's readme", 0o660],
    ["people/u-uB/files/mail/tool", "#!/bin/sh\necho bob", 0o700],
  ];
  for (const [rel, text, mode] of files) {
    mkdirSync(join(source, rel, ".."), { recursive: true });
    writeFileSync(join(source, rel), text);
    chmodSync(join(source, rel), mode);
  }
  // Folders of different modes too, whatever the umask of the machine the test runs on.
  chmodSync(join(source, "people/u-uA/files/elia/invoices"), 0o750);
  chmodSync(join(source, "people/u-uB"), 0o700);
  chmodSync(join(source, "people/u-uB/files/elia/shared"), 0o770);
  const step = await treeStep({ key: "workspace", base: source, whole: true }, { docker: createDocker() });
  assert.deepEqual(step.meta, { kind: "tree", key: "workspace", paths: [], whole: true });
  const chunks = [];
  for await (const c of step.open()) chunks.push(c);
  const file = await archiveOf(fx.root, { entries: [{ meta: step.meta, bytes: Buffer.concat(chunks) }] });

  // The installation being restored onto holds a person's file of its own, which a restore replaces whole.
  const target = join(fx.state, "data", "workspace");
  mkdirSync(join(target, "people/u-uZ/files/elia"), { recursive: true });
  writeFileSync(join(target, "people/u-uZ/files/elia/stale.txt"), "stale");
  const docker = fakeEngine({ counts: { conversations: 1, messages: 1, files: 0, users: 3 } });
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, sleep: async () => {} });

  assert.deepEqual(result.applied, ["tree:workspace"]);
  const expected = treeOf(source);
  assert.deepEqual(treeOf(target), expected, "every folder and file, with its mode and content, is the backup's, and the file that was there is gone");
  assert.equal(expected["people/u-uB/files/elia/return.txt"], "file 400 bob's tax return");
  assert.equal(expected["people/u-uA/files/lucia/run.sh"].startsWith("file 755 "), true);
  assert.equal(statSync(join(target, "people/u-uB/files/elia/return.txt")).mode & 0o777, 0o400);
  assert.equal(statSync(join(target, "people/u-uB")).mode & 0o777, 0o700);
  assert.equal(existsSync(join(target, "people/u-uZ")), false);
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

/** The engine of a restore of databases: what `exec -i` is given on stdin is kept, with the command, and Hindsight reports healthy on its third look. */
function databaseEngine({ hindsightVolume = true } = {}) {
  const docker = fakeEngine();
  const realSink = docker.sink;
  const loads = [];
  let looks = 0;
  Object.assign(docker, {
    loads,
    async sink(args, what, readable, opts) {
      if (args[0] !== "exec") return realSink(args, what, readable, opts);
      const chunks = [];
      for await (const c of readable) chunks.push(c);
      docker.calls.push(`load ${args.find((a) => /mongorestore|pg_restore/.test(a))?.slice(0, 40) ?? args.join(" ")}`);
      loads.push({ args, bytes: Buffer.concat(chunks).toString() });
    },
    async volumeLabels() { return hindsightVolume ? {} : null; },
    async emptyVolume(volume, _image, { keep } = {}) { docker.calls.push(`empty ${volume}${keep ? ` keep ${keep}` : ""}`); },
    async healthOf() { looks += 1; return looks < 3 ? "starting" : "healthy"; },
    async createVolume() {},
    async tarVolumeIn(name, _image, stream) { docker.calls.push(`volume ${name}`); for await (const chunk of stream) void chunk; },
  });
  return docker;
}

const databaseEntries = async (embedding = renderedEmbedding(), hindsightImage = HINDSIGHT_IMAGE) => [
  { meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[1]"]]) },
  { meta: { kind: "mongo", key: "head", db: "LibreChat", encoding: "mongodump-archive-gzip" }, bytes: Buffer.from("the mongodump archive") },
  { meta: { kind: "postgres", key: "hindsight", encoding: "pg_dump-custom", hindsightImage, embedding }, bytes: Buffer.from("the pg_dump archive") },
];

test("a backup in the new format is restored: the head's dump goes back with mongorestore and Hindsight's with pg_restore, Hindsight made afresh and healthy first, each stopped again after", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries() });
  const docker = databaseEngine();
  const record = [];
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(record), force: true, sleep: async () => {} });

  assert.deepEqual(result.applied, ["tree:push", "mongo:head", "postgres:hindsight"]);
  const [mongo, memory] = docker.loads;
  assert.equal(mongo.bytes, "the mongodump archive");
  assert.ok(mongo.args.includes("vera-mongo") && mongo.args.some((a) => /exec mongorestore .*--archive --gzip --drop/.test(a)), "mongorestore in the database's container");
  assert.equal(memory.bytes, "the pg_dump archive");
  assert.deepEqual(memory.args.slice(0, 3), ["exec", "-i", "vera-hindsight"]);
  const reset = docker.calls.find((c) => /DROP SCHEMA/.test(c));
  assert.ok(reset && /DROP EXTENSION/.test(reset) && /CREATE SCHEMA public/.test(reset), "the database Hindsight migrated is emptied, extensions and schemas, before the dump goes in");
  assert.ok(docker.calls.indexOf(reset) < docker.calls.findIndex((c) => /^load .*pg_restore/.test(c)));
  assert.ok(memory.args.includes("pg_restore") && memory.args.includes("--clean") && memory.args.includes("--single-transaction"), "pg_restore into Hindsight's own database, in one transaction");
  const at = (re) => {
    const i = docker.calls.findIndex((c) => re.test(c));
    assert.ok(i > -1, `the engine was asked ${re}`);
    return i;
  };
  assert.ok(at(/up -d mongodb$/) < at(/^load .*mongorestore/) && at(/^load .*mongorestore/) < at(/^stop vera-mongo$/));
  assert.ok(at(/^empty vera_hindsight-data keep huggingface$/) < at(/up -d hindsight$/), "an old database is emptied before Hindsight makes its own");
  assert.ok(at(/up -d hindsight$/) < at(/^load .*pg_restore/) && at(/^load .*pg_restore/) < at(/^stop vera-hindsight$/), "loaded between its start and its stop");
  assert.ok(!docker.calls.some((c) => c === "volume vera_hindsight-data"), "its files are not unpacked");
  assert.deepEqual(record, ["render", "buildHead", "up"]);
});

test("the head's database is loaded only once the server that stays answers, not the temporary one a new data directory is first served by", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries() });
  const bin = mkdtempSync(join(tmpdir(), "restore-mongo-"));
  // The container while mongod's entrypoint makes the user: the temporary server answers on the loopback; the one that stays, on the container's address, a few asks later.
  writeFileSync(join(bin, "hostname"), "#!/bin/sh\necho 10.0.0.2\n", { mode: 0o755 });
  writeFileSync(join(bin, "mongosh"), `#!/bin/sh\ncase "$*" in *"--host 127.0.0.1"*) ;; *) echo ask >> ${bin}/asks; [ "$(wc -l < ${bin}/asks)" -ge 3 ] || exit 1; : > ${bin}/up ;; esac\necho '{"conversations":0,"messages":0,"files":0,"users":1}'\n`, { mode: 0o755 });
  const docker = databaseEngine();
  const run = docker.run.bind(docker);
  docker.run = async (args, opts) => {
    const script = args.find((a) => /mongosh/.test(a));
    if (!script) return run(args, opts);
    const asked = spawnSync("sh", ["-c", script], { env: { ...opts.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
    return { code: asked.status, stdout: asked.stdout, stderr: asked.stderr };
  };
  const sink = docker.sink.bind(docker);
  let stayed = null;
  docker.sink = async (args, ...rest) => {
    if (args.some((a) => /mongorestore/.test(a))) stayed = existsSync(join(bin, "up"));
    return sink(args, ...rest);
  };
  await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, sleep: async () => {} });
  assert.equal(stayed, true, "the dump went in after the server that stays had answered");
});

test("a restore of the new format onto an installation whose Hindsight has no volume yet starts it on a fresh one, and does not empty what is not there", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries() });
  const docker = databaseEngine({ hindsightVolume: false });
  await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, skipUp: true, sleep: async () => {} });
  assert.ok(!docker.calls.some((c) => c.startsWith("empty ")));
  assert.ok(docker.calls.some((c) => /up -d hindsight$/.test(c)));
});

test("a backup in the old format is still restored: Hindsight's volume is unpacked as files and the database dump goes back the same way", async () => {
  const fx = installation();
  const entries = [
    { meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["subscriptions.json", "[1]"]]) },
    { meta: { kind: "mongo", key: "head", db: "LibreChat", encoding: "mongodump-archive-gzip" }, bytes: Buffer.from("the mongodump archive") },
    memoryVolume(renderedEmbedding()),
    { meta: { kind: "volume", key: "browser:vera--shop--profile", volume: "vera--shop--profile", role: "browser", labels: { "com.vera.browser": "true" } }, bytes: Buffer.alloc(0) },
  ];
  const file = await archiveOf(fx.root, { entries });
  const docker = databaseEngine();
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, skipUp: true, sleep: async () => {} });
  assert.deepEqual(result.applied, ["tree:push", "mongo:head", "volume:compose:hindsight-data", "volume:browser:vera--shop--profile"]);
  assert.ok(docker.calls.includes("volume vera_hindsight-data") && docker.calls.includes("volume vera--shop--profile"));
  assert.ok(!docker.calls.some((c) => /up -d hindsight$|pg_restore/.test(c)), "no Hindsight is started and no dump is loaded for the old format");
  assert.equal(docker.loads.length, 1, "only the head's dump");
});

test("a new-format backup whose memory was embedded with another model than this release configures is refused before anything is stopped", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries("local:default") });
  const docker = databaseEngine();
  await assert.rejects(
    restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, sleep: async () => {} }),
    (err) => err instanceof RestoreError && /embedded with local:default and this release configures/.test(err.message),
  );
  assert.ok(!docker.calls.some((c) => / stop$/.test(c) || c.startsWith("stop ")), "the installation was not stopped");
});

test("a dump made by another Hindsight than this release runs is refused before anything is stopped or written, and so is one that does not say which", async () => {
  for (const [hindsightImage, said] of [["ghcr.io/vectorize-io/hindsight:1.1.0@sha256:def", /dumped from ghcr\.io\/vectorize-io\/hindsight:1\.1\.0.* and this release runs ghcr\.io\/vectorize-io\/hindsight:1\.2\.1.*release it was taken under/s], [null, /dumped from a Hindsight the backup does not name/]]) {
    const fx = installation();
    const file = await archiveOf(fx.root, { entries: await databaseEntries(renderedEmbedding(), hindsightImage) });
    const docker = databaseEngine();
    await assert.rejects(restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), force: true, sleep: async () => {} }), (err) => err instanceof RestoreError && said.test(err.message));
    assert.ok(!docker.calls.some((c) => / stop$/.test(c) || c.startsWith("stop ") || /up -d|DROP SCHEMA/.test(c)), "nothing was stopped, started or emptied");
    assert.equal(readStamp(fx.state), null, "nothing was written");
  }
});

test("a dump that pg_restore cannot load fails the restore and nothing after it runs: it is not reported as restored", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries() });
  const docker = databaseEngine();
  const sink = docker.sink;
  docker.sink = async (args, what, readable, opts) => {
    if (args.some((a) => a === "pg_restore")) {
      for await (const chunk of readable) void chunk;
      throw new Error("loading Hindsight's database failed (exit 1): pg_restore: error: could not execute query");
    }
    return sink(args, what, readable, opts);
  };
  const record = [];
  await assert.rejects(restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(record), force: true, skipUp: true, sleep: async () => {} }), /loading Hindsight's database failed.*pg_restore/);
  assert.deepEqual(record, ["render"], "the restore stopped there: no image was built, nothing was started");
});

test("restoring a backup made before the coding work was dropped reads past its run records and GitHub App records, and restores the rest", async () => {
  const fx = installation();
  const svc = mkdtempSync(join(tmpdir(), "old-svc-"));
  mkdirSync(join(svc, "agent-pickup/runs"), { recursive: true });
  mkdirSync(join(svc, "agent-escalation"), { recursive: true });
  writeFileSync(join(svc, "agent-pickup/runs/eng-1.json"), "{}");
  writeFileSync(join(svc, "agent-escalation/gate.json"), "{\"open\":true}");
  const oldState = mkdtempSync(join(tmpdir(), "old-state-"));
  mkdirSync(join(oldState, "settings/github"), { recursive: true });
  writeFileSync(join(oldState, "settings/github/app.json"), "{}");
  writeFileSync(join(oldState, "settings/audit.jsonl"), "{\"kept\":true}");
  const bytesOf = async (opts, deps) => { const chunks = []; for await (const c of treeSource(opts, { docker: createDocker(), what: "old", ...deps })) chunks.push(c); return Buffer.concat(chunks); };
  const entries = [
    { meta: { kind: "tree", key: "state", paths: ["settings"], whole: false }, bytes: await bytesOf({ base: oldState, paths: ["settings"] }) },
    { meta: { kind: "tree", key: "svc-state", paths: [], whole: true, excludes: ["./agent-pickup/worktrees"] }, bytes: await bytesOf({ base: svc, paths: ["."], excludes: ["./agent-pickup/worktrees"] }) },
  ];
  const file = await archiveOf(fx.root, { entries });
  const ctxSvc = join(fx.root, "home/.local/state");
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker: fakeEngine(), deps: deps(), force: true, skipUp: true, sleep: async () => {} });
  assert.deepEqual(result.applied, ["tree:state", "tree:svc-state"]);
  assert.equal(readFileSync(join(ctxSvc, "agent-escalation/gate.json"), "utf8"), "{\"open\":true}", "the rest of the services' state is back");
  assert.equal(existsSync(join(ctxSvc, "agent-pickup")), false, "the run records are not put back");
  assert.equal(readFileSync(join(fx.state, "settings/audit.jsonl"), "utf8"), "{\"kept\":true}", "the rest of Settings' state is back");
  assert.equal(existsSync(join(fx.state, "settings/github")), false, "the sealed GitHub App records are not");
});

/** A restore of a backup whose memory was in an outside database: the render writes the URL the restored tenant names, and the database answers what `held` says it holds. */
async function outsideRestore({ held = "0", refuse = false, force = false, standing = "serving", fail = false } = {}) {
  const fx = installation();
  const meta = { kind: "postgres", key: "hindsight", encoding: "pg_dump-custom", hindsightImage: HINDSIGHT_IMAGE, embedding: renderedEmbedding(), database: "db.example.test:5432/memory", claim: "11111111-1111-4111-8111-111111111111" };
  const file = await archiveOf(fx.root, { entries: [{ meta: { kind: "tree", key: "push", paths: [], whole: true }, bytes: await tarOf([["a", "1"]]) }, { meta, bytes: Buffer.from("the pg_dump archive") }] });
  const docker = fakeEngine();
  const loads = [];
  const sql = [];
  const { run, sink } = docker;
  Object.assign(docker, {
    async run(args, opts = {}) {
      // What the check of the database asks; everything else is the engine's.
      const check = !opts.cmd && (args[0] === "wait" || args[0] === "logs" || (args[0] === "run" && args[1] === "-d"));
      if (!check) return run.call(docker, args, opts);
      docker.calls.push(args.join(" "));
      if (args[0] === "run") sql.push(args.at(-1));
      if (args[0] === "wait") return { code: 0, stdout: refuse ? "3\n" : "0\n", stderr: "" };
      if (args[0] === "logs") return { code: 0, stdout: "", stderr: "psql: ERROR:  vera: the database is another installation's memory\n" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async must(args, _what, opts) {
      docker.calls.push(args.join(" "));
      const asks = (text) => args.some((a) => a.includes(text));
      return { code: 0, stdout: asks("memory_units") ? `${held}\n` : asks("/row/s/text()") ? `${standing}\n` : "", stderr: "", env: opts?.env };
    },
    async sink(args, what, readable, opts) {
      if (!args.includes("pg_restore")) return sink.call(docker, args, what, readable, opts);
      const chunks = [];
      for await (const c of readable) chunks.push(c);
      if (fail) throw new Error("pg_restore: could not execute query");
      loads.push({ args, env: opts.env, bytes: Buffer.concat(chunks).toString() });
      docker.calls.push(args.join(" "));
    },
  });
  const render = async () => writeFileSync(join(fx.state, "hindsight.env"), "HINDSIGHT_API_DATABASE_URL=postgresql://app@db.example.test/memory\n");
  const restore = (more) => restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: { ...deps(), render }, force, skipUp: true, sleep: async () => {}, ...more });
  return { fx, docker, loads, sql, restore };
}

test("a memory dumped from an outside database is loaded back into it: checked with the backup's mark, emptied, loaded, Hindsight never started", async () => {
  const w = await outsideRestore();
  const result = await w.restore();
  assert.ok(result.applied.includes("postgres:hindsight"));
  assert.deepEqual(w.loads.map((l) => l.bytes), ["the pg_dump archive"]);
  assert.ok(w.loads[0].args.includes("pg_restore") && !w.loads[0].args.includes("--clean"));
  assert.match(w.sql[0], /11111111-1111-4111-8111-111111111111/, "the mark of the installation the backup was taken from");
  const at = (re) => w.docker.calls.findIndex((c) => re.test(c));
  assert.ok(at(/create hindsight$/) < at(/^run -d /) && at(/^run -d /) < at(/DROP OWNED/) && at(/DROP OWNED/) < at(/--entrypoint pg_restore/));
  assert.ok(!w.docker.calls.some((c) => / up -d hindsight$/.test(c)));
  assert.match(readFileSync(join(w.fx.state, "update", "hindsight-database.json"), "utf8"), /db\.example\.test:5432\/memory.*11111111-/s);
});

test("an outside database that holds memories is left as it is unless the restore is forced, and one that is refused is not touched even then", async () => {
  const kept = await outsideRestore({ held: "42" });
  const result = await kept.restore();
  assert.deepEqual(result.applied, ["tree:push"]);
  assert.match(result.skipped.join(), /holds 42 memories, left as they are.*--force/);
  assert.ok(!kept.docker.calls.some((c) => /DROP OWNED|pg_restore/.test(c)));

  const forced = await outsideRestore({ held: "42", force: true });
  assert.ok((await forced.restore()).applied.includes("postgres:hindsight"));

  const foreign = await outsideRestore({ refuse: true, force: true });
  await assert.rejects(foreign.restore(), (err) => err instanceof RestoreError && /another installation's memory\. Nothing in it was changed/.test(err.message));
  assert.ok(!foreign.docker.calls.some((c) => /DROP OWNED|pg_restore/.test(c)));
});

const record = (w) => JSON.parse(readFileSync(join(w.fx.state, "update", "hindsight-database.json"), "utf8"));

test("a restore says the memory is loading before it stops anything and serving once it is whole; a load that fails leaves it loading, and the next restore loads over its own half", async () => {
  const failed = await outsideRestore({ fail: true });
  await assert.rejects(failed.restore(), /could not execute query/);
  assert.deepEqual([record(failed).state, record(failed).by], ["loading", "restore"], "nothing renders, starts or copies it until a restore finishes");

  const resumed = await outsideRestore({ held: "7", standing: "loading" });
  assert.ok((await resumed.restore()).applied.includes("postgres:hindsight"), "its own half is replaced unasked");
  assert.equal(record(resumed).state, "serving");
  const marked = resumed.docker.calls.findIndex((c) => /INSERT INTO public\.vera_installation .*'serving'/.test(c));
  assert.ok(marked > resumed.docker.calls.findIndex((c) => /--entrypoint pg_restore/.test(c)), "serving once loaded");
});

test("a database a move left behind is replaced only when forced: what it holds is older than the memory in use", async () => {
  const kept = await outsideRestore({ held: "42", standing: "retired" });
  await assert.rejects(kept.restore(), (err) => err instanceof RestoreError && /left behind by a move.*--force/.test(err.message));
  assert.ok(!kept.docker.calls.some((c) => /DROP OWNED|pg_restore/.test(c)));
  assert.ok((await (await outsideRestore({ held: "42", standing: "retired", force: true })).restore()).applied.includes("postgres:hindsight"));
});

test("a restore of a bundled memory keeps no record of where it is, and one that changes the place says so", async () => {
  const fx = installation();
  const file = await archiveOf(fx.root, { entries: await databaseEntries() });
  await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker: databaseEngine(), deps: deps(), force: true, sleep: async () => {} });
  assert.equal(existsSync(join(fx.state, "update", "hindsight-database.json")), false);

  const w = await outsideRestore();
  const said = [];
  await w.restore({ log: (line) => said.push(line) });
  assert.ok(said.some((line) => /changes where the memory is: from the bundled Postgres to the database db\.example\.test:5432\/memory/.test(line)), said.join("\n"));
});
