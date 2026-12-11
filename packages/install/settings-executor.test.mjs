import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeExecutor, renderedProfiles } from "./settings-executor.mjs";

function setup(profiles = "dispatch,watch,proxy") {
  const dir = mkdtempSync(join(tmpdir(), "settings-executor-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "compose.env"), `ASSISTANT_HOME=/h\nCOMPOSE_PROFILES=${profiles}\n`);
  const calls = [];
  const run = async (file, args, opts) => { calls.push({ file, args, env: opts.env, cwd: opts.cwd }); return { ok: true, code: 0, output: "ok" }; };
  const units = new Set(["assistant-dispatch.service", "assistant-watch.service", "assistant-budget-guard.timer", "assistant-settings.service", "assistant-tunnel.service"]);
  const env = { ASSISTANT_REPO_ROOT: "/srv/assistant/product", ASSISTANT_IDENTITY_KEY: "secret", SETTINGS_PORT: "8328", ASSISTANT_HEAD_IMAGE: "head:1", PATH: "/usr/bin" };
  const exec = composeExecutor({ tenantId: "assistant", repoRoot: "/opt/assistant", env, run, units, stateDir });
  return { dir, stateDir, calls, exec };
}
const composeArgs = (stateDir) => ["compose", "-f", "/srv/assistant/product/deploy/compose/compose.yml", "--project-directory", stateDir, "--env-file", `${stateDir}/compose.env`];

test("restarting a unit is restarting its compose service, through docker and an argument list, and the signing key stays out of the child", async () => {
  const t = setup();
  try {
    assert.deepEqual(await t.exec.run({ kind: "restartUnit", unit: "assistant-dispatch.service" }), { ok: true, code: 0, output: "ok" });
    assert.deepEqual(t.calls[0].args, [...composeArgs(t.stateDir), "restart", "dispatch"]);
    assert.equal(t.calls[0].file, "docker");
    assert.equal(t.calls[0].env.ASSISTANT_IDENTITY_KEY, undefined);
    assert.equal(t.calls[0].env.SETTINGS_PORT, undefined);
    await t.exec.run({ kind: "restartUnit", unit: "assistant-budget-guard.timer" });
    assert.equal(t.calls[1].args.at(-1), "budget-guard", "a timer unit is the service its job runs in");
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a unit that is not in the allowlist, the settings service itself and anything that is not a unit name are refused without running docker", async () => {
  const t = setup();
  try {
    for (const unit of ["assistant-evil.service", "assistant-settings.service", "../../etc", "--privileged", undefined, "dispatch"]) {
      const r = await t.exec.run({ kind: "restartUnit", unit });
      assert.equal(r.ok, false, String(unit));
      assert.match(r.output, /refused/);
    }
    assert.equal(t.calls.length, 0);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a feature switch starts the services the render enabled and stops and removes the ones it took away", async () => {
  const t = setup("dispatch,watch,proxy");
  try {
    const r = await t.exec.run({ kind: "units", enable: ["assistant-watch.service", "assistant-tunnel.service"], disable: ["assistant-dispatch.service"] });
    assert.equal(r.ok, true);
    assert.deepEqual(t.calls.map((c) => c.args.slice(composeArgs(t.stateDir).length)), [["up", "-d", "watch"], ["stop", "dispatch"], ["rm", "-f", "dispatch"]]);
    assert.match(r.output, /tunnel is not rendered for this tenant, so it is not started/);
    assert.equal((await t.exec.run({ kind: "units", enable: ["assistant-evil.service"] })).ok, false);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a failing docker call ends the step and says which call failed", async () => {
  const t = setup();
  try {
    const failing = composeExecutor({ tenantId: "assistant", repoRoot: "/opt/assistant", env: { ASSISTANT_REPO_ROOT: "/p" }, run: async () => ({ ok: false, code: 1, output: "boom" }), stateDir: t.stateDir }, { run: async () => ({ ok: true }) });
    const r = await failing.run({ kind: "units", enable: ["assistant-watch.service"], disable: [] });
    assert.deepEqual([r.ok, r.code], [false, 1]);
    assert.match(r.output, /up -d watch: failed \(1\)[\s\S]*boom/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a rebuild stamps the brand on the base the install recorded, in a work directory of the state; without one it refuses", async () => {
  const t = setup();
  try {
    await t.exec.run({ kind: "rebuild" });
    const c = t.calls[0];
    assert.equal(c.file, process.execPath);
    assert.deepEqual(c.args, ["/opt/assistant/deploy/overlay/build.mjs", "--tenant", "assistant", "--base", "head:1", "--state-dir", t.stateDir]);
    assert.equal(c.env.ASSISTANT_OVERLAY_WORKDIR, `${t.stateDir}/overlay`);
    const bare = composeExecutor({ tenantId: "assistant", repoRoot: "/opt/assistant", env: {}, run: async () => assert.fail("nothing to run"), stateDir: t.stateDir }, { run: async () => ({}) });
    assert.match((await bare.run({ kind: "rebuild" })).output, /ASSISTANT_HEAD_IMAGE/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("preflight and apply run the CLI, with the signing key kept out of the child, and a step this does not know is refused", async () => {
  const t = setup();
  try {
    await t.exec.run({ kind: "preflight", tenantsRoot: "/tmp/root", out: "/tmp/out" });
    await t.exec.run({ kind: "apply", class: "sync" });
    assert.deepEqual(t.calls.map((c) => c.args.slice(1, 3)), [["render", "all"], ["apply", "--tenant"]]);
    for (const c of t.calls) assert.equal(c.env.ASSISTANT_IDENTITY_KEY, undefined);
    const refused = await t.exec.run({ kind: "future" });
    assert.equal(refused.ok, false);
    assert.match(refused.output, /refused: unknown step future/);
    assert.equal(t.calls.length, 2);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("the rendered profiles are read from compose.env; a missing file is no profiles", () => {
  const t = setup("a,b");
  try {
    assert.deepEqual(renderedProfiles(t.stateDir), ["a", "b"]);
    assert.deepEqual(renderedProfiles(join(t.dir, "nowhere")), []);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});
