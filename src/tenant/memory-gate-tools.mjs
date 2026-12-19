// The tool the memory gate adds to every memory mount (`src/services/memory-gate/gate-tools.mjs`) reaches a voice whose `keep` list for that mount names the tool it goes with,
// without the tenant file naming it: a tenant file lives apart from the product (`docs/tenants.md`), and a voice that reads the memory is told by a recall to ask the person and
// then to answer, so the tool that answers must be there for every voice that recalls.
//
// It is mounted, never eager: a voice reaches it through `tool_search` (the eager list is the tenant's, `docs/servers/hindsight.md`, "Tools a voice gets"), so the ceiling is not
// touched. A mount with no `keep` list (a denylist) already gets every tool the server lists.

/** The gate's tool, and the Hindsight tool of the same mount whose holder gets it. */
export const MEMORY_GATE_TOOLS = Object.freeze([
  Object.freeze({ tool: "answer_memory_conflict", with: ["recall"] }),
]);

/**
 * `keep` (a list of `<tool>_mcp_<server>` keys) with the gate's tool added for the tools it already holds. Returns `keep` itself when it is undefined (no allowlist) or the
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
