// The compose file is the product's own (`deploy/compose/compose.yml`), not a layout of the box's home (which a compose install's HOME does not have), so a Settings
// change that needs `veractl apply` does not fail with "no such file or directory".
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "../install/scaffold.mjs";
import { composeFileFor } from "./lib/doctor.mjs";
import { runApply } from "./lib/apply.mjs";
import { dropEarlierAccess, runRender } from "./lib/render.mjs";
import { askHeadToReload, refreshHead, runningHeadAccess } from "./lib/up.mjs";
import { accessForHead } from "../tenant/access-export.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { markAvatarsPending } from "./lib/avatars.mjs";

const PRODUCT = "/opt/product";

test("the compose file is the product's under the repository root, or under VERA_REPO_ROOT when the install names one, and --compose wins", () => {
  assert.equal(composeFileFor({ repoRoot: PRODUCT, env: {} }), join(PRODUCT, "deploy", "compose", "compose.yml"));
  assert.equal(composeFileFor({ repoRoot: "/app", env: { VERA_REPO_ROOT: PRODUCT } }), join(PRODUCT, "deploy", "compose", "compose.yml"));
  assert.equal(composeFileFor({ repoRoot: PRODUCT, compose: "/x/compose.yml", env: {} }), "/x/compose.yml");
});

test("apply --class sync on a compose tenant restarts the head through the product's file with the install's project directory and env file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-compose-"));
  const saved = { dir: process.env.VERA_TENANT_DIR, repo: process.env.VERA_REPO_ROOT };
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    process.env.VERA_TENANT_DIR = dir;
    delete process.env.VERA_REPO_ROOT;
    const calls = [];
    const restart = { run: (cmd, args) => (calls.push([cmd, args]), { status: 0 }), wait: async () => true };
    const { exitCode } = await runApply({ repoRoot: PRODUCT, tenant: "vera", class: "sync" }, () => {}, { render: async () => {}, sync: () => ({ exitCode: 0 }), restart });
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 1);
    const [cmd, args] = calls[0];
    assert.equal(cmd, "docker");
    assert.equal(args[args.indexOf("-f") + 1], join(PRODUCT, "deploy", "compose", "compose.yml"));
    const project = args[args.indexOf("--project-directory") + 1];
    assert.equal(args[args.indexOf("--env-file") + 1], join(project, "compose.env"));
    assert.deepEqual(args.slice(-2), ["restart", "api"]);
  } finally {
    for (const [k, v] of [["VERA_TENANT_DIR", saved.dir], ["VERA_REPO_ROOT", saved.repo]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picture a render drew before leaving its sync to the next step is uploaded by that sync, and kept for a retry when it fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-avatars-"));
  const stateDir = join(dir, "state");
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    mkdirSync(stateDir);
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    // The render (`--skip-sync`) drew a new picture; the sync step's own render draws the same one again, so only the record says so.
    markAvatarsPending(stateDir);
    const restart = { run: () => ({ status: 0 }), wait: async () => true };
    const asked = [];
    const apply = (exitCode) => runApply({ repoRoot: PRODUCT, tenant: "vera", class: "sync" }, () => {}, { stateDir, render: async () => {}, sync: (a) => (asked.push(a.avatars), { exitCode }), restart });
    await assert.rejects(apply(1), /sync-agents\.mjs exited 1/);
    assert.equal((await apply(0)).exitCode, 0, "the retry");
    assert.equal((await apply(0)).exitCode, 0, "a later sync");
    assert.deepEqual(asked, [true, true, false], "the failed sync and its retry upload the pictures; the one after has nothing to upload");
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sync that failed after writing the agent map leaves the head's environment owed, which the next apply pays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-failed-sync-"));
  const stateDir = join(dir, "state");
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    mkdirSync(stateDir);
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    const calls = [];
    const restart = { run: () => ({ status: 0 }), wait: async () => true };
    const render = async ({ target }) => calls.push(`render ${target}`);
    const up = async () => (calls.push("up"), { status: 0, recreated: true });
    const apply = (sync) => runApply({ repoRoot: PRODUCT, tenant: "vera", class: "sync" }, () => {}, { stateDir, render, up, restart, sync });
    // A new voice's agent is written down, and something after it fails the sync.
    await assert.rejects(apply(() => (writeFileSync(join(stateDir, "agents.json"), '{"chat":"a1"}'), { exitCode: 1 })), /sync-agents\.mjs exited 1/);
    calls.length = 0;
    assert.equal((await apply(() => ({ exitCode: 0 }))).exitCode, 0);
    assert.deepEqual(calls, ["render avatars", "render all", "up"]);
    calls.length = 0;
    assert.equal((await apply(() => ({ exitCode: 0 }))).exitCode, 0);
    assert.deepEqual(calls, ["render avatars"], "once paid, nothing more is owed");
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply --class pictures uploads a voice's picture only when it changed, and never restarts the head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-pictures-"));
  const stateDir = join(dir, "state");
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    mkdirSync(stateDir);
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    const restarts = [];
    const restart = { run: (cmd, args) => (restarts.push(args), { status: 0 }), wait: async () => true };
    const synced = [];
    // The stand-in for the drawing: `picture` is what the voice's PNG holds after it.
    const apply = (picture) => {
      const render = async () => {
        mkdirSync(join(dir, "tenant", "build", "avatars"), { recursive: true });
        writeFileSync(join(dir, "tenant", "build", "avatars", "chat.png"), picture);
      };
      return runApply({ repoRoot: PRODUCT, tenant: "vera", class: "pictures" }, () => {}, { stateDir, render, sync: (a) => (synced.push(a.avatars), { exitCode: 0 }), restart });
    };
    assert.equal((await apply("an initial")).exitCode, 0);
    assert.equal((await apply("an initial")).exitCode, 0, "the same picture again");
    assert.equal((await apply("a logo")).exitCode, 0);
    assert.deepEqual(synced, [true, true], "no sync for an unchanged picture");
    assert.deepEqual(restarts, []);
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picture job whose sync failed uploads the picture when it is tried again, though the drawing is then the same", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-retry-"));
  const stateDir = join(dir, "state");
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    mkdirSync(stateDir);
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    const render = async () => {
      mkdirSync(join(dir, "tenant", "build", "avatars"), { recursive: true });
      writeFileSync(join(dir, "tenant", "build", "avatars", "chat.png"), "a logo");
    };
    const restart = { run: () => ({ status: 0 }), wait: async () => true };
    const asked = [];
    const apply = (exitCode) => runApply({ repoRoot: PRODUCT, tenant: "vera", class: "pictures" }, () => {}, { stateDir, render, sync: (a) => (asked.push(a.avatars), { exitCode }), restart });
    await assert.rejects(apply(1), /sync-agents\.mjs exited 1/);
    assert.equal((await apply(0)).exitCode, 0, "the retry");
    assert.equal((await apply(0)).exitCode, 0, "and once more");
    assert.deepEqual(asked, [true, true], "the retry uploads it; after that there is nothing to do");
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply --class access writes what the head reads and converges the roles with nothing restarted, and brings up a head that cannot take it as it runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apply-access-"));
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    const started = JSON.parse(JSON.stringify(accessForHead(loadTenant(join(dir, "tenant")))));
    const apply = async (running) => {
      const calls = [];
      const deps = { stateDir: join(dir, "state"), headAccess: () => running, render: async ({ target }) => calls.push(`render ${target}`), syncRoles: () => calls.push("roles"), up: async () => (calls.push("up"), { exitCode: 0 }) };
      await runApply({ repoRoot: PRODUCT, tenant: "vera", class: "access" }, () => {}, deps);
      return calls;
    };
    // Members apart, the head started with what the file says.
    assert.deepEqual(await apply({ ...started, roles: started.roles.map((role) => ({ ...role, members: ["gone@example.test"] })) }), ["render access", "roles"]);
    // A head of an earlier release, or one an earlier change never reached.
    assert.deepEqual(await apply(null), ["up"]);
    assert.deepEqual(await apply({ ...started, serverOwners: { calendar: "ann@example.test" } }), ["up"]);

    // The roles cannot be set: what the head reads is put back, and the job fails.
    const file = join(dir, "state", "live", "access.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "as it was\n");
    const failing = { stateDir: join(dir, "state"), headAccess: () => started, render: async () => writeFileSync(file, "newer\n"), syncRoles: () => { throw new Error("sync-roles.mjs exited 1"); } };
    await assert.rejects(runApply({ repoRoot: PRODUCT, tenant: "vera", class: "access" }, () => {}, failing), /sync-roles/);
    assert.equal(readFileSync(file, "utf8"), "as it was\n");
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render access writes who holds which role where compose mounts it, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "render-access-"));
  const saved = process.env.VERA_TENANT_DIR;
  try {
    for (const [rel, text] of Object.entries(tenantFiles(buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test" })))) {
      mkdirSync(dirname(join(dir, "tenant", rel)), { recursive: true });
      writeFileSync(join(dir, "tenant", rel), text);
    }
    process.env.VERA_TENANT_DIR = join(dir, "tenant");
    const out = join(dir, "state");
    await runRender({ repoRoot: PRODUCT, tenant: "vera", target: "access", out }, () => {});
    const written = JSON.parse(readFileSync(join(out, "live", "access.json"), "utf8"));
    assert.equal(written.tenantId, "vera");
    assert.equal(written.access.owner, "admin@vera.example.test");
    assert.ok(Array.isArray(written.access.roles) && written.revision);
    assert.deepEqual(readdirSync(out), ["live"]);

    // A change of a definition keeps the last access of the earlier one beside it; a change of members does not.
    const file = join(dir, "tenant", "tenant.yaml");
    const add = async (change) => {
      writeFileSync(file, change(readFileSync(file, "utf8")));
      await runRender({ repoRoot: PRODUCT, tenant: "vera", target: "access", out }, () => {});
      return JSON.parse(readFileSync(join(out, "live", "access.json"), "utf8"));
    };
    assert.deepEqual((await add((text) => text)).earlier, []);
    const changed = await add((text) => text.replace("admin@vera.example.test", "boss@vera.example.test"));
    assert.equal(changed.access.owner, "boss@vera.example.test");
    assert.deepEqual(changed.earlier, [written.access]);

    // Once the head runs the current one, nobody who had a role only in an earlier one is named any more.
    dropEarlierAccess(out);
    const text = readFileSync(join(out, "live", "access.json"), "utf8");
    assert.deepEqual(JSON.parse(text), { ...changed, earlier: [] });
    assert.ok(!text.includes("admin@vera.example.test"));
  } finally {
    saved === undefined ? delete process.env.VERA_TENANT_DIR : (process.env.VERA_TENANT_DIR = saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the running head's own settings are read from its container only when its image reads members live", () => {
  const container = (labels, env) => () => ({ status: 0, stdout: JSON.stringify({ Labels: labels, Env: env }) });
  const env = ["VERA_ACCESS_FILE=/run/vera/live/access.json", `TENANT_ACCESS=${JSON.stringify({ owner: "a@example.test" })}`];
  assert.deepEqual(runningHeadAccess(container({ "com.vera.live-access": "1" }, env)), { owner: "a@example.test" });
  assert.equal(runningHeadAccess(container({}, env)), null);
  assert.equal(runningHeadAccess(container({ "com.vera.live-access": "1" }, env.slice(1))), null);
  assert.equal(runningHeadAccess(() => ({ status: 1, stdout: "" })), null);
});

test("a head that takes the configuration is not restarted, one that cannot is, and one that finds it invalid keeps its own", async () => {
  const restarts = [];
  const restart = { run: (cmd, args) => (restarts.push(args.slice(-2)), { status: 0 }), wait: async () => true, startedAt: () => "then" };
  const to = (answer) => refreshHead({ repoRoot: PRODUCT, tenantId: "vera" }, () => {}, { ask: async () => answer, restart, startedAt: () => "then" });
  await to({ applied: true, added: ["extra"] });
  assert.deepEqual(restarts, []);
  await to({ applied: false, reason: "an approval rule was taken away" });
  assert.deepEqual(restarts, [["restart", "api"]]);
  await assert.rejects(to({ applied: false, invalid: true, reason: "the configuration does not load" }), /keeps the configuration it has/);
  assert.equal(restarts.length, 1);
});

test("the head is asked with the key it shares with Settings, and anything but its own answer means a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reload-key-"));
  try {
    const keyPath = join(dir, "key");
    writeFileSync(keyPath, "s3cret\n");
    const calls = [];
    writeFileSync(join(dir, "librechat.yaml"), "a: 1\n");
    const answering = (res) => ({ keyPath, outDir: dir, fetchFn: async (url, options) => (calls.push([url, options.method, options.headers.authorization, options.headers["x-vera-config-sha256"]]), res) });
    assert.deepEqual(await askHeadToReload({ tenantId: "vera" }, answering({ ok: true, json: async () => ({ applied: true, added: [] }) })), { applied: true, added: [] });
    assert.deepEqual(calls[0], ["http://127.0.0.1:3080/api/tenant/config/reload", "POST", "Bearer s3cret", createHash("sha256").update("a: 1\n").digest("hex")]);
    // A head of an earlier release has no such route.
    assert.equal((await askHeadToReload({ tenantId: "vera" }, answering({ ok: false, status: 404 }))).applied, false);
    assert.equal((await askHeadToReload({ tenantId: "vera" }, { keyPath, outDir: dir, fetchFn: async () => { throw new Error("ECONNREFUSED"); } })).applied, false);
    assert.equal((await askHeadToReload({ tenantId: "vera" }, { keyPath: join(dir, "none"), fetchFn: () => assert.fail("asked with no key") })).applied, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
