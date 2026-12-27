// `veractl config` and `veractl apply`, the operator's side of the versioned configuration. They run the same code
// the Settings service does, so the cases here are the wiring: what is printed, who a commit is credited to, that an import is
// validated and applied like a change, and that a dry run writes nothing.
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/args.mjs";
import { runApply } from "./lib/apply.mjs";
import { runSyncRoles, runUp } from "./lib/up.mjs";
import { runConfig } from "./lib/config.mjs";
import { fakeExecutor } from "../services/settings/test-support.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "config-cli-test-"));
  const tenants = join(dir, "tenants");
  mkdirSync(join(tenants, "homebase", "prompts"), { recursive: true });
  cpSync(FIXTURE, join(tenants, "homebase", "tenant.yaml"));
  const saved = { ...process.env };
  process.env.VERA_TENANTS_ROOT = tenants;
  process.env.VERA_STATE_DIR = join(dir, "state");
  delete process.env.VERA_TENANT_DIR;
  t.after(() => {
    for (const key of ["VERA_TENANTS_ROOT", "VERA_STATE_DIR", "VERA_TENANT_DIR"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, tenantDir: join(tenants, "homebase") };
}

const collect = () => {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
};

test("parseArgs: apply needs a class, config needs a subcommand and its flags, render takes --preflight", () => {
  assert.equal(parseArgs(["apply", "--tenant", "t", "--class", "sync", "--roles"]).roles, true);
  assert.throws(() => parseArgs(["apply", "--tenant", "t"]), /--class must be sync, pictures, render, access or doctor/);
  assert.throws(() => parseArgs(["apply", "--tenant", "t", "--class", "rebuild"]), /--class must be sync, pictures, render, access or doctor/);
  assert.equal(parseArgs(["config", "export", "--tenant", "t"]).subcommand, "export");
  assert.throws(() => parseArgs(["config", "import", "--tenant", "t"]), /--file/);
  assert.throws(() => parseArgs(["config", "undo", "--tenant", "t"]), /--commit/);
  assert.throws(() => parseArgs(["config", "wipe", "--tenant", "t"]), /unknown subcommand/);
  assert.equal(parseArgs(["render", "all", "--tenant", "t", "--preflight"]).preflight, true);
  assert.equal(parseArgs(["render", "all", "--tenant", "t"]).preflight, false);
  assert.equal(parseArgs(["apply", "--tenant", "t", "--class", "doctor"]).class, "doctor");
  assert.equal(parseArgs(["apply", "--tenant", "t", "--class", "render", "--skip-doctor"]).skipDoctor, true);
  assert.equal(parseArgs(["apply", "--tenant", "t", "--class", "render", "--skip-sync"]).skipSync, true);
});

test("apply --dry-run prints the steps of each class and runs none", async (t) => {
  scratch(t);
  const out = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "sync", roles: true, dryRun: true }, out.log);
  assert.deepEqual(out.lines.map((l) => l.split(" ")[1]), ["render", "sync", "docker", "node"]);
  const render = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "render", dryRun: true }, render.log);
  assert.match(render.lines[0], /^\[dry-run\] up --tenant homebase/);
  const skip = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "render", skipDoctor: true, dryRun: true }, skip.log);
  assert.doesNotMatch(skip.lines[0], /doctor/);
  const noSync = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "render", skipDoctor: true, skipSync: true, dryRun: true }, noSync.log);
  assert.doesNotMatch(noSync.lines[0], /, sync/);
  const doctor = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "doctor", dryRun: true }, doctor.log);
  assert.match(doctor.lines[0], /^\[dry-run\] doctor --tenant homebase/);
  await assert.rejects(runApply({ repoRoot: "/repo", tenant: "homebase", class: "rebuild", dryRun: true }), /--class must be sync, pictures, render, access or doctor/);
});

test("export prints the file, import validates, applies and credits the operator, history and undo read the same commits", async (t) => {
  const { dir, tenantDir } = scratch(t);
  const exported = join(dir, "exported.yaml");
  await runConfig({ tenant: "homebase", subcommand: "export", file: exported }, collect().log);
  const text = readFileSync(exported, "utf8");
  assert.equal(text, readFileSync(join(tenantDir, "tenant.yaml"), "utf8"));

  const edited = join(dir, "edited.yaml");
  writeFileSync(edited, text.replace("welcome: \"Ciao, due righe e ricordo quello che mi dici.\"", "welcome: \"Ciao dal file.\""));
  const dry = collect();
  await runConfig({ tenant: "homebase", subcommand: "import", file: edited, dryRun: true }, dry.log);
  assert.match(dry.lines[0], /valid tenant configuration; nothing was written/);
  assert.equal(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"), text);

  const executor = fakeExecutor();
  const done = collect();
  const res = await runConfig({ tenant: "homebase", subcommand: "import", file: edited, as: "ops@example.com" }, done.log, { executor });
  assert.equal(res.exitCode, 0);
  assert.match(done.lines[0], /^imported: [0-9a-f]{10} \(1 settings, applying as "sync"\)|^imported: [0-9a-f]{10}/);
  assert.match(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"), /Ciao dal file/);
  assert.equal(execFileSync("git", ["-C", tenantDir, "log", "-1", "--format=%ae"], { encoding: "utf8" }).trim(), "ops@example.com");
  assert.ok(executor.steps.some((s) => s.kind === "preflight"));

  const history = collect();
  await runConfig({ tenant: "homebase", subcommand: "history", limit: "5" }, history.log);
  assert.match(history.lines[0], /import\s+ops@example\.com/);

  const commit = history.lines[0].split(/\s+/)[0];
  const undo = collect();
  await runConfig({ tenant: "homebase", subcommand: "undo", commit }, undo.log, { executor: fakeExecutor() });
  assert.match(undo.lines[0], /^undone:/);
  assert.equal(readFileSync(join(tenantDir, "tenant.yaml"), "utf8").includes("Ciao dal file"), false);
});

test("an import that is not a valid tenant is refused before anything is written, naming the field", async (t) => {
  const { dir, tenantDir } = scratch(t);
  const before = readFileSync(join(tenantDir, "tenant.yaml"), "utf8");
  const bad = join(dir, "bad.yaml");
  writeFileSync(bad, before.replace(/^  escalation: true$/m, "  escalation: sideways"));
  await assert.rejects(runConfig({ tenant: "homebase", subcommand: "import", file: bad }, collect().log), /escalation/);
  await assert.rejects(runConfig({ tenant: "homebase", subcommand: "import", file: join(dir, "missing.yaml") }, collect().log), /could not be read/);
  assert.equal(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"), before);
});

test("up converges the roles after the agents sync and before doctor; apply asks for them once", async (t) => {
  scratch(t);
  const up = collect();
  await runUp({ repoRoot: "/repo", tenant: "homebase", compose: "/tmp/compose.yml", dryRun: true }, up.log);
  const at = (re) => up.lines.findIndex((l) => re.test(l));
  assert.ok(at(/sync --write/) < at(/sync-roles\.mjs --write/) && at(/sync-roles\.mjs --write/) < at(/doctor --tenant/));
  const render = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "render", roles: true, dryRun: true }, render.log);
  assert.equal(render.lines.filter((l) => /sync-roles/.test(l)).length, 0, "up already runs the role sync");
  const skip = collect();
  await runApply({ repoRoot: "/repo", tenant: "homebase", class: "render", roles: true, skipSync: true, dryRun: true }, skip.log);
  assert.equal(skip.lines.filter((l) => /sync-roles/.test(l)).length, 1);
});

test("runSyncRoles fails with the script's exit status and runs it against the tenant directory", () => {
  const calls = [];
  const spawn = (cmd, args, opts) => (calls.push({ args, env: opts.env }), { status: 3 });
  assert.throws(() => runSyncRoles({ tenantDir: "/t/home" }, () => {}, spawn), /sync-roles\.mjs exited 3/);
  assert.match(calls[0].args[0], /render\/sync-roles\.mjs$/);
  assert.deepEqual(calls[0].args.slice(1), ["--write"]);
  assert.equal(calls[0].env.VERA_TENANT_DIR, "/t/home");
  assert.doesNotThrow(() => runSyncRoles({ tenantDir: "/t" }, () => {}, () => ({ status: 0 })));
});

test("an up that syncs goes on, with the tenant it resolved, to the owner's binding, the accounts and the doctor", async (t) => {
  scratch(t);
  const done = [];
  const result = await runUp({ repoRoot: "/repo", tenant: "homebase", compose: "/tmp/compose.yml" }, () => {}, {
    startedAt: () => null,
    render: async ({ out }) => (mkdirSync(out, { recursive: true }), writeFileSync(join(out, "compose.env"), "")),
    up: async () => ({ status: 0 }),
    settle: async () => {},
    sync: () => ({ exitCode: 0 }),
    recreate: async () => true,
    syncRoles: () => done.push("roles"),
    bind: async ({ tenant }) => done.push(`bind ${tenant.id}`),
    leftovers: async ({ tenant }) => done.push(`accounts ${tenant.id}`),
    doctor: async () => (done.push("doctor"), { exitCode: 0 }),
  });
  assert.deepEqual(result, { exitCode: 0 });
  assert.deepEqual(done, ["roles", "bind homebase", "accounts homebase", "doctor"]);
});
