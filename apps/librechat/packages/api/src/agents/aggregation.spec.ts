import { createContentAggregator } from '@librechat/agents';
import { Constants } from 'librechat-data-provider';
import type {
  SubagentUpdateEvent as ChildUpdate,
  TMessageContentParts,
} from 'librechat-data-provider';
import type { SubagentAggregator } from './aggregation';
import type { SubagentActivityUpdateEvent } from './subagentActivity';
import {
  collectPersistedSubagentContent,
  createSeededSubagentAggregator,
  feedSubagentAggregator,
} from './aggregation';
import { captureSubagentIdentity } from './subagentIdentity';
import { createToolTimingAdapter } from './toolTiming';

const PARENT_CALL = 'call_parent';
const IDENTITY = { subagentKind: 'agent', subagentAgentId: 'agent_worker' } as const;

/** An update as the handler gets it: the host's activity event, whose identity the child's updates also carry. */
type SubagentUpdateEvent = ChildUpdate & SubagentActivityUpdateEvent;
type Phase = 'run_step' | 'message_delta' | 'run_step_completed';

const update = (phase: Phase, data: unknown): SubagentUpdateEvent => ({
  runId: 'run_parent',
  subagentRunId: 'run_child',
  subagentType: 'agent_worker',
  ...IDENTITY,
  parentToolCallId: PARENT_CALL,
  phase,
  data,
  timestamp: '2026-12-15T17:44:51.000Z',
});

const textStep = (id: string, index: number, text: string): SubagentUpdateEvent[] => [
  update('run_step', { id, index, stepDetails: { type: 'message_creation' } }),
  update('message_delta', { id, delta: { content: [{ type: 'text', text }] } }),
];

/** The SDK's events for one tool call: its step opening, then its result. */
const toolStep = (stepId: string, index: number, callId: string): SubagentUpdateEvent[] => [
  update('run_step', {
    id: stepId,
    index,
    stepDetails: {
      type: 'tool_calls',
      tool_calls: [{ id: callId, name: 'read_item', args: { key: callId } }],
    },
  }),
];

/** A result is addressed to the step it was announced under, even when that was before a pause. */
const toolResult = (stepId: string, callId: string): SubagentUpdateEvent =>
  update('run_step_completed', {
    result: {
      id: stepId,
      index: 0,
      type: 'tool_call',
      tool_call: { id: callId, name: 'read_item', args: { key: callId }, output: `got:${callId}` },
    },
  });

/** An empty message step between two tool steps: it opens a step, and no part ever comes of it. */
const quietStep = (id: string, index: number): SubagentUpdateEvent =>
  update('run_step', { id, index, stepDetails: { type: 'message_creation' } });

/** What the ON_SUBAGENT_UPDATE handler does with each update of a child. */
const feed = (aggregator: SubagentAggregator, events: SubagentUpdateEvent[]): void => {
  const timing = createToolTimingAdapter({ emit: () => undefined });
  for (const event of events) {
    captureSubagentIdentity(aggregator, event);
    feedSubagentAggregator(aggregator, event, timing.child);
  }
};

/** What `AgentClient.finalizeSubagentContent` writes onto the parent's `subagent` call. */
const savedContent = (aggregator: SubagentAggregator): TMessageContentParts[] =>
  aggregator.contentParts.filter((part) => part != null) as TMessageContentParts[];

/** The response row a pause leaves behind: the parent's `subagent` call carrying the child's steps. */
const rowWith = (aggregator: SubagentAggregator): TMessageContentParts[] =>
  [
    {
      type: 'tool_call',
      tool_call: {
        id: PARENT_CALL,
        name: Constants.SUBAGENT,
        args: '{}',
        subagent_content: savedContent(aggregator),
        subagentIdentity: aggregator.subagentIdentity,
      },
    },
  ] as unknown as TMessageContentParts[];

const summary = (parts: TMessageContentParts[]): string[] =>
  parts.map((part) => {
    if (part.type === 'text') return `text:${part.text}`;
    if (part.type === 'tool_call' && 'output' in part.tool_call) {
      return `call:${part.tool_call.id}=${part.tool_call.output}`;
    }
    if (part.type === 'tool_call') return `call:${part.tool_call.id}`;
    return part.type;
  });

/** The first run of a child: two reads, then a call that waits for an approval. */
const beforeThePause = (): SubagentAggregator => {
  const aggregator: SubagentAggregator = createContentAggregator();
  feed(aggregator, [
    ...textStep('s0', 0, 'looking'),
    ...toolStep('s1', 1, 'read_1'),
    toolResult('s1', 'read_1'),
    quietStep('s2', 2),
    ...toolStep('s3', 3, 'read_2'),
    toolResult('s3', 'read_2'),
    quietStep('s4', 4),
    ...toolStep('s5', 5, 'gated_1'),
  ]);
  return aggregator;
};

describe('collectPersistedSubagentContent', () => {
  it('returns the child steps of each subagent call by its id, with who ran the child', () => {
    const steps = [{ type: 'text', text: 'hello' }];
    const content = [
      { type: 'text', text: 'parent text' },
      {
        type: 'tool_call',
        tool_call: {
          id: 'call_a',
          name: Constants.SUBAGENT,
          subagent_content: steps,
          subagentIdentity: IDENTITY,
        },
      },
      { type: 'tool_call', tool_call: { id: 'call_b', name: Constants.SUBAGENT } },
      {
        type: 'tool_call',
        tool_call: { id: 'call_c', name: 'read_item', subagent_content: steps },
      },
      {
        type: 'tool_call',
        tool_call: { id: 'call_d', name: Constants.SUBAGENT, subagent_content: [] },
      },
    ];

    const persisted = collectPersistedSubagentContent(content);

    expect([...persisted.keys()]).toEqual(['call_a']);
    expect(persisted.get('call_a')).toEqual({ content: steps, identity: IDENTITY });
  });

  it('is empty for a row that was never read or holds no content', () => {
    expect(collectPersistedSubagentContent(undefined).size).toBe(0);
    expect(collectPersistedSubagentContent(null).size).toBe(0);
    expect(collectPersistedSubagentContent([]).size).toBe(0);
  });
});

describe('a child resumed after an approval', () => {
  it('keeps every step from the first one: before the pause, the approved call, after the resume', () => {
    const paused = rowWith(beforeThePause());
    const saved = collectPersistedSubagentContent(paused).get(PARENT_CALL);
    expect(saved).toBeDefined();
    expect(summary(saved!.content)).toEqual([
      'text:looking',
      'call:read_1=got:read_1',
      'call:read_2=got:read_2',
      'call:gated_1',
    ]);

    const resumed = createSeededSubagentAggregator(saved!);
    feed(resumed, [
      toolResult('s5', 'gated_1'),
      ...textStep('s6', 6, 'after approve'),
      ...toolStep('s7', 7, 'read_3'),
      toolResult('s7', 'read_3'),
      quietStep('s8', 8),
      ...toolStep('s9', 9, 'read_4'),
      toolResult('s9', 'read_4'),
      ...textStep('s10', 10, 'Done.'),
    ]);

    expect(summary(savedContent(resumed))).toEqual([
      'text:looking',
      'call:read_1=got:read_1',
      'call:read_2=got:read_2',
      'call:gated_1=got:gated_1',
      'text:after approve',
      'call:read_3=got:read_3',
      'call:read_4=got:read_4',
      'text:Done.',
    ]);
    expect(resumed.subagentIdentity).toEqual(IDENTITY);
  });

  it('does not repeat a tool call the child announces again after the resume', () => {
    const saved = collectPersistedSubagentContent(rowWith(beforeThePause())).get(PARENT_CALL)!;

    const resumed = createSeededSubagentAggregator(saved);
    feed(resumed, [...toolStep('s5', 5, 'gated_1'), toolResult('s5', 'gated_1')]);

    const calls = savedContent(resumed).filter((part) => part.type === 'tool_call');
    expect(calls.map((part) => (part as { tool_call: { id: string } }).tool_call.id)).toEqual([
      'read_1',
      'read_2',
      'gated_1',
    ]);
    expect(summary(savedContent(resumed)).slice(-1)).toEqual(['call:gated_1=got:gated_1']);
  });

  it('keeps the whole transcript across a second pause and a second resume', () => {
    const first = collectPersistedSubagentContent(rowWith(beforeThePause())).get(PARENT_CALL)!;
    const secondRun = createSeededSubagentAggregator(first);
    feed(secondRun, [
      toolResult('s5', 'gated_1'),
      ...textStep('s6', 6, 'after approve'),
      ...toolStep('s7', 7, 'gated_2'),
    ]);

    const second = collectPersistedSubagentContent(rowWith(secondRun)).get(PARENT_CALL)!;
    const thirdRun = createSeededSubagentAggregator(second);
    feed(thirdRun, [
      toolResult('s7', 'gated_2'),
      ...toolStep('s8', 8, 'read_3'),
      toolResult('s8', 'read_3'),
    ]);

    expect(summary(savedContent(thirdRun))).toEqual([
      'text:looking',
      'call:read_1=got:read_1',
      'call:read_2=got:read_2',
      'call:gated_1=got:gated_1',
      'text:after approve',
      'call:gated_2=got:gated_2',
      'call:read_3=got:read_3',
    ]);
  });
});
