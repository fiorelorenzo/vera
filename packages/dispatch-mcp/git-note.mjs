// LOR-641: in an agent's own container (the compose install) the repository's git configuration is read-only to the agent, so the commands that would write it
// fail with a message that reads like a mistake of the agent's. The prompts carry this sentence there, and nowhere else.
import { agentContainerFromEnv } from "@assistant/harness-local/agent-container.mjs";

/** @returns {string} the sentence for the worker prompts' `{{GIT_REMOTE}}`: empty when the agent is not in a container of its own. `branch` is the run's. */
export function gitRemoteNote(env, branch) {
  if (!agentContainerFromEnv(env, "tenant")) return "";
  return "\n   This checkout's git configuration is read-only: push with `git push origin HEAD` (never `-u`, `--set-upstream`, `git remote add` or `git config`), so nothing has to be recorded in it.";
}

/**
 * LOR-813: how the agent opens its pull request, for the worker prompts' `{{OPEN_PR}}` (`{{OWNER}}` is filled in after). On a repository the installation's GitHub App covers (the run has a
 * `github` on its record) it is the `open_pull_request` tool of its own channel, which opens it as the person with their own GitHub account, and `gh pr create` is refused; anywhere
 * else (a repository put on the box by hand, with the box's own `gh`) the tool is not listed and the agent opens it as it always did.
 * @param {{ covered: boolean, readOnly?: boolean, branch: string }} run
 */
export function openPullRequestStep({ covered, readOnly = false, branch }) {
  if (readOnly) {
    return "This repository is read only for you: it is public, but the installation's GitHub app is not installed on it, so you hold no GitHub token and cannot push or open a pull request. Do not try (`git push`, `gh pr create` and the `open_pull_request` tool all answer with that sentence). Make your change in this worktree, commit it, and say in your final message what you changed and that it is left as a diff for {{OWNER}} to push once the app is installed.";
  }
  if (covered) {
    return "Push your branch with `git push origin HEAD`, then call the `open_pull_request` tool of the `assistant` MCP server mounted in this session (`title`; `body`, `draft` and `base` if you need them). It opens the PR on this assignment's own repository and branch, which you cannot change, as {{OWNER}} with their own GitHub account, so it carries their name. `gh pr create` is refused here: do not try it. If the tool answers with a sentence instead of a link, that is GitHub's reason in words you can act on.";
  }
  return `Push your branch (\`git push origin HEAD\`) and open the PR with \`gh pr create --head ${branch}\`.`;
}
