import { createContentAggregator, GraphEvents } from '@librechat/agents';
import { Constants, ContentTypes } from 'librechat-data-provider';
import type {
  Agents,
  SubagentIdentity,
  TMessageContentParts,
  TSteerAppliedEvent,
} from 'librechat-data-provider';
import type { ContentAggregatorResult } from '@librechat/agents';
import type { SubagentActivityUpdateEvent } from './subagentActivity';
import type { ToolTimingAdapter } from './toolTiming';

/** A child's content aggregator, and who ran the child once an update said so. */
export type SubagentAggregator = ContentAggregatorResult & { subagentIdentity?: SubagentIdentity };
type AggregateInput = Parameters<SubagentAggregator['aggregateContent']>[0];

/** What a saved message holds of one `subagent` call's child: its steps, and who ran them. */
export interface PersistedSubagentContent {
  content: TMessageContentParts[];
  identity?: SubagentIdentity;
}

function isSubagentIdentity(value: unknown): value is SubagentIdentity {
  return (
    value != null &&
    typeof value === 'object' &&
    'subagentKind' in value &&
    (value.subagentKind === 'agent' || value.subagentKind === 'graph') &&
    'subagentAgentId' in value &&
    typeof value.subagentAgentId === 'string'
  );
}

/** The call id and saved child content of a `subagent` tool call part, if the part is one that has any. */
function savedSubagentCall(part: unknown): { id: string; saved: PersistedSubagentContent } | null {
  if (part == null || typeof part !== 'object') return null;
  if (!('type' in part) || part.type !== ContentTypes.TOOL_CALL) return null;
  if (!('tool_call' in part) || part.tool_call == null || typeof part.tool_call !== 'object') {
    return null;
  }
  const call = part.tool_call;
  if (!('name' in call) || call.name !== Constants.SUBAGENT) return null;
  if (!('id' in call) || typeof call.id !== 'string' || call.id === '') return null;
  if (!('subagent_content' in call) || !Array.isArray(call.subagent_content)) return null;
  if (call.subagent_content.length === 0) return null;
  const identity = 'subagentIdentity' in call ? call.subagentIdentity : undefined;
  return {
    id: call.id,
    saved: {
      content: call.subagent_content,
      ...(isSubagentIdentity(identity) && { identity }),
    },
  };
}

/** The child steps each `subagent` call of a saved message carries, by the call's id. */
export function collectPersistedSubagentContent(
  content: unknown,
): Map<string, PersistedSubagentContent> {
  const persisted = new Map<string, PersistedSubagentContent>();
  if (!Array.isArray(content)) return persisted;
  for (const part of content) {
    const call = savedSubagentCall(part);
    if (call != null) persisted.set(call.id, call.saved);
  }
  return persisted;
}

/**
 * A child's content aggregator that starts from the steps already saved for it, not empty.
 * A run resumed after an approval is a new client, so its aggregators would otherwise hold only
 * what the child does from then on. The SDK's aggregator reads seeded parts as already placed:
 * a tool call's later result lands on its own part by call id, and new steps go after them.
 */
export function createSeededSubagentAggregator(
  saved: PersistedSubagentContent,
): SubagentAggregator {
  const aggregator: SubagentAggregator = createContentAggregator();
  aggregator.contentParts.push(...saved.content);
  if (saved.identity != null) aggregator.subagentIdentity = saved.identity;
  return aggregator;
}

function subagentPhaseToGraphEvent(event: SubagentActivityUpdateEvent): GraphEvents | null {
  switch (event?.phase) {
    case 'run_step':
      // Tool-execute batch requests share this phase but are not run steps.
      return (event.data as Agents.RunStep | undefined)?.stepDetails
        ? GraphEvents.ON_RUN_STEP
        : null;
    case 'run_step_delta':
      return GraphEvents.ON_RUN_STEP_DELTA;
    case 'run_step_completed':
      return GraphEvents.ON_RUN_STEP_COMPLETED;
    case 'message_delta':
      return GraphEvents.ON_MESSAGE_DELTA;
    case 'reasoning_delta':
      return GraphEvents.ON_REASONING_DELTA;
    default:
      return null;
  }
}

/** Consume already-public child updates; host indices already include steering offsets. */
export function feedSubagentAggregator(
  aggregator: SubagentAggregator,
  event: SubagentActivityUpdateEvent,
  applyChildTiming: ToolTimingAdapter['child'],
): void {
  if (event.phase === 'steer_applied') {
    const data = event.data as TSteerAppliedEvent | undefined;
    if (
      data != null &&
      Number.isSafeInteger(data.index) &&
      data.index >= 0 &&
      data.part?.type === ContentTypes.STEER
    ) {
      // Seed, do not splice: the SDK observes this slot on its next allocation.
      aggregator.contentParts[data.index] = data.part;
    }
  }
  const graphEvent = subagentPhaseToGraphEvent(event);
  if (graphEvent) {
    aggregator.aggregateContent({ event: graphEvent, data: event.data as AggregateInput['data'] });
  }
  applyChildTiming(aggregator, event);
  if (!graphEvent) return;

  // Restore host routing metadata omitted by the SDK's public tool projection.
  const data = event.data as Agents.RunStep | undefined;
  const toolCalls =
    data?.stepDetails?.type === 'tool_calls' ? (data.stepDetails.tool_calls ?? []) : [];
  const stepIndex = aggregator.stepMap.get(data?.id ?? '')?.index;
  if (stepIndex == null || !Number.isInteger(stepIndex)) return;
  for (let index = 0; index < toolCalls.length; index++) {
    const source = toolCalls[index];
    const part = aggregator.contentParts[stepIndex + index];
    const target = part && 'tool_call' in part ? part.tool_call : undefined;
    if (
      target?.id === source?.id &&
      'mcpServerName' in source &&
      typeof source.mcpServerName === 'string'
    ) {
      target.mcpServerName = source.mcpServerName;
    }
  }
}
