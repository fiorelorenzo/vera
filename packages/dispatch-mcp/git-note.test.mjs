import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gitRemoteNote, openPullRequestStep } from "./git-note.mjs";

test("in an agent's own container the prompt says to push without -u; elsewhere it says nothing", () => {
  assert.equal(gitRemoteNote({}, "lor/x"), "");
  const note = gitRemoteNote({ ASSISTANT_AGENT_IMAGE: "i", ASSISTANT_AGENT_NETWORK: "n" }, "lor/x");
  assert.match(note, /git push origin HEAD/);
  assert.doesNotMatch(note, /gh pr create/, "the pull request is opened by the run's tool, which the note on the checkout does not repeat");
  assert.match(note, /never `-u`/);
  for (const file of ["dispatch-task-prompt.md", "dispatch-issue-prompt.md"]) assert.ok(readFileSync(new URL(`./${file}`, import.meta.url), "utf8").includes("{{GIT_REMOTE}}"), file);
});

test("the pull request step is the run's tool on a repository the GitHub App covers and `gh pr create` anywhere else; both worker prompts carry it", () => {
  const covered = openPullRequestStep({ covered: true, branch: "dispatch/x" });
  assert.match(covered, /open_pull_request/);
  assert.match(covered, /`gh pr create` is refused/);
  assert.doesNotMatch(covered, /--head/, "a covered run is never told to open it with gh");
  assert.match(openPullRequestStep({ covered: false, branch: "dispatch/x" }), /gh pr create --head dispatch\/x/);
  for (const file of ["dispatch-task-prompt.md", "dispatch-issue-prompt.md"]) assert.ok(readFileSync(new URL(`./${file}`, import.meta.url), "utf8").includes("{{OPEN_PR}}"), file);
});
