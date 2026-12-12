// The comparison that keeps a writer from creating a second skill of a subject (LOR-929), on the descriptions of real skills of the owner's
// library: pairs that are one subject are flagged, unrelated ones and pairs that only point at each other are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_MATCHES, findSimilar, significantWords, stem } from "./similar-skills.mjs";

const REAL = {
  "speeding-up-slow-ci": "Use when CI feels slow or you spend a run waiting for a workflow, when Actions minutes run out, when a suite is fast locally and slow on a runner, when a PR needs several CI rounds, or before splitting a workflow job that is also a required status check.",
  "sandbox-next": "Build or maintain Cloudflare Sandbox apps on @cloudflare/sandbox@next (SDK 1.0 preview). Use sandbox-migrate-to-next when porting a stable app.",
  "sandbox-stable": "Build or maintain Cloudflare Sandbox apps on the stable @cloudflare/sandbox package. Use sandbox-next for preview apps and sandbox-migrate-to-next for stable-to-preview migrations.",
  "filing-linear-issues": "Use when an issue is about to be filed, parented, moved to another status, commented on or closed in Linear, when a project, milestone or initiative has to be chosen, or when a project needs a status update.",
  "linear-pm": "Use when writing to one of the owner's three Linear workspaces (personal, studio, Seaview) and the question is which key or MCP server reaches which one, which workspace has the repo label group and which language it speaks, where the audit and project-update scripts live and which key they run with, or why Seaview keeps Jira beside Linear. Whether a project needs a status update, and filing, moving or closing an issue, is filing-linear-issues.",
  "improving-skills": "Use when a run hit friction (a tool failed twice, the same search repeated, the human corrected you, a trap was found the hard way) and before finishing, when the reflect-gate nudge fires, or when asked to write down what you just learned, and the lesson is a tool behaviour, procedure, trap or rule for the skill corpus, an always-on file or a repo. A preference or fact about the owner, a client, a person or a past decision is using-long-term-memory.",
  "using-long-term-memory": "Use when about to recall or retain long-term memory, when a person, client, project or past decision comes up, when told to remember something, when a preference or correction is stated, or when unsure whether a fact belongs in memory, a skill or a repo file.",
  cloudflare: "Comprehensive Cloudflare platform skill covering Workers, Pages, storage (KV, D1, R2), AI (Workers AI, Vectorize, Agents SDK), feature flags (Flagship), networking (Tunnel, Spectrum), security (WAF, DDoS), and infrastructure-as-code (Terraform, Pulumi). Use for any Cloudflare development task. Biases towards retrieval from Cloudflare docs over pre-trained knowledge.",
  "workers-best-practices": "Reviews and authors Cloudflare Workers code against production best practices. Load when writing new Workers, reviewing Worker code, configuring wrangler.jsonc, or checking for common Workers anti-patterns (streaming, floating promises, global state, secrets, bindings, observability). Biases towards retrieval from Cloudflare docs over pre-trained knowledge.",
  "ui-brief-first": "Use when a UI surface is about to exist or change shape (a new page, screen, component or landing, or a redesign that restructures one) and before any markup, CSS or styled component is written, or when it is unclear whether a UI choice needs a picture or a decisions-file row.",
  "ui-visual-review": "Use when UI code is written but not yet shown or called done, when reviewing a UI change or PR, when a visual defect must be reproduced, or when about to claim that a page, screen or component looks right. It verifies an implemented surface renders as claimed.",
  "opening-a-pull-request": "Use when a change is green locally and is about to become a pull request, or when one is being titled, described, reviewed, watched through CI or merged, and a tracker card is about to move or close.",
  "mac-bridge": "Use when work has to reach the Mac from the devbox: pushing a file, `ssh mac` or `scp`, `gh` or `git@github.com` failing over that link, `claude -p` claiming \"Not logged in\" though the Mac is logged in, diagnosing a Mac daemon, account or Calendar sync over SSH, driving a simulator or a GUI app there, or reaching a device-bound Mac credential. The Mac runs no agents and `claude-in-chrome` there is driven by hand only; which machine owns the work is agent-harness, an agent's logged-in browser is chrome-profiles.",
  "auditing-artifact-language": "Use when a surface has to be proven to be in the language it decided, or when someone reports that a tracker or repo has issues, PRs, milestones or docs in the wrong language. Covers finding every offending span without drowning in false positives, and deciding which foreign-language text is a defect and which is evidence that must stay. Writing a new issue in the right language is linear-pm.",
};
const others = (...except) => Object.entries(REAL).filter(([name]) => !except.includes(name)).map(([name, description]) => ({ name, description }));
const names = (found) => found.map((f) => f.name);

test("a skill about slow CI under another name is flagged against the skill that already covers it, by name and by description", () => {
  const byName = findSimilar({ name: "speeding-up-ci-runs", description: "Use when CI runs are slow and a build takes long to finish." }, others());
  assert.deepEqual(names(byName), ["speeding-up-slow-ci"]);
  assert.deepEqual(byName[0].shared.filter((w) => ["ci", "speed"].includes(w)), ["ci", "speed"]);
  const byDescription = findSimilar({ name: "cutting-pipeline-waits", description: "Use when a CI workflow is slow, a job waits for a runner, Actions minutes run out or a PR needs several CI rounds before it goes green." }, others());
  assert.deepEqual(names(byDescription), ["speeding-up-slow-ci"]);
});

test("a skill about another subject is not flagged next to unrelated skills", () => {
  assert.deepEqual(findSimilar({ name: "checking-dns-records", description: "Use when a domain stops resolving or a record has to be added, to look up the nameservers and compare what each one answers." }, others()), []);
  assert.deepEqual(findSimilar({ name: "rotating-an-api-key", description: "Use when a credential has leaked or expired and every service that holds it has to be given the new one." }, others()), []);
});

test("the real pairs that are one subject are flagged; pairs that only point at each other or share a platform are not", () => {
  assert.deepEqual(names(findSimilar({ name: "sandbox-next", description: REAL["sandbox-next"] }, others("sandbox-next"))), ["sandbox-stable"]);
  assert.deepEqual(names(findSimilar({ name: "filing-linear-issues", description: REAL["filing-linear-issues"] }, others("filing-linear-issues"))), ["linear-pm"]);
  // improving-skills names using-long-term-memory as where a preference goes: half of the shorter description is not more than half.
  assert.deepEqual(findSimilar({ name: "improving-skills", description: REAL["improving-skills"] }, others("improving-skills")), []);
  for (const name of ["cloudflare", "workers-best-practices", "ui-brief-first", "ui-visual-review", "opening-a-pull-request", "mac-bridge", "auditing-artifact-language"]) {
    assert.deepEqual(findSimilar({ name, description: REAL[name] }, others(name)), [], name);
  }
});

test("a `Not for` clause names another subject and does not count toward this one", () => {
  const a = { name: "reading-build-logs", description: "Use when a build fails and its log has to be read. Not for deploys, releases, rollbacks, migrations or incidents." };
  const b = { name: "running-releases", description: "Use when a release, a deploy, a rollback or a migration has to be run." };
  assert.deepEqual(findSimilar(a, [b]), []);
});

test("at most three matches come back, the closest first, and never the skill's own name", () => {
  const description = "Use when a flaky test fails on CI and has to be retried, quarantined, isolated or fixed before the merge.";
  const family = ["fixing-flaky-tests", "quarantining-flaky-tests", "retrying-flaky-tests", "isolating-flaky-tests"].map((name, i) => ({ name, description: i === 0 ? description : `${description} Also ${"x".repeat(i)}.` }));
  const found = findSimilar({ name: "fixing-flaky-test-runs", description }, [...family, { name: "fixing-flaky-test-runs", description }]);
  assert.equal(found.length, MAX_MATCHES);
  assert.ok(!names(found).includes("fixing-flaky-test-runs"));
  assert.ok(found.every((f, i) => i === 0 || found[i - 1].score >= f.score));
});

test("the words of a text are lowercase letters without grammar and the words every skill description uses, with endings cut", () => {
  assert.deepEqual([...significantWords("Use when the Skill is Running slow CI runs")].sort(), ["ci", "run", "slow"]);
  assert.equal(stem("speeding"), "speed");
  assert.equal(stem("speeds"), "speed");
  assert.equal(stem("running"), stem("run"));
  assert.equal(stem("runs"), stem("run"));
  assert.equal(stem("writing"), stem("write"));
  assert.equal(stem("policies"), "policy");
});
