import { holdRekeyLock } from "../../install/update/state.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocker } from "../../install/backup/docker.mjs";
import { openArchive, parseKeyText, readEntry } from "../../install/backup/format.mjs";
import { createBackups } from "./backups.mjs";

/** An installation as `veractl install` leaves it: the state directory with its compose.env, the tenant, one credential and a push file. */
function installation() {
  const root = mkdtempSync(join(tmpdir(), "backups-"));
  const home = join(root, "admin");
  const svc = join(root, "home");
  const id = "vera";
  const state = join(home, ".local/state/vera", id);
  const config = join(home, ".config/vera");
  const product = join(root, "product");
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  mongodb:\n    image: mongo:8.0.20\nvolumes:\n  librechat-data:\n");
  for (const dir of [join(state, "data"), join(state, "push"), join(config, "tenants", id), join(config, "credentials", id), join(svc, ".local/state")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, "tenants", id, "tenant.yaml"), `id: ${id}\naccess:\n  owner: owner@example.test\n`);
  writeFileSync(join(config, "credentials", id, "JWT_SECRET"), "a-secret\n", { mode: 0o600 });
  writeFileSync(join(state, "push", "subscriptions.json"), "[]");
  writeFileSync(join(state, "compose.env"), [
    `VERA_STATE=${state}`, `VERA_REPO=${product}`, `VERA_DATA=${join(state, "data")}`, `VERA_PUSH_STATE=${join(state, "push")}`,
    `VERA_SKILLS=${join(state, "skills-none")}`, `VERA_ARTIFACTS=${join(state, "artifacts-none")}`,
    `VERA_HOME=${home}`, `VERA_SVC_HOME=${svc}`, `VERA_CONFIG_HOME=${config}`, `VERA_TENANT_ID=${id}`,
    `VERA_TENANT_DIR=${join(config, "tenants", id)}`, `VERA_CLIENTS_DIR=${join(config, "credentials")}`,
    "VERA_DB_URI=mongodb://vera:pw@127.0.0.1:27018/LibreChat?authSource=admin", "VERA_SERVICES_IMAGE=services:test",
  ].join("\n") + "\n");
  return { root, home, state, config, id };
}

const OWNER = { email: "owner@example.test" };
const ADMIN = { email: "admin@example.test" };

/** The real `tar`/`git` children, a scripted engine: no container runs, the database dump is a few bytes, or fails when asked to. */
function engine({ failDump = false, changed = false } = {}) {
  const real = createDocker();
  return {
    ...real,
    async isRunning() { return false; },
    async listVolumes() { return []; },
    async volumeLabels() { return null; },
    async runningWithLabels() { return []; },
    async pathsPresent() { return []; },
    async start() {},
    async stop() {},
    source(args, what, opts) {
      if (args[0] === "exec") {
        return (async function* dump() {
          if (failDump) throw new Error("dumping the head's database failed (exit 1): connection refused");
          yield Buffer.from("mongo dump bytes");
        })();
      }
      // A tar that saw a file change under it (exit 1) tells whoever asked to hear of it, as the real one does.
      const stream = real.source(args, what, opts);
      if (!changed || opts?.cmd !== "tar") return stream;
      return (async function* changedWhileRead() { yield* stream; opts.onExit?.(1); })();
    },
  };
}

function make(fx, docker = engine()) {
  const audited = [];
  const backups = createBackups({
    stateDir: fx.state,
    audit: { record: (e) => audited.push(e) },
    tenantNow: async () => ({ id: fx.id, access: { owner: "owner@example.test" } }),
    docker,
    log: () => {},
  });
  return { backups, audited };
}

test("only the installation's owner may see, start, configure or read the key of a backup: an administrator who is not the owner is refused", async () => {
  const fx = installation();
  const { backups, audited } = make(fx);
  for (const call of [() => backups.state(ADMIN), () => backups.run(ADMIN), () => backups.settings(ADMIN, { dir: null }), () => backups.key(ADMIN), () => backups.state(null)]) {
    await assert.rejects(call(), (err) => err.status === 403 && err.code === "forbidden");
  }
  assert.ok(audited.every((e) => e.outcome === "denied"), "each refusal is on the audit trail");
  assert.equal((await backups.state(OWNER)).supported, true);
});

test("the first backup makes the key, shows it once, writes a copy that the key opens and that holds no key; the second makes none and shows none", async () => {
  const fx = installation();
  const { backups } = make(fx);
  const first = await backups.run(OWNER);
  assert.match(first.newKey, /^[0-9a-f]{64}$/);
  await backups.idle();
  const keyFile = join(fx.config, "backup", "vera.key");
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(keyFile, "utf8").trim(), first.newKey);

  const state = await backups.state(OWNER);
  assert.equal(state.last.ok, true, state.last.error);
  assert.equal(state.copies.length, 1);
  assert.equal(state.key.present, true);
  const file = join(state.dir, state.copies[0].name);
  const names = [];
  let manifest;
  for await (const entry of openArchive(createReadStream(file), { key: parseKeyText(first.newKey) }).entries()) {
    const bytes = await readEntry(entry);
    names.push(`${entry.meta.kind}:${entry.meta.key}`);
    if (entry.meta.kind === "manifest") manifest = JSON.parse(bytes);
    assert.ok(!bytes.includes(Buffer.from(first.newKey)), "the key is in no entry");
  }
  assert.equal(names[0], "manifest:manifest", "the manifest comes first");
  for (const wanted of ["tree:tenant", "tree:credentials", "tree:push", "mongo:head"]) assert.ok(names.includes(wanted), wanted);
  assert.ok(names.indexOf("tree:credentials") < names.indexOf("mongo:head"), "the keys and credentials come before the database, as a restore needs them");
  assert.equal(manifest.tenantId, "vera");
  assert.ok(!names.includes("tree:backup"), "the backup key directory is never a part of a copy");

  const second = await backups.run(OWNER);
  assert.equal(second.newKey, null);
  await backups.idle();
  assert.equal((await backups.key(OWNER)).key, first.newKey, "the owner can read the key again");
});

test("a backup that fails leaves no file that looks like a copy, says why, and the next one is allowed", async () => {
  const fx = installation();
  const { backups } = make(fx, engine({ failDump: true }));
  await backups.run(OWNER);
  await backups.idle();
  const state = await backups.state(OWNER);
  assert.equal(state.last.ok, false);
  assert.match(state.last.error, /dumping the head's database failed/);
  assert.deepEqual(readdirSync(state.dir), [], "nothing is left in the directory, not even a part");
  assert.equal(state.running, null);
  await assert.doesNotReject(backups.run(OWNER));
  await backups.idle();
});

test("files that changed while a running service's directory was read are on the record of the copy, which is still written whole and opens", async () => {
  const fx = installation();
  const { backups, audited } = make(fx, engine({ changed: true }));
  await backups.run(OWNER);
  await backups.idle();
  const { last } = await backups.state(OWNER);
  assert.equal(last.ok, true, last.error);
  assert.ok(last.warnings.length > 0 && last.warnings.every((w) => /^tree:\S+: files of .* changed while they were read, so its copy is not a snapshot/.test(w)), JSON.stringify(last.warnings));
  assert.equal(audited.at(-1).detail.warnings, last.warnings.length);
  const clean = make(installation(), engine());
  await clean.backups.run(OWNER);
  await clean.backups.idle();
  assert.equal((await clean.backups.state(OWNER)).last.warnings, undefined, "a copy that read nothing changing has no warnings");
});

test("a directory that is a system directory, or that holds the installation's keys, is refused; a schedule needs the key to exist first; keep is bounded", async () => {
  const fx = installation();
  const { backups } = make(fx);
  await assert.rejects(backups.settings(OWNER, { dir: "/etc" }), (err) => err.status === 400 && /system directory/.test(err.message));
  await assert.rejects(backups.settings(OWNER, { dir: join(fx.config, "backup") }), (err) => /keeps its keys/.test(err.message));
  await assert.rejects(backups.settings(OWNER, { dir: "relative/dir" }), /absolute/);
  await assert.rejects(backups.settings(OWNER, { schedule: { every: "day" } }), /Back up now/);
  await backups.run(OWNER);
  await backups.idle();
  await assert.rejects(backups.settings(OWNER, { schedule: { every: "day", keep: 0 } }), /between 1 and 60/);
  await assert.rejects(backups.settings(OWNER, { schedule: { every: "yearly" } }), /off.*day.*week/);
  await assert.rejects(backups.settings(OWNER, { schedule: { every: "day", at: "25:00" } }), /HH:MM/);
  const out = join(fx.home, "elsewhere");
  mkdirSync(out);
  const saved = await backups.settings(OWNER, { dir: out, schedule: { every: "week", at: "04:15", weekday: 2, keep: 3 } });
  assert.equal(saved.dir, out);
  assert.deepEqual(saved.schedule, { every: "week", at: "04:15", weekday: 2, keep: 3 });
  backups.close();
});

test("a directory outside the service's reach is on record before the engine is asked to write it (the guard reads the record), and the record is put back when it cannot be written", async () => {
  const fx = installation();
  const outside = mkdtempSync(join(tmpdir(), "backups-outside-"));
  const recordFile = join(fx.state, "settings", "backups.json");
  const seen = [];
  let answer = { code: 0, stdout: "", stderr: "" };
  const docker = { ...engine(), run: async (args) => { seen.push({ args, recorded: JSON.parse(readFileSync(recordFile, "utf8")).dir }); return answer; } };
  const { backups } = make(fx, docker);
  assert.equal((await backups.settings(OWNER, { dir: outside })).dir, outside);
  assert.ok(seen.length >= 1, "the probe went through a container, since this service does not see the directory");
  assert.equal(seen[0].recorded, outside, "the directory was already on record when the container was started");
  const other = mkdtempSync(join(tmpdir(), "backups-other-"));
  answer = { code: 125, stdout: "", stderr: "docker: Error response from daemon: permission denied" };
  await assert.rejects(backups.settings(OWNER, { dir: other }), (err) => err.status === 400 && /uid 1000/.test(err.message));
  assert.equal(seen.at(-1).recorded, other);
  assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).dir, outside, "a directory that cannot be written is not the one on record");
  backups.close();
});

test("only the newest copies up to keep stay, and only files this product made are ever removed", async () => {
  const fx = installation();
  const { backups } = make(fx);
  await backups.run(OWNER);
  await backups.idle();
  const dir = (await backups.state(OWNER)).dir;
  writeFileSync(join(dir, "vera-vera-20200101T000000Z.asbk"), "old");
  writeFileSync(join(dir, "vera-vera-20200102T000000Z.asbk"), "old");
  writeFileSync(join(dir, "notes.txt"), "mine");
  await backups.settings(OWNER, { schedule: { every: "off", keep: 2 } });
  await backups.run(OWNER);
  await backups.idle();
  const left = readdirSync(dir).sort();
  assert.ok(left.includes("notes.txt"), "a file that is not a copy is left alone");
  assert.equal(left.filter((n) => n.endsWith(".asbk")).length, 2);
  assert.ok(!existsSync(join(dir, "vera-vera-20200101T000000Z.asbk")));
});

test("a schedule makes a copy at its time with nobody there, using the key the product holds, and keeps the schedule for the next one", async (t) => {
  const fx = installation();
  let at = new Date("2026-11-02T03:29:00");
  const audited = [];
  const backups = createBackups({
    stateDir: fx.state,
    audit: { record: (e) => audited.push(e) },
    tenantNow: async () => ({ id: fx.id, access: { owner: "owner@example.test" } }),
    docker: engine(),
    now: () => at,
    log: () => {},
  });
  await backups.run(OWNER);
  await backups.idle();
  const before = (await backups.state(OWNER)).copies.length;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await backups.settings(OWNER, { schedule: { every: "day", at: "03:30", keep: 5 } });
  at = new Date("2026-11-02T03:30:00");
  t.mock.timers.tick(60_000);
  // The clock of the timers is the test's, so the wait yields with setImmediate and is bounded by the real time.
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    await new Promise((resolve) => setImmediate(resolve));
    const s = await backups.state(OWNER);
    if (s.running === null && s.copies.length > before && audited.some((e) => e.action === "backup.scheduled")) break;
  }
  const state = await backups.state(OWNER);
  assert.equal(state.copies.length, before + 1, "a copy was made at the scheduled time");
  assert.equal(state.last.ok, true, state.last.error);
  assert.ok(audited.some((e) => e.action === "backup.scheduled" && e.outcome === "ok"), "the scheduled run is on the audit trail");
  backups.close();
});

test("a writer step is reported as an id from the fixed set", async () => {
  const { phaseId, BACKUP_PHASES } = await import("./backups.mjs");
  assert.equal(phaseId("mongo:head"), "database");
  assert.equal(phaseId("tree:state"), "files");
  assert.equal(phaseId("profile:chrome:x"), "files");
  assert.equal(phaseId("postgres:hindsight"), "database", "Hindsight's dump is a database step, as the head's is");
  for (const id of BACKUP_PHASES) assert.equal(phaseId(id), id);
});

test("a backup is refused while an update runs, since the update stops Hindsight and rewrites its volume, which a backup read meanwhile would hold half of, and is allowed again when the updater is dead or done", async () => {
  const fx = installation();
  const { backups } = make(fx);
  const status = join(fx.state, "update", "status.json");
  mkdirSync(join(fx.state, "update"), { recursive: true });
  writeFileSync(status, JSON.stringify({ outcome: "running", heartbeat: new Date().toISOString() }));
  await assert.rejects(backups.run(OWNER), (err) => err.status === 409 && /an update is running/.test(err.message));
  writeFileSync(status, JSON.stringify({ outcome: "running", heartbeat: new Date(Date.now() - 10 * 60_000).toISOString() }));
  await assert.doesNotReject(backups.run(OWNER));
  await backups.idle();
});

test("a backup is refused while the vault's keys are being changed, and leaves no lock of its own", async () => {
  const fx = installation();
  const { backups } = make(fx);
  const release = holdRekeyLock(fx.state);
  await assert.rejects(backups.run(OWNER), (err) => err.status === 409 && /keys are being changed/.test(err.message));
  assert.equal(existsSync(join(fx.state, "backup-running.json")), false);
  release();
  await assert.doesNotReject(backups.run(OWNER));
  await backups.idle();
});

test("a backup holds a lock for the update to see while it works and lets go when it ends, and one refused for a running update leaves none", async () => {
  const fx = installation();
  const { backups } = make(fx);
  const lock = join(fx.state, "backup-running.json");
  await backups.run(OWNER);
  assert.equal(existsSync(lock), true, "an update that starts now is refused");
  await backups.idle();
  assert.equal(existsSync(lock), false, "released when the backup ended");
  mkdirSync(join(fx.state, "update"), { recursive: true });
  writeFileSync(join(fx.state, "update", "status.json"), JSON.stringify({ outcome: "running", heartbeat: new Date().toISOString() }));
  await assert.rejects(backups.run(OWNER), /an update is running/);
  assert.equal(existsSync(lock), false);
});
