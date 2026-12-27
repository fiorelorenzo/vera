/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a voice holds from the first step of a run another voice delegated to it (LOR-1620). A tool behind `tool_search` that a skill
 * names is loaded by the `skill` call's answer (`discoveryRestore.ts`), which is too late for a subagent: its model sends the searches
 * in the same step as the `skill` call, before it has read that answer, and the tool every run calls first (the memory's `recall`) is
 * named by no skill. So a server says which of its tools a delegated run holds at once (`loadedWhenDelegated`), and they are not behind
 * `tool_search` for that run. The agent the person talks to is left as its own configuration has it.
 */
import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { LCToolRegistry, LCTool } from '@librechat/agents';

type DelegatedServers = Record<string, { loadedWhenDelegated?: string[] } | undefined>;

/**
 * Stops deferring, for one delegated run, the tools its servers name. `registry` and `definitions` are the child's own copies: a
 * definition that is its registry's entry changes with it, and any other is replaced.
 */
export function loadForDelegation(
  registry: LCToolRegistry,
  definitions: LCTool[],
  servers: DelegatedServers | null | undefined,
): LCTool[] {
  const loaded = new Set<string>();
  for (const [server, config] of Object.entries(servers ?? {})) {
    for (const tool of config?.loadedWhenDelegated ?? []) {
      const key = `${tool}${Constants.mcp_delimiter}${normalizeServerName(server)}`;
      const entry = registry.get(key);
      if (entry?.defer_loading === true) {
        entry.defer_loading = false;
        loaded.add(key);
      }
    }
  }
  return loaded.size === 0
    ? definitions
    : definitions.map((definition) =>
        loaded.has(definition.name) && definition.defer_loading === true
          ? { ...definition, defer_loading: false }
          : definition,
      );
}
