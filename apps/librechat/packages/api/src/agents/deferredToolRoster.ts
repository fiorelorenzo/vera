/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What an agent is told about the tools behind `tool_search`. The SDK keeps a deferred tool's schema out of the model's tool list until a
 * search finds it, and nothing else names it: the model sees `tool_search` itself and whatever its prompt or a skill says in shorthand ("the
 * workspace `run`"). A model that does not go and search for what it cannot see concludes the tool is not there: a subagent voice told its
 * parent it had no tool to run a script, while the workspace server it mounts runs one (LOR-1386). So the names go in the agent's
 * instructions, one line per server, and the primary agent and a subagent get the same text: both are built by `buildAgentInput`.
 *
 * The list is built from the registry as the agent was initialized, before a later turn marks anything discovered, and sorted, so the text
 * is the same on every request of one configuration and the prompt cache holds.
 */
import { Constants } from 'librechat-data-provider';
import { ToolSearchToolDefinition } from '@librechat/agents';
import type { LCToolRegistry } from '@librechat/agents';

/** The line for tools that belong to no MCP server (the host's own, deferred by the agent's tool options). */
const BUILT_IN = 'built in';

const delimiter = Constants.mcp_delimiter;

/**
 * The instructions block that names every tool the agent holds behind `tool_search`, or an empty string when it holds none.
 * @param registry the agent's tool registry, as `initializeAgent` left it
 */
export function describeDeferredTools(registry: LCToolRegistry | undefined): string {
  const byServer = new Map<string, string[]>();
  for (const [name, entry] of registry ?? []) {
    if (entry.defer_loading !== true || name === ToolSearchToolDefinition.name) {
      continue;
    }
    const server = name.includes(delimiter)
      ? (entry.serverName ?? name.split(delimiter).pop() ?? BUILT_IN)
      : BUILT_IN;
    const suffix = `${delimiter}${server}`;
    const tool =
      server !== BUILT_IN && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    byServer.set(server, [...(byServer.get(server) ?? []), tool]);
  }
  if (byServer.size === 0) {
    return '';
  }
  /** The default sort compares code units: the same order on every machine, whatever its locale. */
  const lines = [...byServer.keys()].sort().map((server) => {
    const tools = (byServer.get(server) ?? []).sort();
    return `- ${server}: ${tools.join(', ')}`;
  });
  return [
    '# Tools behind tool_search',
    '',
    `These tools are not in your tool list: a tool's schema is loaded only when you ask for it. Call \`tool_search\` with a tool's name, or a few words of what it does, and the tools it finds are callable on your next step. This is every one of them, a line per server (a tool's full name is \`<tool>${delimiter}<server>\`):`,
    '',
    ...lines,
    '',
    'A tool named here is yours. When a task or a skill needs one, search for it first and call it in the same turn: a tool missing from your tool list is never a reason to say it does not exist or to skip the step.',
  ].join('\n');
}
