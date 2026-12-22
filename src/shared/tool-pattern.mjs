// The tool-name pattern grammar `tenant.yaml` shares with LibreChat's `toolApproval` lists
// (`writeTools`, `readTools`, `approval.ask`/`.deny`): the SDK's own `globToRegex`
// (`@librechat/agents`, `createToolPolicyHook.ts`). `*` is `.*`, every other regex
// metacharacter is escaped, and the match is anchored. A pattern here is a bare tool name; the
// renderer appends `_mcp_<server>` itself, so callers match against the server's own tool names.
//
// A rule that ASKS or REFUSES (`approval.ask`, `approval.deny`, `writeTools`, the tool of an `askCalls` rule) also matches the same words
// written another way, so `delete_*` still covers `DeleteIssue` when a connector's maker renames its tools. A rule that GRANTS
// (`readTools`, `readCalls`) matches only as written. The head does the same (`apps/librechat/packages/api/src/agents/hitl/toolWords.ts`);
// `tool-words.cases.json` holds the two to one answer.

/** @param {string} pattern */
export function toolPatternToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*/g, ".*") + "$");
}

/** The words of a tool name or pattern, lower case and joined with `_`: `DeleteIssue`, `delete-issue` and `delete_issue` are all `delete_issue`. `*` is kept. */
export function toolWords(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9*]+/)
    .filter(Boolean)
    .join("_");
}

/** Whether a rule that asks or refuses covers a tool: as written, or by the same words. */
export function matchesAsking(pattern, name) {
  return toolPatternToRegex(pattern).test(name) || toolPatternToRegex(toolWords(pattern)).test(toolWords(name));
}

/** The mounted tools that are one of `named` written another way (`list_issues`, `ListIssues`) and are not in `held` already. */
export function respelled(named, mounted, held) {
  const words = new Set(named.map(toolWords));
  return mounted.filter((tool) => !held.includes(tool) && words.has(toolWords(tool)));
}

/**
 * Tools of one server that the tenant file classifies neither as a read nor as a gated write
 * (`readTools`, `writeTools`, `approval.ask`, `approval.deny`; the last two gate a tool by
 * name just as `writeTools` does).
 *
 * `readOnlyHint` is reported but never counts as a classification: it is a claim by the server,
 * and this repo's rule is that a read is declared in the tenant file, by someone.
 *
 * A tool with `readCalls` rules is classified: its reads are listed, and the rest of its calls ask. So is a tool with `askCalls`
 * rules: its asks are listed, and the rest of its calls run free.
 *
 * @param {{ readTools: string[], readCalls?: { tool: string }[], askCalls?: { tool: string }[], writeTools: string[], approval: { ask: string[], deny: string[] } }} server
 * @param {{ name: string, annotations?: { readOnlyHint?: boolean } }[]} tools
 * @returns {{ name: string, readOnlyHint: boolean }[]}
 */
export function unclassifiedTools(server, tools) {
  const reads = [...server.readTools, ...(server.readCalls ?? []).map((rule) => rule.tool)].map(toolPatternToRegex);
  const asks = [...(server.askCalls ?? []).map((rule) => rule.tool), ...server.writeTools, ...server.approval.ask, ...server.approval.deny];
  return tools
    .filter((tool) => !reads.some((regex) => regex.test(tool.name)) && !asks.some((pattern) => matchesAsking(pattern, tool.name)))
    .map((tool) => ({ name: tool.name, readOnlyHint: tool.annotations?.readOnlyHint === true }));
}
