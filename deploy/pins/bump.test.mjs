// A run against a real git repository and a bare origin, with the registry and GitHub answered by tables: what it opens, what it leaves alone, and what it never does twice.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BOT, isNewer, lintPr, REPO_ROOT, runBumps } from "./bump.mjs";
import { NotPublished } from "./sources.mjs";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);

const manifest = {
  tools: {
    alpha: {
      scope: "deploy",
      source: { kind: "github-release", repo: "o/alpha" },
      changelog: "https://example.test/alpha/compare/{from}...{version}",
      notes: "Read alpha's migration notes first.",
      post: [{ cwd: ".", run: ["regenerate-lock"] }],
      sites: [
        { file: "a.txt", pattern: "alpha=(?<version>[0-9.]+)" },
        { file: "a.lock", pattern: "locked-(?<version>[0-9.]+)" },
      ],
    },
    beta: {
      scope: "harness",
      source: { kind: "floating-tag" },
      image: { ref: "beta", tag: "1" },
      sites: [{ file: "b.txt", pattern: "beta@sha256:(?<digest>[0-9a-f]{64})" }],
    },
  },
};

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A commit on main by someone else: the checkout of the run is left on a detached head, so the person's own work starts by going back to main. */
function advanceMain(box, files) {
  git(box.work, "switch", "--quiet", "main");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(box.work, name), text);
  git(box.work, "add", "-A");
  git(box.work, "commit", "--quiet", "-m", "main moves");
  git(box.work, "push", "--quiet", "origin", "main");
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "pins-bump-"));
  const origin = join(dir, "origin.git");
  git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  const work = join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  git(work, "config", "user.name", "Person");
  git(work, "config", "user.email", "person@example.test");
  for (const f of [".github/workflow.json", ".github/kit/bin/pr_lint.py"]) {
    mkdirSync(dirname(join(work, f)), { recursive: true });
    cpSync(join(REPO_ROOT, f), join(work, f));
  }
  mkdirSync(join(work, "docs"));
  writeFileSync(join(work, "docs/alpha.md"), "alpha 1.0.0 is what the page describes\n");
  writeFileSync(join(work, "a.txt"), "alpha=1.0.0\n");
  writeFileSync(join(work, "a.lock"), "locked-1.0.0\n");
  writeFileSync(join(work, "b.txt"), `beta@sha256:${D1}\n`);
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "init");
  git(work, "push", "--quiet", "origin", "main");
  return { dir, origin, work };
}

function fakeGh() {
  const prs = [];
  const calls = [];
  let n = 100;
  return {
    prs,
    calls,
    openPrs: async () => prs.filter((p) => p.state === "open").map((p) => ({ ...p })),
    closedUnmerged: async ({ prefix, title }) => prs.some((p) => p.state === "closed" && !p.merged && p.headRefName.startsWith(prefix) && p.title === title),
    async create({ title, body, head, base }) {
      calls.push("create");
      const number = n++;
      prs.push({ number, title, body, headRefName: head, base, url: `https://github.test/pull/${number}`, state: "open" });
      return `https://github.test/pull/${number}`;
    },
    async edit(number, { title, body }) {
      calls.push("edit");
      Object.assign(prs.find((p) => p.number === number), { title, body });
    },
    async close(number, comment) {
      calls.push("close");
      Object.assign(prs.find((p) => p.number === number), { state: "closed", merged: false, closedWith: comment });
    },
  };
}

/** What each tool's newest release is, changed by a test between runs. */
function releases(state) {
  return async (tool) => {
    const r = state[tool.id];
    if (r instanceof Error) throw r;
    return r;
  };
}
const alpha = (version) => ({ version, label: version, values: { version }, evidence: [`version ${version}: newest release of o/alpha`] });
const beta = (digest) => ({ version: null, label: `sha256:${digest.slice(0, 12)}`, values: { digest }, evidence: ["digest: manifest digest of beta:1 as the registry serves it"] });

function runner(box, gh, state, extra = {}) {
  return (options = {}) =>
    runBumps({
      root: box.work,
      manifest,
      resolve: releases(state),
      gh,
      lint: lintPr(box.work),
      card: "LOR-1128",
      log: () => {},
      // a lockfile regenerated from what the rewrite wrote, as `npm install --package-lock-only` would
      post: (_argv, cwd) => writeFileSync(join(cwd, "a.lock"), `locked-${/alpha=(\S+)/.exec(readFileSync(join(cwd, "a.txt"), "utf8"))[1]}\n`),
      ...extra,
      ...options,
    });
}

const show = (box, branch, file) => git(box.origin, "show", `${branch}:${file}`);
const branches = (box) => git(box.origin, "branch", "--list", "bump/*", "--format=%(refname:short)").split("\n").filter(Boolean).sort();

test("a newer release opens one pull request: the pin, its regenerated lockfile and the old to new in the body, which the repository's own linter accepts", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: alpha("1.1.0"), beta: beta(D1) };
  const results = await runner(box, gh, state)();
  assert.deepEqual(results.map((r) => [r.tool, r.status]), [["alpha", "opened"], ["beta", "current"]]);
  assert.deepEqual(branches(box), ["bump/alpha-1.1.0"]);
  assert.equal(show(box, "bump/alpha-1.1.0", "a.txt"), "alpha=1.1.0");
  assert.equal(show(box, "bump/alpha-1.1.0", "a.lock"), "locked-1.1.0", "the post step ran after the rewrite and its file is in the commit");
  assert.equal(git(box.origin, "log", "-1", "--format=%an <%ae>", "bump/alpha-1.1.0"), `${BOT.name} <${BOT.email}>`);
  assert.equal(git(box.origin, "log", "-1", "--format=%B", "bump/alpha-1.1.0"), "chore(deploy): bump alpha to 1.1.0\n\nLOR-1128.");
  assert.equal(git(box.origin, "rev-list", "--count", "main..bump/alpha-1.1.0"), "1");
  assert.equal(gh.prs.length, 1);
  const pr = gh.prs[0];
  assert.equal(pr.title, "chore(deploy): bump alpha to 1.1.0");
  assert.equal(pr.headRefName, "bump/alpha-1.1.0");
  assert.match(pr.body, /bump alpha from 1\.0\.0 to 1\.1\.0 \(changes: https:\/\/example\.test\/alpha\/compare\/1\.0\.0\.\.\.1\.1\.0\)/);
  assert.match(pr.body, /\| `a\.txt` \| version \| `1\.0\.0` \| `1\.1\.0` \|/);
  assert.match(pr.body, /Read alpha's migration notes first\./);
  assert.match(pr.body, /docs\/alpha\.md:1:alpha 1\.0\.0 is what the page describes/, "the places that still say the old version are listed for the reviewer");
  assert.match(pr.body, /\nLinear: LOR-1128\.\n$/);
  assert.equal(git(box.work, "status", "--porcelain"), "");
  assert.equal(git(box.work, "rev-parse", "HEAD"), git(box.work, "rev-parse", "origin/main"), "the checkout is left where it was");
});

test("a floating tag whose digest moved opens a pull request titled with the start of the new digest, and a tool that is not behind opens nothing", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const results = await runner(box, gh, { alpha: alpha("1.0.0"), beta: beta(D2) })();
  assert.deepEqual(results.map((r) => [r.tool, r.status]), [["alpha", "current"], ["beta", "opened"]]);
  assert.equal(gh.prs[0].title, `chore(harness): bump beta to sha256:${D2.slice(0, 12)}`);
  assert.equal(show(box, `bump/beta-sha256-${D2.slice(0, 12)}`, "b.txt"), `beta@sha256:${D2}`);
  assert.equal(branches(box).length, 1);
  assert.ok(!(await runner(box, fakeGh(), { alpha: alpha("0.9.0"), beta: beta(D1) })()).some((r) => r.status !== "current"), "a release older than the pin is no move");
});

test("an open pull request of the tool is updated in place for a newer release, never duplicated, and left alone when nothing changed", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: alpha("1.1.0"), beta: beta(D1) };
  const run = runner(box, gh, state);
  await run();
  const before = git(box.origin, "rev-parse", "bump/alpha-1.1.0");

  assert.deepEqual((await run()).map((r) => r.status), ["unchanged", "current"], "the same week again changes nothing");
  assert.equal(git(box.origin, "rev-parse", "bump/alpha-1.1.0"), before, "and pushes nothing");
  assert.deepEqual(gh.calls, ["create"]);

  state.alpha = alpha("1.2.0");
  assert.equal((await run())[0].status, "updated");
  assert.deepEqual(gh.calls, ["create", "edit"], "one pull request, edited");
  assert.deepEqual(branches(box), ["bump/alpha-1.1.0"], "the branch of the open pull request is reused");
  assert.equal(show(box, "bump/alpha-1.1.0", "a.txt"), "alpha=1.2.0");
  assert.equal(git(box.origin, "rev-list", "--count", "main..bump/alpha-1.1.0"), "1", "rebuilt on main, one commit");
  assert.equal(gh.prs.length, 1);
  assert.equal(gh.prs[0].title, "chore(deploy): bump alpha to 1.2.0");
  assert.match(gh.prs[0].body, /from 1\.0\.0 to 1\.2\.0/);
});

test("when main moves under an open pull request, the branch is left while it carries the same change and rebuilt on main when it no longer does", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const run = runner(box, gh, { alpha: alpha("1.1.0"), beta: beta(D1) });
  await run();
  const first = git(box.origin, "rev-parse", "bump/alpha-1.1.0");
  advanceMain(box, { "other.txt": "something else\n" });
  assert.equal((await run())[0].status, "unchanged", "the pin's own change is what the branch carries, and it is already there");
  assert.equal(git(box.origin, "rev-parse", "bump/alpha-1.1.0"), first, "so nothing is pushed for the sake of it");

  advanceMain(box, { "a.txt": "alpha=1.0.5\n", "a.lock": "locked-1.0.5\n" });
  assert.equal((await run())[0].status, "updated");
  git(box.origin, "merge-base", "--is-ancestor", "main", "bump/alpha-1.1.0");
  assert.equal(git(box.origin, "rev-list", "--count", "main..bump/alpha-1.1.0"), "1");
  assert.match(gh.prs[0].body, /from 1\.0\.5 to 1\.1\.0/);
});

test("a branch a person has added a commit to is left as it is", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: alpha("1.1.0"), beta: beta(D1) };
  const run = runner(box, gh, state);
  await run();
  git(box.work, "fetch", "--quiet", "origin");
  git(box.work, "switch", "--quiet", "-c", "bump/alpha-1.1.0", "origin/bump/alpha-1.1.0");
  writeFileSync(join(box.work, "fix.txt"), "a test updated by hand\n");
  git(box.work, "add", "fix.txt");
  git(box.work, "commit", "--quiet", "-m", "fix: update the table");
  git(box.work, "push", "--quiet", "origin", "bump/alpha-1.1.0");
  git(box.work, "switch", "--quiet", "main");
  git(box.work, "branch", "-D", "bump/alpha-1.1.0");
  const mine = git(box.origin, "rev-parse", "bump/alpha-1.1.0");

  state.alpha = alpha("1.2.0");
  const [result] = await run();
  assert.equal(result.status, "kept");
  assert.equal(git(box.origin, "rev-parse", "bump/alpha-1.1.0"), mine, "nothing was force-pushed over the person's commit");
  assert.deepEqual(gh.calls, ["create"]);
});

test("a pull request closed without merging for this version is a decision, whatever branch it was reused on, and the next version is a new proposal", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: alpha("1.1.0"), beta: beta(D1) };
  const run = runner(box, gh, state);
  await run();
  state.alpha = alpha("1.2.0");
  await run();
  assert.equal(gh.prs[0].headRefName, "bump/alpha-1.1.0", "the pull request kept the branch of the first version");
  gh.prs[0].state = "closed";
  gh.prs[0].merged = false;
  assert.equal((await run())[0].status, "dismissed");
  assert.deepEqual(gh.calls, ["create", "edit"], "no second pull request for the version that was declined");
  state.alpha = alpha("1.3.0");
  assert.equal((await run())[0].status, "opened");
  assert.equal(gh.prs.length, 2);
  assert.equal(gh.prs[1].headRefName, "bump/alpha-1.3.0");
});

test("an open pull request that main has overtaken is closed with the reason, and nothing is opened", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: alpha("1.1.0"), beta: beta(D1) };
  const run = runner(box, gh, state);
  await run();
  advanceMain(box, { "a.txt": "alpha=1.1.0\n", "a.lock": "locked-1.1.0\n" });
  assert.equal((await run())[0].status, "closed");
  assert.equal(gh.prs[0].state, "closed");
  assert.match(gh.prs[0].closedWith, /alpha is at 1\.1\.0 on main/);
});

test("a release whose files are not published yet is skipped, and a tool that fails does not stop the others", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const state = { alpha: new NotPublished("alpha-linux.tgz is not published (404)"), beta: beta(D2) };
  const results = await runner(box, gh, state)();
  assert.deepEqual(results.map((r) => r.status), ["pending", "opened"]);

  advanceMain(box, { "b.txt": "no longer the line the pattern describes\n" });
  const second = await runner(box, gh, { alpha: alpha("1.1.0"), beta: beta(D2) })();
  assert.deepEqual(second.map((r) => r.status), ["opened", "error"]);
  assert.match(second[1].detail, /matches nothing in b\.txt/);
});

test("a dry run reads and reports and writes nothing, and a dirty checkout or an unknown tool is refused before anything", async () => {
  const box = sandbox();
  const gh = fakeGh();
  const run = runner(box, gh, { alpha: alpha("1.1.0"), beta: beta(D1) });
  assert.deepEqual((await run({ dryRun: true })).map((r) => r.status), ["would-open", "current"]);
  assert.deepEqual(branches(box), []);
  assert.deepEqual(gh.calls, []);
  await assert.rejects(run({ only: ["gamma"] }), /no such tool in the manifest: gamma/);
  await assert.rejects(run({ card: undefined }), /--card LOR-n is required/);
  writeFileSync(join(box.work, "a.txt"), "alpha=9.9.9\n");
  await assert.rejects(run(), /working tree is not clean/);
});

test("only the tools asked for are looked at", async () => {
  const box = sandbox();
  const results = await runner(box, fakeGh(), { alpha: alpha("1.1.0"), beta: beta(D2) })({ only: ["beta"] });
  assert.deepEqual(results.map((r) => r.tool), ["beta"]);
});

test("a tool whose release is older than its pin, or whose floating digest is the same, is not behind", () => {
  assert.equal(isNewer({ values: { version: "1.10.0" } }, { version: "1.9.0", values: {} }), false);
  assert.equal(isNewer({ values: { version: "1.9.0" } }, { version: "1.10.0", values: {} }), true);
  assert.equal(isNewer({ values: { digest: D1 } }, { version: null, values: { digest: D1 } }), false);
});
