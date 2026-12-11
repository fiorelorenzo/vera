import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXECUTORS, allowedUnits, executorFor } from "./executors.mjs";
import { tail } from "@assistant/install/settings-executor.mjs";
import { planFor } from "./jobs.mjs";
import { unitChanges, unitsOfFeature } from "./units.mjs";

const recorder = () => {
  const calls = [];
  return { calls, run: async (file, args, opts) => (calls.push({ file, args, opts }), { ok: true, code: 0, output: "" }) };
};

test("a step is a fixed program with arguments: nothing in a request reaches a shell", async () => {
  const r = recorder();
  const ex = executorFor("compose", { tenantId: "t1", repoRoot: "/repo", stateDir: "/state", env: { PATH: "/bin", ASSISTANT_IDENTITY_KEY: "secret", SETTINGS_PORT: "1", ASSISTANT_TENANT_DIR: "/x", ASSISTANT_HEAD_IMAGE: "base:1" }, run: r.run });
  await ex.run({ kind: "preflight", tenantsRoot: "/tmp/root", out: "/tmp/out" });
  await ex.run({ kind: "apply", class: "sync", roles: true });
  await ex.run({ kind: "apply", class: "render", roles: false });
  await ex.run({ kind: "restartUnit", unit: "assistant-watch.service" });
  await ex.run({ kind: "rebuild" });
  const [pre, sync, render, restart, build] = r.calls;
  assert.deepEqual(pre.args.slice(1), ["render", "all", "--tenant", "t1", "--out", "/tmp/out", "--preflight"]);
  assert.equal(pre.opts.env.ASSISTANT_TENANTS_ROOT, "/tmp/root");
  assert.ok(!("ASSISTANT_TENANT_DIR" in pre.opts.env), "the copy is found by id, not by the live directory");
  assert.deepEqual(sync.args.slice(1), ["apply", "--tenant", "t1", "--class", "sync", "--roles"]);
  assert.deepEqual(render.args.slice(1), ["apply", "--tenant", "t1", "--class", "render"]);
  assert.equal(restart.file, "docker");
  assert.deepEqual(restart.args.slice(-2), ["restart", "watch"]);
  assert.match(build.args[0], /deploy\/overlay\/build\.mjs$/);
  for (const c of r.calls) {
    assert.ok(!("ASSISTANT_IDENTITY_KEY" in c.opts.env) && !("SETTINGS_PORT" in c.opts.env), "the child does not inherit the service's own settings");
    assert.equal(c.opts.shell, undefined);
  }
});

test("a unit outside the allowlist, an unknown class or an unknown step is refused without running anything", async () => {
  const r = recorder();
  const ex = executorFor("compose", { tenantId: "t1", repoRoot: "/repo", stateDir: "/state", run: r.run });
  for (const step of [{ kind: "restartUnit", unit: "sshd.service" }, { kind: "restartUnit", unit: "assistant-watch.service; reboot" }, { kind: "restartUnit", unit: "assistant-settings.service" }, { kind: "apply", class: "rm -rf" }, { kind: "reboot" }]) {
    const res = await ex.run(step);
    assert.equal(res.ok, false, JSON.stringify(step));
    assert.match(res.output, /refused/);
  }
  assert.equal(r.calls.length, 0);
  assert.ok(allowedUnits().has("assistant-dispatch.service"));
  assert.ok(!allowedUnits().has("assistant-settings.service"), "the service never restarts itself");
});

test("compose is the only deployment: any other profile has no executor and the service refuses to start", () => {
  assert.throws(() => executorFor("mainframe", { tenantId: "t" }), /no way to apply a change on the "mainframe"/);
  assert.throws(() => executorFor("tunnel", { tenantId: "t" }), /no way to apply a change on the "tunnel"/);
  assert.deepEqual(Object.keys(EXECUTORS), ["compose"]);
});

test("output that looks like a credential is taken out of what a job reports", () => {
  const fake = ["sk", "ant", "not-a-real-key"].join("-"); // assembled so no credential-shaped literal sits in the repository
  assert.equal(tail(`fine\nAuthorization: Bearer ${fake}\nlast`), "fine\n[line with a credential removed]\nlast");
  assert.ok(tail("x".repeat(10000)).length < 4200);
});

test("the plan of a restart class", () => {
  assert.deepEqual(planFor({ restart: "live" }), []);
  assert.deepEqual(planFor({ restart: "sync" }), [{ kind: "apply", class: "sync", roles: false }]);
  assert.deepEqual(planFor({ restart: "sync", roles: true }), [{ kind: "apply", class: "sync", roles: true }]);
  assert.deepEqual(planFor({ restart: "service", services: ["assistant-dispatch.service"] }), [{ kind: "restartUnit", unit: "assistant-dispatch.service" }]);
  assert.deepEqual(planFor({ restart: "render", services: ["assistant-dispatch.service", "assistant-watch.service"], disable: ["assistant-watch.service"] }).map((s) => s.kind + (s.unit ?? "")), ["apply", "units", "restartUnitassistant-dispatch.service", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "rebuild", rebuild: "queue" }).map((s) => s.kind), ["apply", "units", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "rebuild", rebuild: "run" }).map((s) => s.kind), ["rebuild", "apply", "units", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "service", services: ["assistant-dispatch.service"], enable: ["assistant-watch.service"] }).map((s) => s.kind), ["units", "restartUnit"], "a switch is installed even under a class that does not render");
  assert.deepEqual(planFor({ restart: "render", doctor: false }).map((s) => s.class ?? s.kind), ["render", "units", "sync"], "a render that leaves the closing doctor out (LOR-782: a Telegram key saved before the first sign-in)");
  assert.throws(() => planFor({ restart: "reboot" }), /unknown restart class/);
});

test("a feature's units: a timer stands for the oneshot it runs, and a switch is read from parsed features", () => {
  assert.deepEqual(unitsOfFeature("budgetGuard"), ["assistant-budget-guard.timer"]);
  assert.deepEqual(unitsOfFeature("watch"), ["assistant-watch.service"]);
  assert.deepEqual(unitsOfFeature("meilisearch"), []);
  assert.deepEqual(unitChanges({ watch: true, pages: false }, { watch: false, pages: true }), { enable: ["assistant-pages.service"], disable: ["assistant-watch.service"] });
  assert.deepEqual(unitChanges({ browser: true }, { browser: false }).disable, ["assistant-browser-broker.service"]);
});

test("a job never restarts the service that runs it: the operator is told", async () => {
  assert.deepEqual(planFor({ restart: "service", services: ["assistant-settings.service", "assistant-dispatch.service"] }).map((s) => s.unit), ["assistant-dispatch.service"]);
  const dir = mkdtempSync(join(tmpdir(), "jobs-own-"));
  const { createJobs } = await import("./jobs.mjs");
  const jobs = createJobs({ dir, executor: { run: async () => ({ ok: true, code: 0, output: "" }) } });
  const job = jobs.enqueue({ restart: "service", services: ["assistant-settings.service"] });
  await jobs.idle();
  assert.deepEqual(jobs.get(job.id).steps, []);
  assert.match(jobs.get(job.id).message, /operator restarts assistant-settings\.service/);
});

test("the compose profile applies through docker, with this service's own unit refused (LOR-641)", async () => {
  const calls = [];
  const exec = executorFor("compose", { tenantId: "t", env: { ASSISTANT_REPO_ROOT: "/p" }, run: async (file, args) => { calls.push([file, ...args]); return { ok: true, code: 0, output: "" }; } });
  assert.equal(typeof exec.run, "function");
  assert.equal((await exec.run({ kind: "restartUnit", unit: "assistant-settings.service" })).ok, false);
  assert.equal(calls.length, 0);
});

test("the doctor runs last: after the units a switch added are installed and started, never inside the render (LOR-659)", async () => {
  const plan = planFor({ restart: "render", services: ["assistant-dispatch.service"], enable: ["assistant-usage-report.timer"] });
  assert.deepEqual(plan.map((s) => (s.kind === "apply" ? `apply:${s.class}${s.doctor === false ? ":nodoctor" : ""}${s.sync === false ? ":nosync" : ""}` : s.kind)), ["apply:render:nodoctor:nosync", "units", "restartUnit", "apply:sync", "apply:doctor"]);
  assert.equal(plan.at(-1).class, "doctor");
  assert.ok(plan.findIndex((s) => s.kind === "units") < plan.findIndex((s) => s.class === "doctor"));
  // A class that does not render has no doctor of its own, and a sync is unchanged.
  assert.deepEqual(planFor({ restart: "sync" }).map((s) => s.class), ["sync"]);

  // The executor turns that into the CLI's flags.
  const r = recorder();
  const ex = executorFor("compose", { tenantId: "t1", repoRoot: "/repo", stateDir: "/state", env: {}, run: r.run });
  for (const step of plan.filter((s) => s.kind === "apply")) await ex.run(step);
  assert.deepEqual(r.calls.map((c) => c.args.slice(1)), [["apply", "--tenant", "t1", "--class", "render", "--skip-doctor", "--skip-sync"], ["apply", "--tenant", "t1", "--class", "sync"], ["apply", "--tenant", "t1", "--class", "doctor"]]);
});

test("a job runs its steps in that order, and the unit is installed before the doctor sees it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-order-"));
  const { createJobs } = await import("./jobs.mjs");
  const seen = [];
  const jobs = createJobs({ dir, executor: { run: async (step) => (seen.push(step.kind === "apply" ? `apply:${step.class}` : step.kind), { ok: true, code: 0, output: "" }) } });
  const job = jobs.enqueue({ restart: "render", enable: ["assistant-usage-report.timer"] });
  await jobs.idle();
  assert.equal(jobs.get(job.id).status, "done");
  assert.deepEqual(seen, ["apply:render", "units", "apply:sync", "apply:doctor"]);
});
