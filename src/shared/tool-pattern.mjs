// The tool-name pattern grammar `tenant.yaml` shares with LibreChat's `toolApproval` lists
// (`writeTools`, `readTools`, `approval.ask`/`.deny`): the SDK's own `globToRegex`
// (`@librechat/agents`, `createToolPolicyHook.ts`). `*` is `.*`, every other regex
// metacharacter is escaped, and the match is anchored. A pattern here is a bare tool name; the
// renderer appends `_mcp_<server>` itself, so callers match against the server's own tool names.

/** @param {string} pattern */
export function toolPatternToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*/g, ".*") + "$");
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
  const regexes = [...server.readTools, ...(server.readCalls ?? []).map((rule) => rule.tool), ...(server.askCalls ?? []).map((rule) => rule.tool), ...server.writeTools, ...server.approval.ask, ...server.approval.deny].map(toolPatternToRegex);
  return tools
    .filter((tool) => !regexes.some((regex) => regex.test(tool.name)))
    .map((tool) => ({ name: tool.name, readOnlyHint: tool.annotations?.readOnlyHint === true }));
}
