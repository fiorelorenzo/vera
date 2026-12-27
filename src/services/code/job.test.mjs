import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

async function setup(t, options = {}) {
  const { project = {}, images = { plain: "runner@sha256:1", chrome: "chrome@sha256:2" } } = options;
  const dir = mkdtempSync(join(tmpdir(), "code-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = [{ id: "app", installation: "lin", repos: [{ repo: "example/app", branch: "main" }], credential: "GH", checks: ["pnpm test"], proofs: {}, agent: { limits: { maxCostUsd: 2 } }, ...project }];
  const github = { protected: new Set(["main"]), asked: [], broken: null };
  const mint = (kind) => async (repo) => {
    if (github.broken) throw github.broken;
    github.asked.push(`${kind} ${repo}`);
    return `ghs_${kind}_${github.asked.length}`;
  };
  const app = { pushToken: mint("push"), readToken: mint("read"), protects: async (_repo, branch) => {
    if (github.unreachable) throw new Error("GitHub did not answer");
    return github.protected.has(branch);
  }, protectsTag: async (_repo, tag) => github.protected.has(tag) };
  const service = createCodeService({
    stateDir: dir,
    installations: [{ id: "lin" }],
    trackers: new Map([["lin", fakeTracker()]]),
    projects,
    images,
    agent: { models: { roles: { default: "anthropic/m" } } },
    app: options.app === null ? null : app,
    questions: createGateBroker({ dir: () => join(dir, "gates") }),
    strings: chatStrings("en").code,
  });
  service.board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: "d", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "u/laptop", capacity: 1 });
  const job = async () => (await service.runners.handle("job", { claim, runner: "u/laptop", person: "ada@example.com" }))[1];
  return { service, claim, job, github };
}

test("the job of a claim is the card, its repository, the project's agent over the installation's, and no key", async (t) => {
  const { job } = await setup(t);
  const { ok, job: made } = await job();
  assert.equal(ok, true);
  assert.deepEqual(made.repo, { name: "example/app", url: "https://github.com/example/app.git", base: "main" });
  assert.deepEqual([made.branch, made.image, made.posture, made.checks], ["vera/app-1", "runner@sha256:1", "strict", ["pnpm test"]]);
  assert.deepEqual(made.agent, { defaults: { models: { roles: { default: "anthropic/m" } } }, project: { limits: { maxCostUsd: 2 } } });
  assert.ok(made.brief.includes("`pnpm test`") && made.brief.includes("handoff_ready") && made.brief.includes("vera/app-1"));
  assert.deepEqual([made.key, made.readKey], ["git-push", "git-read"]);
  assert.ok(!JSON.stringify(made).includes("ghs_"));
});

test("a project that needs a browser or starts containers says so, and one with no image to run in says why", async (t) => {
  const wide = await setup(t, { project: { chrome: true, nestedContainers: true } });
  const { job: made } = await wide.job();
  assert.deepEqual([made.image, made.posture], ["chrome@sha256:2", "nested"]);
  const none = await setup(t, { images: {} });
  assert.deepEqual(await none.job(), { ok: false, reason: "this installation names no run image (code.image)" });
});

test("a run is given its project's memory, and one that goes on after a lost run is told to start from the branch", async (t) => {
  const { service, job } = await setup(t, { project: { memoryMb: 12_000 } });
  const first = (await job()).job;
  assert.equal(first.memory, "12000m");
  assert.doesNotMatch(first.brief, /earlier run/);
  service.board.stopRunner("u/laptop");
  const claim = await service.board.assign({ runner: "u/desk", capacity: 1 });
  const [, made] = await service.runners.handle("job", { claim, runner: "u/desk", person: "ada@example.com" });
  assert.match(made.job.brief, /earlier run worked on this card.*do not start over/);
});

test("a run is not started where its GitHub App could write the base or a delivering branch, or where there is no App", async (t) => {
  const bare = await setup(t, { app: null });
  assert.match((await bare.job()).reason, /code\.githubApp/);
  const delivering = await setup(t, { project: { delivery: { preview: { trigger: "branch:preview" }, production: { trigger: "workflow:deploy.yml" } } } });
  assert.match((await delivering.job()).reason, /`preview` of example\/app/);
  delivering.github.protected.add("preview");
  assert.equal((await delivering.job()).ok, true);
  const tagging = await setup(t, { project: { delivery: { production: { trigger: "tag:v{date}-{sha}" } } } });
  assert.match((await tagging.job()).reason, /a tag like `v2000-01-01-0000000`/);
  tagging.github.protected.add("v2000-01-01-0000000");
  assert.equal((await tagging.job()).ok, true);
});

test("each read of a key mints a token of the App, under the run's token alone and not after the claim; a mint that fails answers 502", async (t) => {
  const { service, claim, github } = await setup(t);
  const ask = (method, path, extra) => service.runs.lease({ token: claim.token, method, path, ...extra });
  assert.deepEqual((await ask("GET", "/secrets"))[1].secrets.map((s) => s.name), ["git-push", "git-read"]);
  assert.equal((await ask("POST", "/leases", { secret: "other" }))[0], 404);
  assert.equal((await ask("POST", "/leases", { secret: "git-push" }))[0], 201);
  assert.equal((await ask("POST", "/leases/git-push/value"))[1].value, "ghs_push_1");
  assert.equal((await ask("POST", "/leases/git-read/value"))[1].value, "ghs_read_2");
  assert.deepEqual(github.asked, ["push example/app", "read example/app"]);
  assert.equal((await service.runs.lease({ token: `vr_${"0".repeat(64)}`, method: "POST", path: "/leases/git-push/value" }))[0], 401);
  github.broken = Object.assign(new Error("ENOENT: github-app.pem"), { code: "ENOENT" });
  assert.equal((await ask("POST", "/leases/git-push/value"))[0], 502);
  github.broken = null;
  service.board.giveBack(claim);
  assert.equal((await ask("POST", "/leases/git-push/value"))[0], 401);
});

test("a project that asks for screenshots is refused at the claim, and a GitHub that did not answer is tried again", async (t) => {
  const shots = await setup(t, { project: { proofs: { ui: "screenshots" } } });
  assert.match((await shots.job()).reason, /proofs\.ui/);
  const away = await setup(t);
  away.github.unreachable = true;
  const answered = await away.job();
  assert.deepEqual([answered.ok, answered.retry], [false, true]);
});
