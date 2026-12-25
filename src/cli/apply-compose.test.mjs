// The compose file is the product's own (`deploy/compose/compose.yml`), not a layout of the box's home (which a compose install's HOME does not have), so a Settings
// change that needs `veractl apply` does not fail with "no such file or directory".
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "../install/scaffold.mjs";
import { composeFileFor } from "./lib/doctor.mjs";
import { runApply } from "./lib/apply.mjs";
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
