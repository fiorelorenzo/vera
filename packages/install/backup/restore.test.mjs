import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { spawnSync } from "node:child_process";
import { createDocker } from "./docker.mjs";
import { chromeProfiles, devboxContext, devboxPlan, gwsSignIns } from "./devbox.mjs";
import { writeBackup } from "./run.mjs";
import { ArchiveError, createArchiveWriter } from "./format.mjs";
import { buildManifest } from "./manifest.mjs";
import { RestoreError, freshReasons, restoreBackup, verifyArchive } from "./restore.mjs";
import { treeSource } from "./sources.mjs";

const PASS = { passphrase: "a long enough passphrase" };

/** An installation as `assistant install` leaves it, in a temp directory: only what a restore reads. */
function installation(id = "vera") {
  const root = mkdtempSync(join(tmpdir(), "restore-"));
  const home = join(root, "admin");
  const svc = join(root, "home");
  const state = join(home, ".local/state/assistant", id);
  const config = join(home, ".config/assistant");
  const product = join(root, "product");
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: librechat\nservices:\n  mongodb:\n    image: mongo:8.0.20\nvolumes:\n  librechat-data:\n  hindsight-data:\n");
  for (const dir of [state, join(state, "data"), join(state, "push"), join(config, "tenants", id), join(config, "credentials", id), join(svc, ".local/state"), join(state, "artifacts-none")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, "tenants", id, "tenant.yaml"), `id: ${id}\ndeploy:\n  profile: compose\n`);
  writeFileSync(join(config, "credentials", id, "JWT_SECRET"), "fresh-secret\n", { mode: 0o600 });
  writeFileSync(join(state, "compose.env"), [
    `ASSISTANT_STATE=${state}`, `ASSISTANT_REPO=${product}`, `ASSISTANT_DATA=${join(state, "data")}`, `ASSISTANT_PUSH_STATE=${join(state, "push")}`,
    `ASSISTANT_SKILLS=${join(state, "skills-none")}`, `ASSISTANT_ARTIFACTS=${join(state, "artifacts-none")}`,
    `ASSISTANT_HOME=${home}`, `ASSISTANT_SVC_HOME=${svc}`, `ASSISTANT_CONFIG_HOME=${config}`, `ASSISTANT_TENANT_ID=${id}`,
    `ASSISTANT_TENANT_DIR=${join(config, "tenants", id)}`, `ASSISTANT_CLIENTS_DIR=${join(config, "credentials")}`,
    "ASSISTANT_DB_URI=mongodb://assistant:pw@127.0.0.1:27018/LibreChat?authSource=admin", "ASSISTANT_SERVICES_IMAGE=services:test",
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
async function archiveOf(dir, { tenantId = "vera", source = { kind: "install" }, entries, secret = PASS, skipFromManifest = false }) {
  const file = join(dir, "backup.asbk");
  const manifest = buildManifest({ tenantId, source, entries: entries.map((e) => e.meta) });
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

test("a devbox archive keeps the credentials the installation already has and restores none of its own over them", async () => {
  const fx = installation();
  const entries = [{ meta: { kind: "tree", key: "credentials", paths: [], whole: true }, bytes: await tarOf([["LINEAR_TOKEN", "from-the-devbox", 0o600]]) }];
  const file = await archiveOf(fx.root, { source: { kind: "devbox" }, entries });
  await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker: fakeEngine(), deps: deps(), force: true, skipUp: true, sleep: async () => {} });
  assert.equal(readFileSync(join(fx.creds, "LINEAR_TOKEN"), "utf8"), "from-the-devbox");
  assert.equal(readFileSync(join(fx.creds, "JWT_SECRET"), "utf8"), "fresh-secret\n", "a credential the devbox never had is not removed");
});

/** A devbox as this box keeps one, small: two tenants in one git repository, a credential under a sibling directory, the services' state under `~/.local/state`, two Chrome profiles. */
function devbox() {
  const home = mkdtempSync(join(tmpdir(), "devbox-"));
  const config = join(home, ".config/assistant");
  const clients = join(home, ".config/agents-mcp/clients");
  for (const dir of [join(config, "tenants/vera/prompts"), join(config, "tenants/other"), join(clients, "vera"), join(clients, "personal"), join(home, ".local/state/assistant/vera/watch"), join(home, ".local/state/agent-escalation/gates"), join(home, ".local/share/chrome-profiles/shop/Default/Cache"), join(home, ".local/share/chrome-profiles/backups")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, "install.env"), `ASSISTANT_CLIENTS_DIR=${clients}\n`);
  writeFileSync(join(config, "tenants/vera/tenant.yaml"), "id: vera\nharness: local\ndeploy:\n  profile: tunnel\ncredentials:\n  JWT_SECRET: jwt.secret\n  LINEAR_KEY:\n    path: personal/linear.pat\n");
  writeFileSync(join(config, "tenants/vera/prompts/chat.md"), "first\n");
  writeFileSync(join(config, "tenants/other/tenant.yaml"), "id: other\n");
  writeFileSync(join(clients, "vera/jwt.secret"), "devbox-secret\n", { mode: 0o600 });
  writeFileSync(join(clients, "personal/linear.pat"), "lin_fixture\n", { mode: 0o600 });
  writeFileSync(join(home, ".local/state/assistant/vera/watch/w.json"), "{}");
  writeFileSync(join(home, ".local/state/agent-escalation/gates/g.json"), "{}");
  writeFileSync(join(home, ".local/share/chrome-profiles/shop/Default/Cookies"), "cookies");
  writeFileSync(join(home, ".local/share/chrome-profiles/shop/Default/Cache/blob"), "cache");
  writeFileSync(join(home, ".local/share/chrome-profiles/backups/x.tar.zst"), "not a profile");
  const git = (...args) => { const r = spawnSync("git", ["-C", join(config, "tenants"), "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "first, with another tenant in it");
  writeFileSync(join(config, "tenants/vera/prompts/chat.md"), "first\nsecond\n");
  git("commit", "-qam", "second");
  writeFileSync(join(config, "tenants/vera/prompts/chat.md"), "first\nsecond\nnot committed\n");
  return { home, config };
}

test("a devbox is read without being changed, and restored with only its own tenant's history, its shared credential under a private directory and its Chrome profile without the caches", async () => {
  const dev = devbox();
  const fx = installation();
  const sourceDigest = () => spawnSync("sh", ["-c", `cd ${dev.home} && find . -type f -not -path './.config/assistant/tenants/.git/*' -exec sha256sum {} + | sort | sha256sum`], { encoding: "utf8" }).stdout;
  const before = sourceDigest();
  const docker = fakeEngine();
  docker.isRunning = async () => false;
  docker.containersUsing = async () => [];
  docker.volumeLabels = async () => null;
  docker.pathsPresent = async () => [];
  const ctx = devboxContext({ tenantId: "vera", repoRoot: fx.root + "/product", env: { HOME: dev.home, ASSISTANT_CLIENTS_DIR: join(dev.home, ".config/agents-mcp/clients") }, home: dev.home, options: { helperImage: "none:test" } });
  assert.deepEqual(chromeProfiles(ctx), ["shop"], "the profiles' own backups directory is not a profile");
  const groups = await devboxPlan(ctx, { docker });
  const file = join(fx.root, "devbox.asbk");
  const out = createWriteStream(file);
  await writeBackup({ about: { tenantId: "vera", source: { kind: "devbox" } }, groups, sink: out, secret: PASS, docker, whenBusy: "refuse" });
  assert.equal(sourceDigest(), before, "nothing of the devbox changed");

  const record = [];
  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(record), sleep: async () => {} });
  assert.deepEqual(record, [], "a devbox tenant is not a compose one: nothing is rendered or started");
  const tenants = join(fx.config, "tenants");
  const log = spawnSync("git", ["-C", tenants, "log", "--format=%s", "--", "."], { encoding: "utf8" }).stdout.trim().split("\n");
  assert.deepEqual(log, ["restore: the tenant as it was backed up", "second", "first, with another tenant in it"]);
  assert.ok(!existsSync(join(tenants, "other")), "another tenant of the same repository does not come along");
  assert.equal(readFileSync(join(tenants, "vera/prompts/chat.md"), "utf8"), "first\nsecond\nnot committed\n", "the working file wins over the committed one");
  assert.equal(readFileSync(join(fx.creds, "jwt.secret"), "utf8"), "devbox-secret\n");
  assert.equal(readFileSync(join(fx.config, "credentials/personal/linear.pat"), "utf8"), "lin_fixture\n");
  assert.equal(statSync(join(fx.config, "credentials/personal")).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(fx.root, "home/.local/state/assistant/vera/watch/w.json"), "utf8"), "{}", "the services' state goes under the services' home");
  assert.ok(existsSync(join(fx.root, "home/.local/state/agent-escalation/gates/g.json")));
  assert.ok(result.skipped.some((s) => /profile:chrome:shop/.test(s)), "a Chrome profile needs the installation to have a browser; it says so and keeps the profile in the backup");
});

test("a Chrome directory is carried under the browser profile name it is given, and two directories cannot take one name", async () => {
  const dev = devbox();
  const fx = installation();
  const docker = fakeEngine();
  docker.isRunning = async () => false;
  docker.containersUsing = async () => [];
  docker.volumeLabels = async () => null;
  docker.pathsPresent = async () => [];
  const make = (profiles) => devboxContext({ tenantId: "vera", repoRoot: fx.root + "/product", env: { HOME: dev.home, ASSISTANT_CLIENTS_DIR: join(dev.home, ".config/agents-mcp/clients") }, home: dev.home, options: { helperImage: "none:test", profiles } });
  const groups = await devboxPlan(make(["shop=store"]), { docker });
  const profile = groups.flatMap((g) => g.steps).find((s) => s.meta.kind === "profile");
  assert.deepEqual([profile.meta.key, profile.meta.profile], ["chrome:store", "store"], "the archive names the profile the compose tenant has");
  assert.throws(() => make(["shop=store", "other=store"]), /both be the browser profile "store"/);
  assert.throws(() => make(["shop=Bad Name"]), /not a name a browser profile/);
  assert.throws(() => chromeProfiles(make(["nope"])), /there is no Chrome profile "nope"/);
});

/** The devbox of `devbox()` with a tenant that hosts three Google accounts and the sign-ins two of them left under the services' state. */
function devboxWithGoogle() {
  const dev = devbox();
  const tenantFile = join(dev.config, "tenants/vera/tenant.yaml");
  const server = (name, email) => `  - name: ${name}\n    hosted:\n      kind: google-workspace\n      clientFile: client-${name}.pat${email ? `\n      email: ${email}` : ""}\n`;
  writeFileSync(tenantFile, `${readFileSync(tenantFile, "utf8")}servers:\n${server("gws-personal", "me@example.test")}${server("gws-work", "work@example.test")}${server("gws-none", "")}${server("gws-gone", "gone@example.test")}  - name: other\n    transport:\n      kind: stdio\n`);
  for (const [client, dir, email, text] of [["personal", "google", "me@example.test", "token-of-me"], ["work", "google-team", "work@example.test", "token-of-work"]]) {
    mkdirSync(join(dev.home, ".local/state/agents-mcp", client, dir, "credentials"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dev.home, ".local/state/agents-mcp", client, dir, "credentials", `${email}.json`), `{"token":"${text}"}\n`, { mode: 0o600 });
    writeFileSync(join(dev.home, ".local/state/agents-mcp", client, dir, "credentials", "oauth_states.json"), "{}\n");
  }
  return dev;
}

const noEngine = () => {
  const docker = fakeEngine();
  docker.isRunning = async () => false;
  docker.containersUsing = async () => [];
  docker.volumeLabels = async () => null;
  docker.pathsPresent = async () => [];
  return docker;
};
const googleCtx = (dev, root) => devboxContext({ tenantId: "vera", repoRoot: `${root}/product`, env: { HOME: dev.home, ASSISTANT_CLIENTS_DIR: join(dev.home, ".config/agents-mcp/clients") }, home: dev.home, options: { helperImage: "none:test" } });

test("a devbox's Google sign-ins are found by the hosted servers' addresses and carried to data/gws-accounts/<server>/credentials, read-only on the source (LOR-768)", async () => {
  const dev = devboxWithGoogle();
  const fx = installation();
  const sourceDigest = () => spawnSync("sh", ["-c", `cd ${dev.home} && find . -path ./.config/assistant/tenants/.git -prune -o -type f -exec sha256sum {} + | sort | sha256sum; find ${dev.home}/.local/state/agents-mcp -exec stat -c '%n %a %Y' {} + | sort`], { encoding: "utf8" }).stdout;
  const before = sourceDigest();
  const stages = () => new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("asbk-gws-")));
  const stagesBefore = stages();
  const ctx = googleCtx(dev, fx.root);
  const said = [];
  assert.deepEqual(gwsSignIns(ctx, (l) => said.push(l)).map(({ server, email }) => [server, email]), [["gws-personal", "me@example.test"], ["gws-work", "work@example.test"]], "by address, whichever client and google directory the devbox kept it under");
  assert.ok(said.some((l) => /gws-none names no account address/.test(l)) && said.some((l) => /no Google sign-in of gone@example.test/.test(l)), "what is not carried is said");

  const docker = noEngine();
  const groups = await devboxPlan(ctx, { docker });
  const step = groups.flatMap((g) => g.steps).find((s) => s.meta.key === "gws-accounts");
  assert.deepEqual(step.meta.paths, ["gws-personal/credentials/me@example.test.json", "gws-work/credentials/work@example.test.json"], "the oauth_states file and the other servers are not carried");
  const file = join(fx.root, "devbox.asbk");
  await writeBackup({ about: { tenantId: "vera", source: { kind: "devbox" } }, groups, sink: createWriteStream(file), secret: PASS, docker, whenBusy: "refuse" });
  assert.equal(sourceDigest(), before, "nothing of the devbox changed, not even a file's mode or time");
  assert.deepEqual([...stages()].filter((n) => !stagesBefore.has(n)), [], "the directory of links is gone");

  const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: fx.state, docker, deps: deps(), sleep: async () => {} });
  assert.ok(result.applied.includes("tree:gws-accounts"));
  const store = join(fx.state, "data/gws-accounts");
  assert.equal(readFileSync(join(store, "gws-personal/credentials/me@example.test.json"), "utf8"), '{"token":"token-of-me"}\n');
  assert.equal(readFileSync(join(store, "gws-work/credentials/work@example.test.json"), "utf8"), '{"token":"token-of-work"}\n');
  assert.equal(statSync(join(store, "gws-work/credentials/work@example.test.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(store, "gws-work/credentials")).mode & 0o777, 0o700, "a directory of sign-ins is private");
  assert.ok(!existsSync(join(store, "gws-none")) && !existsSync(join(store, "gws-gone")));
});

test("an address signed in under two clients of the devbox is refused by name, and a tenant with no hosted Google server carries nothing", async () => {
  const dev = devboxWithGoogle();
  const fx = installation();
  mkdirSync(join(dev.home, ".local/state/agents-mcp/seaview/google/credentials"), { recursive: true });
  writeFileSync(join(dev.home, ".local/state/agents-mcp/seaview/google/credentials/me@example.test.json"), "{}");
  assert.throws(() => gwsSignIns(googleCtx(dev, fx.root)), /me@example.test \(server gws-personal\) is signed in under more than one client/);
  const plain = devbox();
  assert.deepEqual(gwsSignIns(googleCtx(plain, fx.root)), []);
  assert.ok(!(await devboxPlan(googleCtx(plain, fx.root), { docker: noEngine() })).flatMap((g) => g.steps).some((s) => s.meta.key === "gws-accounts"));
});
