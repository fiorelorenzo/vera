// The two tools the memory gate adds to every memory mount (`src/services/memory-gate/gate-tools.mjs`) reach a voice whose `keep` list for that mount names the tool they go with,
// without the tenant file naming them: a tenant file lives apart from the product (`docs/self-host/tenants.md`), and a voice that reads the memory is told by a recall to ask the person and
// then to answer, so the tool that answers must be there for every voice that recalls, and the one that corrects for every voice that retains.
//
// They are mounted, never eager: a voice reaches them through `tool_search` (the eager list is the tenant's, `docs/develop/servers/hindsight.md`, "Tools a voice gets"), so the ceiling is not
// touched. A mount with no `keep` list (a denylist) already gets every tool the server lists.

/** The gate's tool, and the Hindsight tool of the same mount whose holder gets it. */
export const MEMORY_GATE_TOOLS = Object.freeze([
  Object.freeze({ tool: "answer_memory_conflict", with: ["recall"] }),
  Object.freeze({ tool: "correct_memory", with: ["retain"] }),
]);

/**
 * `keep` (a list of `<tool>_mcp_<server>` keys) with the gate's tools added for the tools it already holds. Returns `keep` itself when it is undefined (no allowlist) or the
 * server is not a memory server.
 *
 * @param {string[]|undefined} keep
 * @param {{ name: string, memory?: string }} server
 * @returns {string[]|undefined}
 */
export function withGateTools(keep, server) {
  if (!keep || !server.memory) return keep;
  const keyOf = (tool) => `${tool}_mcp_${server.name}`;
  const extra = MEMORY_GATE_TOOLS.filter((entry) => entry.with.some((tool) => keep.includes(keyOf(tool))) && !keep.includes(keyOf(entry.tool))).map((entry) => keyOf(entry.tool));
  return extra.length === 0 ? keep : [...keep, ...extra];
}
