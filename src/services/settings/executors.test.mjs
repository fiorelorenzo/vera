import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedServices, executorFor } from "./executors.mjs";
import { tail } from "../../install/settings-executor.mjs";
import { planFor } from "./jobs.mjs";
import { serviceChanges, servicesOfFeature } from "./feature-services.mjs";

const recorder = () => {
  const calls = [];
  return { calls, run: async (file, args, opts) => (calls.push({ file, args, opts }), { ok: true, code: 0, output: "" }) };
};

test("a step is a fixed program with arguments: nothing in a request reaches a shell", async () => {
  const r = recorder();
  const ex = executorFor({ tenantId: "t1", repoRoot: "/repo", stateDir: "/state", env: { PATH: "/bin", VERA_IDENTITY_KEY: "secret", SETTINGS_PORT: "1", VERA_TENANT_DIR: "/x", VERA_HEAD_IMAGE: "base:1" }, run: r.run });
  await ex.run({ kind: "preflight", tenantsRoot: "/tmp/root", out: "/tmp/out" });
  await ex.run({ kind: "apply", class: "sync", roles: true });
  await ex.run({ kind: "apply", class: "render", roles: false });
  await ex.run({ kind: "restartService", service: "watch" });
  await ex.run({ kind: "rebuild" });
  const [pre, sync, render, restart, build] = r.calls;
  assert.deepEqual(pre.args.slice(1), ["render", "all", "--tenant", "t1", "--out", "/tmp/out", "--preflight"]);
  assert.equal(pre.opts.env.VERA_TENANTS_ROOT, "/tmp/root");
  assert.ok(!("VERA_TENANT_DIR" in pre.opts.env), "the copy is found by id, not by the live directory");
  assert.deepEqual(sync.args.slice(1), ["apply", "--tenant", "t1", "--class", "sync", "--roles"]);
  assert.deepEqual(render.args.slice(1), ["apply", "--tenant", "t1", "--class", "render"]);
  assert.equal(restart.file, "docker");
  assert.deepEqual(restart.args.slice(-2), ["restart", "watch"]);
  assert.match(build.args[0], /deploy\/overlay\/build\.mjs$/);
  for (const c of r.calls) {
    assert.ok(!("VERA_IDENTITY_KEY" in c.opts.env) && !("SETTINGS_PORT" in c.opts.env), "the child does not inherit the service's own settings");
    assert.equal(c.opts.shell, undefined);
  }
});

test("a service outside the allowlist, an unknown class or an unknown step is refused without running anything", async () => {
  const r = recorder();
  const ex = executorFor({ tenantId: "t1", repoRoot: "/repo", stateDir: "/state", run: r.run });
  for (const step of [{ kind: "restartService", service: "sshd" }, { kind: "restartService", service: "watch; reboot" }, { kind: "restartService", service: "settings" }, { kind: "apply", class: "rm -rf" }, { kind: "reboot" }]) {
    const res = await ex.run(step);
    assert.equal(res.ok, false, JSON.stringify(step));
    assert.match(res.output, /refused/);
  }
  assert.equal(r.calls.length, 0);
  assert.ok(allowedServices().has("escalation"));
  assert.ok(!allowedServices().has("settings"), "the service never restarts itself");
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
  assert.deepEqual(planFor({ restart: "service", services: ["dispatch"] }), [{ kind: "restartService", service: "dispatch" }]);
  assert.deepEqual(planFor({ restart: "render", services: ["dispatch", "watch"], disable: ["watch"] }).map((s) => s.kind + (s.service ?? "")), ["apply", "services", "restartServicedispatch", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "rebuild", rebuild: "queue" }).map((s) => s.kind), ["apply", "services", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "rebuild", rebuild: "run" }).map((s) => s.kind), ["rebuild", "apply", "services", "apply", "apply"]);
  assert.deepEqual(planFor({ restart: "service", services: ["dispatch"], enable: ["watch"] }).map((s) => s.kind), ["services", "restartService"], "a switch is applied even under a class that does not render");
  assert.deepEqual(planFor({ restart: "render", doctor: false }).map((s) => s.class ?? s.kind), ["render", "services", "sync"], "a render that leaves the closing doctor out (a Telegram key saved before the first sign-in)");
  assert.throws(() => planFor({ restart: "reboot" }), /unknown restart class/);
});

test("a feature's services, and a switch is read from parsed features", () => {
  assert.deepEqual(servicesOfFeature("budgetGuard"), ["budget-guard"]);
  assert.deepEqual(servicesOfFeature("dispatch"), [], "the coding agents have no service any more");
  assert.deepEqual(servicesOfFeature("watch"), ["watch"]);
  assert.deepEqual(servicesOfFeature("meilisearch"), []);
  assert.deepEqual(serviceChanges({ watch: true, pages: false }, { watch: false, pages: true }), { enable: ["pages"], disable: ["watch"] });
  assert.deepEqual(serviceChanges({ browser: true }, { browser: false }).disable, ["browser-broker"]);
});

test("a job never restarts the service that runs it: the operator is told", async () => {
  assert.deepEqual(planFor({ restart: "service", services: ["settings", "dispatch"] }).map((s) => s.service), ["dispatch"]);
  const dir = mkdtempSync(join(tmpdir(), "jobs-own-"));
  const { createJobs } = await import("./jobs.mjs");
  const jobs = createJobs({ dir, executor: { run: async () => ({ ok: true, code: 0, output: "" }) } });
  const job = jobs.enqueue({ restart: "service", services: ["settings"] });
  await jobs.idle();
  assert.deepEqual(jobs.get(job.id).steps, []);
  assert.match(jobs.get(job.id).message, /operator restarts it/);
});

test("the compose profile applies through docker, with this service's own container refused", async () => {
  const calls = [];
  const exec = executorFor({ tenantId: "t", env: { VERA_REPO_ROOT: "/p" }, run: async (file, args) => { calls.push([file, ...args]); return { ok: true, code: 0, output: "" }; } });
  assert.equal(typeof exec.run, "function");
  assert.equal((await exec.run({ kind: "restartService", service: "settings" })).ok, false);
  assert.equal(calls.length, 0);
});

test("the doctor runs last: after the services a switch added are started, never inside the render", async () => {
  const plan = planFor({ restart: "render", services: ["dispatch"], enable: ["usage-report"] });
  assert.deepEqual(plan.map((s) => (s.kind === "apply" ? `apply:${s.class}${s.doctor === false ? ":nodoctor" : ""}${s.sync === false ? ":nosync" : ""}` : s.kind)), ["apply:render:nodoctor:nosync", "services", "restartService", "apply:sync", "apply:doctor"]);
  assert.equal(plan.at(-1).class, "doctor");
  assert.ok(plan.findIndex((s) => s.kind === "services") < plan.findIndex((s) => s.class === "doctor"));
  // A class that does not render has no doctor of its own, and a sync is unchanged.
  assert.deepEqual(planFor({ restart: "sync" }).map((s) => s.class), ["sync"]);

  // The executor turns that into the CLI's flags.
  const r = recorder();
  const ex = executorFor({ tenantId: "t1", repoRoot: "/repo", stateDir: "/state", env: {}, run: r.run });
  for (const step of plan.filter((s) => s.kind === "apply")) await ex.run(step);
  assert.deepEqual(r.calls.map((c) => c.args.slice(1)), [["apply", "--tenant", "t1", "--class", "render", "--skip-doctor", "--skip-sync"], ["apply", "--tenant", "t1", "--class", "sync"], ["apply", "--tenant", "t1", "--class", "doctor"]]);
});

test("a job runs its steps in that order, and the service is started before the doctor sees it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-order-"));
  const { createJobs } = await import("./jobs.mjs");
  const seen = [];
  const jobs = createJobs({ dir, executor: { run: async (step) => (seen.push(step.kind === "apply" ? `apply:${step.class}` : step.kind), { ok: true, code: 0, output: "" }) } });
  const job = jobs.enqueue({ restart: "render", enable: ["usage-report"] });
  await jobs.idle();
  assert.equal(jobs.get(job.id).status, "done");
  assert.deepEqual(seen, ["apply:render", "services", "apply:sync", "apply:doctor"]);
});

test("members' own jobs that wait are applied together, in one restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-batch-"));
  const { createJobs } = await import("./jobs.mjs");
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const seen = [];
  const jobs = createJobs({ dir, executor: { run: async (step) => { seen.push(step.kind === "apply" ? `apply:${step.class}` : step.kind); if (seen.length === 1) await held; return { ok: true, code: 0, output: "" }; } } });
  const first = jobs.enqueue({ restart: "sync", batch: true });
  await new Promise((resolve) => setImmediate(resolve));
  const second = jobs.enqueue({ restart: "render", batch: true });
  const third = jobs.enqueue({ restart: "sync", batch: true });
  release();
  await jobs.idle();
  assert.deepEqual(seen, ["apply:sync", "apply:render", "services", "apply:sync", "apply:doctor"], "the two that waited: one plan, of the heavier class");
  for (const job of [first, second, third]) assert.equal(jobs.get(job.id).status, "done");
  assert.deepEqual(jobs.get(third.id).steps, jobs.get(second.id).steps);
});
