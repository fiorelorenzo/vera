// What a run's omp is told of how to ask (LOR-1120): omp's own settings for it, as the YAML block of the run's settings overlay (`worker-runner.mjs`, `withOmpGate`), plus the mode
// the supervisor hands omp as `--approval-mode` (`harnesses.mjs`). The block is omp's `tools.approval`, `bash.patterns` and `tools.restrictedFolders`:
//
//   tools.approval          `deny` for the tools whose work no tool call shows the guards (eval, browser, computer, debug): omp refuses them in every mode, `yolo` included, beside the
//                           guard hook's refusal and the settings that switch them off (`OMP_UNGATED_OFF`)
//   bash.patterns           the person's commands that always ask (`prompt`) and that never ask (`allow`), in that order: omp takes the first rule that matches
//   tools.restrictedFolders the person's folders that always ask, whatever the mode; relative ones resolve in the run's worktree, `~` is the agent's own home
//
// Values are written as JSON inside the YAML (a JSON text is a YAML flow value), so no command or folder a person typed can break out of its line.
import { bashPatterns } from "../core/approval.mjs";

/** The tools omp refuses in every mode: see the header. */
export const DENIED_TOOLS = Object.freeze(["eval", "browser", "computer", "debug"]);

/** What a research run is started with: nobody to ask, and nothing of a person's to apply (its scope is `guardResearchToolCall`'s, and a repository's commands are not part of it). */
export const RESEARCH_APPROVAL = Object.freeze({ mode: "yolo", ask: Object.freeze([]), allow: Object.freeze([]), restrictedFolders: Object.freeze([]) });

/**
 * What the gate extension sets as omp's runtime overrides (`pinApproval`, `omp-gate-extension.mjs`, LOR-1163): every setting that says how a call is approved, with the value this run's person chose, so that no repository file
 * (`.omp/config.yml`, `.omp/settings.json`) merges anything into it. The same values the overlay below writes, plus the ones the overlay never mentions and a repository could still set: `bash.allowCompoundCommands`
 * (off, omp's default) and `bash.allowedEnvVars` (none), which widen what an `allow` rule matches.
 * @param {{ mode: string, ask: readonly string[], allow: readonly string[], restrictedFolders: readonly string[] }} approval
 * @returns {Record<string, unknown>}
 */
export function approvalPin({ mode, ask, allow, restrictedFolders }) {
  return {
    "tools.approvalMode": mode,
    "tools.approval": Object.fromEntries(DENIED_TOOLS.map((tool) => [tool, "deny"])),
    "tools.restrictedFolders": [...restrictedFolders],
    "bash.patterns": bashPatterns({ ask, allow }),
    "bash.allowCompoundCommands": false,
    "bash.allowedEnvVars": [],
  };
}

/**
 * The block of omp settings for `approval` (`{ ask, allow, restrictedFolders }`, `packages/core/approval.mjs`), ending in a newline.
 * @param {{ ask: readonly string[], allow: readonly string[], restrictedFolders: readonly string[] }} approval
 */
export function approvalOverlay({ ask, allow, restrictedFolders }) {
  const denied = Object.fromEntries(DENIED_TOOLS.map((tool) => [tool, "deny"]));
  const patterns = bashPatterns({ ask, allow });
  const lines = ["tools:", `  approval: ${JSON.stringify(denied)}`];
  if (restrictedFolders.length > 0) lines.push(`  restrictedFolders: ${JSON.stringify(restrictedFolders)}`);
  if (patterns.length > 0) lines.push("bash:", `  patterns: ${JSON.stringify(patterns)}`);
  return `${lines.join("\n")}\n`;
}
