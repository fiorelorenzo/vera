import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

async function setup(t, { project = {}, images = { plain: "runner@sha256:1", chrome: "chrome@sha256:2" } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = [{ id: "app", installation: "lin", repos: [{ repo: "example/app", branch: "main" }], credential: "GH", checks: ["pnpm test"], proofs: {}, agent: { limits: { maxCostUsd: 2 } }, ...project }];
  let token = "ghp_one\n";
  const service = createCodeService({
    stateDir: dir,
    installations: [{ id: "lin" }],
    trackers: new Map([["lin", fakeTracker()]]),
    projects,
    images,
    agent: { models: { roles: { default: "anthropic/m" } } },
    gitToken: () => token,
    questions: createGateBroker({ dir: () => join(dir, "gates") }),
    strings: chatStrings("en").code,
  });
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "u/laptop", capacity: 1 });
  const job = async () => (await service.runners.handle("job", { claim, runner: "u/laptop", person: "ada@example.com" }))[1];
  return { service, claim, job, rotate: (next) => (token = next) };
}

test("the job of a claim is the card, its repository, the project's agent over the installation's, and no key", async (t) => {
  const { job } = await setup(t);
  const { ok, job: made } = await job();
  assert.equal(ok, true);
  assert.deepEqual(made.repo, { name: "example/app", url: "https://github.com/example/app.git", base: "main" });
  assert.deepEqual([made.branch, made.image, made.posture, made.checks], ["vera/app-1", "runner@sha256:1", "strict", ["pnpm test"]]);
  assert.deepEqual(made.agent, { defaults: { models: { roles: { default: "anthropic/m" } } }, project: { limits: { maxCostUsd: 2 } } });
  assert.ok(made.brief.includes("`pnpm test`") && made.brief.includes("handoff_ready") && made.brief.includes("vera/app-1"));
  assert.ok(!JSON.stringify(made).includes("ghp_"));
});

test("a project that needs a browser or starts containers says so, and one with no image to run in says why", async (t) => {
  const wide = await setup(t, { project: { chrome: true, nestedContainers: true } });
  const { job: made } = await wide.job();
  assert.deepEqual([made.image, made.posture], ["chrome@sha256:2", "nested"]);
  const none = await setup(t, { images: {} });
  assert.deepEqual(await none.job(), { ok: false, reason: "this installation names no run image (code.image)" });
});

test("the repository's token is leased under the run's token alone, the one in the file now, and not after the claim", async (t) => {
  const { service, claim, rotate } = await setup(t);
  const ask = (method, path, extra) => service.runs.lease({ token: claim.token, method, path, ...extra });
  assert.equal(ask("GET", "/secrets")[1].secrets[0].name, "git-push");
  assert.equal(ask("POST", "/leases", { secret: "other" })[0], 404);
  assert.equal(ask("POST", "/leases", { secret: "git-push" })[0], 201);
  rotate("ghp_two\n");
  assert.equal(ask("POST", "/leases/git-push/value")[1].value, "ghp_two");
  assert.equal(service.runs.lease({ token: `vr_${"0".repeat(64)}`, method: "POST", path: "/leases/git-push/value" })[0], 401);
  service.board.giveBack(claim);
  assert.equal(ask("POST", "/leases/git-push/value")[0], 401);
});
