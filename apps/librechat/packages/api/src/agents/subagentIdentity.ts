import type { SubagentIdentity, SubagentUpdateEvent } from 'librechat-data-provider';

/** Retain execution identity beside the existing bounded child-content buffer. */
export function captureSubagentIdentity(
  target: { subagentIdentity?: SubagentIdentity },
  event: SubagentUpdateEvent,
): void {
  if (event.subagentKind !== 'agent' && event.subagentKind !== 'graph') return;
  if (!event.subagentAgentId) return;
  if (
    target.subagentIdentity?.subagentKind === event.subagentKind &&
    target.subagentIdentity.subagentAgentId === event.subagentAgentId
  )
    return;
  target.subagentIdentity = {
    subagentKind: event.subagentKind,
    subagentAgentId: event.subagentAgentId,
  };
}

/**
 * The name of the subagent whose call raised an ask, for the question drawn in the parent's thread; undefined when the parent
 * asked. A child's tool call is in no part of the thread, only in the aggregator of its `subagent` call.
 */
export function askingSubagentName(
  aggregators: ReadonlyMap<
    string,
    {
      contentParts: ReadonlyArray<{ tool_call?: { id?: string } } | undefined>;
      subagentIdentity?: SubagentIdentity;
    }
  >,
  toolCallId: string | undefined,
  agents: ReadonlyArray<{ id?: string; name?: string | null }>,
): string | undefined {
  if (!toolCallId) {
    return undefined;
  }
  for (const { contentParts, subagentIdentity } of aggregators.values()) {
    if (subagentIdentity && contentParts.some((part) => part?.tool_call?.id === toolCallId)) {
      const agent = agents.find((candidate) => candidate.id === subagentIdentity.subagentAgentId);
      return agent?.name || undefined;
    }
  }
  return undefined;
}
