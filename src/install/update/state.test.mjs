import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEAD_PORT, NEXT_PORT, readActive, renderSwitchCaddyfile, switchPaths, writeSwitch } from "./head-switch.mjs";
import { MIGRATIONS, checkUnstampedRecords, stampTenantRecords, appliedIds, pendingMigrations, runMigrations } from "./migrations.mjs";
import { currentRecord, restoreSnapshot, snapshot, updatePaths, updateRunning, writeJson, backupLockFile, backupRunning, holdBackupLock } from "./state.mjs";
import { REGISTRY_LOGIN, readRegistryLogin, withDockerLogin } from "./login.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "update-state-"));

test("an installation made before releases had versions is described by its own files, and a record written by an update wins", () => {
  const dir = scratch();
  try {
    const state = join(dir, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "image"), "vera-librechat:old\n");
    const legacy = currentRecord({ state, installEnv: { VERA_SERVICES_IMAGE: "s:1", VERA_WORKER_IMAGE: "w:1", VERA_HEAD_IMAGE: "h:1" } });
    assert.deepEqual(legacy, { version: null, images: { head: "h:1", services: "s:1", worker: "w:1" }, overlay: "vera-librechat:old", installedAt: "" });
    mkdirSync(updatePaths(state).dir, { recursive: true });
    writeFileSync(updatePaths(state).release, JSON.stringify({ version: "1.2.0", images: { services: "s:2" }, overlay: "o", installedAt: "x" }));
    assert.equal(currentRecord({ state, installEnv: {} }).version, "1.2.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a snapshot puts back exactly what an update changed, including a file the release had none of and the product's own directories", () => {
  const dir = scratch();
  try {
    const state = join(dir, "state");
    const product = join(dir, "product");
    const installEnv = join(dir, "install.env");
    mkdirSync(join(product, "deploy/compose"), { recursive: true });
    mkdirSync(join(product, "skills"), { recursive: true });
    writeFileSync(join(product, "deploy/compose/compose.yml"), "old compose");
    writeFileSync(join(product, "skills/a.md"), "old skill");
    writeFileSync(installEnv, "VERA_SERVICES_IMAGE=old\n");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "image"), "head:old\n");
    snapshot({ state, installEnvFile: installEnv, product, record: { version: "1.0.0", images: {}, overlay: "head:old", installedAt: "x" } });
    // What an update does: new files, a new skill, a head image and a next one, and no `image.base` before (so none is to come back).
    writeFileSync(join(product, "deploy/compose/compose.yml"), "new compose");
    writeFileSync(join(product, "skills/b.md"), "new skill");
    writeFileSync(installEnv, "VERA_SERVICES_IMAGE=new\n");
    writeFileSync(join(state, "image"), "head:new\n");
    writeFileSync(join(state, "image.base"), "base:new\n");
    writeFileSync(join(state, "image.next"), "head:next\n");
    restoreSnapshot({ state, installEnvFile: installEnv, product });
    assert.equal(readFileSync(join(product, "deploy/compose/compose.yml"), "utf8"), "old compose");
    assert.equal(readFileSync(join(product, "skills/a.md"), "utf8"), "old skill");
    assert.equal(existsSync(join(product, "skills/b.md")), false, "a file the release added is gone");
    assert.equal(readFileSync(installEnv, "utf8"), "VERA_SERVICES_IMAGE=old\n");
    assert.equal(readFileSync(join(state, "image"), "utf8"), "head:old\n");
    assert.equal(existsSync(join(state, "image.base")), false, "a head image file the snapshot did not have is not left behind");
    assert.equal(existsSync(join(state, "image.next")), false);
    assert.throws(() => restoreSnapshot({ state: join(dir, "nowhere"), installEnvFile: installEnv, product }), /no snapshot/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the door's file names one of the two heads, a render keeps where it points, and nothing else is ever forwarded to", () => {
  const dir = scratch();
  try {
    assert.equal(readActive(dir), HEAD_PORT, "none recorded: the head's own");
    assert.equal(writeSwitch(dir), HEAD_PORT);
    assert.equal(writeSwitch(dir, NEXT_PORT), NEXT_PORT);
    assert.equal(writeSwitch(dir), NEXT_PORT, "a render keeps the head the update moved it to");
    const text = readFileSync(switchPaths(dir).caddyfile, "utf8");
    assert.match(text, /reverse_proxy 127\.0\.0\.1:3082 \{/);
    assert.match(text, /header @probe X-Vera-Head 3082/);
    assert.match(text, /trusted_proxies static 127\.0\.0\.1\/32/, "the ingress's forwarded headers are believed");
    assert.match(text, /header_up X-Forwarded-For \{client_ip\}/, "the head is told one address, its client's");
    assert.match(text, /bind 127\.0\.0\.1/);
    writeFileSync(switchPaths(dir).active, "9999\n");
    assert.equal(readActive(dir), HEAD_PORT, "an unknown port falls back to the head's own");
    assert.throws(() => renderSwitchCaddyfile({ port: 8080 }), /not one of the two head ports/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the door's site names no host, so a request carrying the public hostname reaches the head", () => {
  const text = renderSwitchCaddyfile({ port: HEAD_PORT });
  const sites = text.split("\n").filter((line) => /^\S.*\{$/.test(line) && line !== "{");
  assert.deepEqual(sites, ["http://:3080 {"], "one site, on the door's port, for every Host");
  assert.match(text, /\n\tbind 127\.0\.0\.1\n/, "and only on the loopback");
});

test("a migration runs once, in order, and a failure leaves the ones before it done and itself to run again", async () => {
  const dir = scratch();
  try {
    const log = [];
    let failOnce = true;
    const list = [
      { id: "a", since: "1.1.0", description: "adds a", run: async () => { log.push("a"); } },
      { id: "b", since: "1.2.0", description: "adds b", run: async () => { if (failOnce) { failOnce = false; throw new Error("boom"); } log.push("b"); } },
      { id: "c", since: "1.3.0", description: "adds c", run: async () => { log.push("c"); } },
    ];
    assert.deepEqual(pendingMigrations({ list, applied: [], version: "1.2.5" }).map((m) => m.id), ["a", "b"], "c belongs to a release after the one being reached");
    await assert.rejects(runMigrations({ list, state: dir, version: "1.2.5", context: {} }), /boom/);
    assert.deepEqual(appliedIds(dir), ["a"]);
    assert.deepEqual(await runMigrations({ list, state: dir, version: "1.2.5", context: {} }), ["b"]);
    assert.deepEqual(log, ["a", "b"], "a ran once across both attempts");
    assert.deepEqual(await runMigrations({ list, state: dir, version: "1.2.5", context: {} }), []);
    assert.throws(() => pendingMigrations({ list: [list[0], list[0]], applied: [], version: "1.2.0" }), /two migrations are called a/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the records get the installation's tenant inside the running head, and running it twice does it once", async () => {
  const dir = scratch();
  try {
    const calls = [];
    const logs = [];
    let running = "true\n";
    const exec = async (cmd, args, opts) => {
      calls.push({ args, input: opts?.input });
      return args[0] === "inspect" ? { code: 0, stdout: running, stderr: "" } : { code: 0, stdout: '{"stamped":{"messages":3,"users":1},"refused":{}}\n', stderr: "" };
    };
    const context = { exec, tenantId: "alpha", log: (line) => logs.push(line) };
    const last = MIGRATIONS.at(-1).since;
    assert.deepEqual(await runMigrations({ state: dir, version: last, context }), ["tenant-on-records"]);
    assert.deepEqual(await runMigrations({ state: dir, version: last, context }), []);
    const ran = calls.filter((call) => call.args[0] === "exec");
    assert.equal(ran.length, 1);
    assert.deepEqual(ran[0].args, ["exec", "-i", "vera-librechat", "node", "-"]);
    assert.match(ran[0].input, /async function stampTenant\(db, tenantId\)[\s\S]*stampTenant\(mongoose\.connection\.db, "alpha"\)/);
    assert.doesNotThrow(() => new Function(ran[0].input), "what is piped into the head parses");
    assert.match(logs.join("\n"), /4 records were given their tenant/);
    running = "false\n";
    await stampTenantRecords(context);
    assert.equal(calls.filter((call) => call.args[0] === "exec").length, 1, "a head that is not running is left to give them as it starts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the registry login is read from the credential the installer kept, and a docker login is made in a directory that is removed after", async () => {
  const dir = scratch();
  try {
    assert.equal(readRegistryLogin(dir), null);
    writeFileSync(join(dir, REGISTRY_LOGIN), "user: puller\ntoken: not-a-real-token\n");
    assert.deepEqual(readRegistryLogin(dir), { user: "puller", token: "not-a-real-token" });
    const seen = [];
    const exec = async (cmd, args, opts) => { seen.push({ args, input: opts.input, config: opts.env.DOCKER_CONFIG }); return { code: 0, stdout: "", stderr: "" }; };
    let configDir;
    await withDockerLogin({ registry: "ghcr.io/owner", login: readRegistryLogin(dir), exec }, async (env) => { configDir = env.DOCKER_CONFIG; assert.ok(existsSync(configDir)); });
    assert.deepEqual(seen[0].args, ["login", "ghcr.io", "-u", "puller", "--password-stdin"]);
    assert.equal(seen[0].input, "not-a-real-token");
    assert.equal(existsSync(configDir), false, "the logout: the directory is gone");
    let bare;
    await withDockerLogin({ registry: "ghcr.io/owner", login: null, exec }, async (env) => { bare = env; });
    assert.deepEqual(bare, {}, "no login: none is made");
    await assert.rejects(withDockerLogin({ registry: "ghcr.io/owner", login: { user: "u", token: "t" }, exec: async () => ({ code: 1, stdout: "", stderr: "unauthorized" }) }, async () => {}), /refused the login of u: unauthorized/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an updater is working when its status says it runs and its heartbeat is under two minutes old; a dead one's is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "update-running-"));
  try {
    const now = Date.parse("2026-12-17T12:00:00Z");
    assert.equal(updateRunning(dir, now), false, "no status: nothing runs");
    writeJson(updatePaths(dir).status, { outcome: "running", heartbeat: "2026-12-17T11:59:00Z" });
    assert.equal(updateRunning(dir, now), true);
    writeJson(updatePaths(dir).status, { outcome: "running", heartbeat: "2026-12-17T11:57:00Z" });
    assert.equal(updateRunning(dir, now), false, "no heartbeat for three minutes: a dead updater");
    writeJson(updatePaths(dir).status, { outcome: "done", heartbeat: "2026-12-17T11:59:59Z" });
    assert.equal(updateRunning(dir, now), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a backup says it works with a lock kept fresh until it lets go, and a lock nobody has refreshed for two minutes is a dead backup's", () => {
  const dir = mkdtempSync(join(tmpdir(), "backup-lock-"));
  try {
    assert.equal(backupRunning(dir), false);
    const release = holdBackupLock(dir, { every: 3_600_000 });
    assert.equal(backupRunning(dir), true);
    assert.equal(existsSync(backupLockFile(dir)), true);
    assert.equal(backupRunning(dir, Date.now() + 3 * 60_000), false, "three minutes without a heartbeat");
    release();
    assert.equal(backupRunning(dir), false);
    assert.equal(existsSync(backupLockFile(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor warns about records without a tenant, and says nothing it could not ask", async () => {
  const answering = (stdout, code = 0) => checkUnstampedRecords({ tenantId: "alpha", exec: async () => ({ code, stdout, stderr: "" }) });
  assert.deepEqual(await answering('{"matters":2}\n'), { name: "unstamped-records", status: "warn", reason: "records without a tenant, hidden from their owner: matters 2" });
  assert.equal((await answering("{}\n")).status, "pass");
  assert.equal((await answering("", 1)).status, "skipped");
});
