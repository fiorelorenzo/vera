// The proof a handoff needs before anything is merged (docs/develop/servers/code.md, "Handoff"). Nothing here takes the agent's word: the facts about
// the branch, the pull request, its checks and its review come from GitHub, and what only the run's machine can see (the commit it is at, the
// project's own checks, the open items of its plan, the proofs it published) comes from the runner, never from the agent's arguments.

const short = (sha) => sha.slice(0, 7);

/**
 * What is missing, one sentence each; empty when the handoff passes. A fact that was not reported is missing, never assumed.
 *
 * @param {object} args
 * @param {{ checks: string[], proofs: { ui?: "screenshots" }, ci: boolean }} args.project
 * @param {{ head: string, checks?: { command: string, sha: string, exitCode: number }[], openItems?: string[], proofs?: { kind: string, sha: string, id: string }[] }} args.run - what the runner observed.
 * @param {{ head: string | null, pull: null | { draft: boolean, changesRequested: boolean, unresolvedThreads: number, checks: { name: string, state: "success" | "failure" | "pending" }[], required: string[], changesWorkflows: boolean, head: string } }} args.facts - what GitHub says (`github.mjs`).
 * @param {Set<string>} [args.published] - the ids of the run's proofs that exist.
 * @returns {string[]}
 */
export function missingProof({ project, run, facts, published = new Set(), reviewAnswered = false }) {
  const missing = [];
  const { head, pull } = facts;
  if (!head) return ["The branch is not on GitHub: push it."];
  if (head !== run.head) missing.push(`GitHub has ${short(head)} on the branch and the run is at ${short(run.head ?? "nothing")}: push the last commit, or take the one that was pushed.`);
  if (!pull) missing.push("There is no open pull request from the branch to the project's base branch: open one.");
  else {
    if (pull.head !== head) missing.push("The pull request does not show the branch's last commit yet: try again in a moment.");
    if (pull.draft) missing.push("The pull request is a draft: mark it ready.");
    // A round made for that review cannot take it back: the delivery then asks before it merges.
    if (pull.changesRequested && !reviewAnswered) missing.push("A review asks for changes: make them and ask for the review again.");
    if (pull.unresolvedThreads > 0) missing.push(`${pull.unresolvedThreads} review thread(s) are not resolved: answer and resolve them.`);
    const named = (state) => pull.checks.filter((check) => check.state === state).map((check) => check.name);
    const failed = named("failure");
    const pending = named("pending");
    if (failed.length) missing.push(`Checks failed on the last commit: ${failed.join(", ")}.`);
    if (pending.length) missing.push(`Checks are still running on the last commit: ${pending.join(", ")}. Hand off again when they are done.`);
    if (project.ci && pull.checks.length === 0) missing.push("No check has reported on the last commit yet.");
    const unreported = pull.required.filter((name) => !pull.checks.some((check) => check.name === name));
    if (unreported.length) missing.push(`Checks the base branch requires have not reported on the last commit: ${unreported.join(", ")}.`);
  }
  for (const command of project.checks) {
    const result = run.checks?.find((check) => check.command === command && check.sha === head);
    if (!result) missing.push(`The project's check \`${command}\` has not run on the last commit.`);
    else if (result.exitCode !== 0) missing.push(`The project's check \`${command}\` failed with exit ${result.exitCode}.`);
  }
  if (project.proofs.ui && !run.proofs?.some((proof) => proof.kind === "ui" && proof.sha === head && published.has(proof.id))) {
    missing.push("The project asks for screenshots of the last commit, published as an artifact.");
  }
  if (!run.openItems) missing.push("The run's plan was not reported.");
  else if (run.openItems.length) missing.push(`The plan still has open items: ${run.openItems.join("; ")}.`);
  return missing;
}

/**
 * @param {{ github: (project: object) => { facts: (repo: string, branch: string, base: string) => Promise<object> }, artifactExists?: (id: string) => Promise<boolean> }} deps
 *   with no `artifactExists`, a project that asks for proofs passes none.
 */
export function createHandoffGate({ github, artifactExists = async () => false }) {
  return {
    /** @returns {Promise<{ ok: boolean, missing: string[], pull: object | null }>} */
    async check({ project, repo, branch, run, reviewAnswered }) {
      const { repo: name, branch: base } = repo;
      const facts = await github(project).facts(name, branch, base);
      const published = new Set();
      for (const { id } of project.proofs.ui ? (run.proofs ?? []) : []) if (await artifactExists(id)) published.add(id);
      const missing = missingProof({ project, run, facts, published, reviewAnswered });
      return { ok: missing.length === 0, missing, pull: facts.pull };
    },
  };
}
