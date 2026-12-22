import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandoffGate, missingProof } from "./handoff.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const project = { checks: ["pnpm test"], proofs: { ui: "screenshots" }, ci: true };
const run = () => ({ head: HEAD, checks: [{ command: "pnpm test", sha: HEAD, exitCode: 0 }], openItems: [], proofs: [{ kind: "ui", sha: HEAD, id: "shot" }] });
const pull = (over) => ({ head: HEAD, draft: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "ci", state: "success" }], required: [], changesWorkflows: false, ...over });
const facts = (over) => ({ head: HEAD, pull: pull(over) });
const published = new Set(["shot"]);
const missing = (over = {}) => missingProof({ project, run: run(), facts: facts(), published, ...over });

test("a complete handoff passes", () => {
  assert.deepEqual(missing(), []);
});

test("each missing piece of proof sends the handoff back and says which", () => {
  const cases = {
    "no branch": [{ facts: { head: null, pull: null } }, /not on GitHub/],
    "unpushed commit": [{ run: { ...run(), head: OLD } }, /push the last commit/],
    "no pull request": [{ facts: { head: HEAD, pull: null } }, /no open pull request/],
    "a draft": [{ facts: facts({ draft: true }) }, /draft/],
    "changes asked": [{ facts: facts({ changesRequested: true }) }, /asks for changes/],
    "open thread": [{ facts: facts({ unresolvedThreads: 2 }) }, /2 review thread/],
    "failed check": [{ facts: facts({ checks: [{ name: "unit", state: "failure" }] }) }, /failed on the last commit: unit/],
    "running check": [{ facts: facts({ checks: [{ name: "e2e", state: "pending" }] }) }, /still running.*e2e/],
    "a required check not created yet": [{ facts: facts({ required: ["ci", "e2e"] }) }, /base branch requires.*e2e/],
    "no check at all": [{ facts: facts({ checks: [] }) }, /No check has reported/],
    "own check not run": [{ run: { ...run(), checks: [] } }, /`pnpm test` has not run/],
    "own check of an older commit": [{ run: { ...run(), checks: [{ command: "pnpm test", sha: OLD, exitCode: 0 }] } }, /has not run/],
    "own check failed": [{ run: { ...run(), checks: [{ command: "pnpm test", sha: HEAD, exitCode: 1 }] } }, /failed with exit 1/],
    "no screenshot": [{ run: { ...run(), proofs: [] } }, /screenshots/],
    "screenshot of an older commit": [{ run: { ...run(), proofs: [{ kind: "ui", sha: OLD, id: "shot" }] } }, /screenshots/],
    "screenshot that does not exist": [{ published: new Set() }, /screenshots/],
    "plan not reported": [{ run: { ...run(), openItems: undefined } }, /plan was not reported/],
    "open item": [{ run: { ...run(), openItems: ["write the test"] } }, /open items: write the test/],
  };
  for (const [name, [over, says]] of Object.entries(cases)) {
    const found = missing(over);
    assert.equal(found.length, 1, `${name}: ${found}`);
    assert.match(found[0], says, name);
  }
});

test("a project with no CI and no proofs of its own asks for neither", () => {
  assert.deepEqual(missingProof({ project: { checks: [], proofs: {}, ci: false }, run: { head: HEAD, openItems: [] }, facts: facts({ checks: [] }) }), []);
});

test("the gate reads the project's repository and counts only the proofs that exist", async () => {
  const asked = [];
  const github = () => ({ facts: async (...args) => (asked.push(args), facts()) });
  const gate = (artifactExists) => createHandoffGate({ github, artifactExists }).check({ project, repo: { repo: "acme/app", branch: "main" }, branch: "vera/card-1", run: run() });
  assert.equal((await gate(async (id) => id === "shot")).ok, true);
  assert.equal((await gate(async () => false)).ok, false);
  assert.equal((await gate(undefined)).ok, false, "with nothing to ask, no proof counts");
  assert.deepEqual(asked[0], ["acme/app", "vera/card-1", "main"]);
});
