import type { SubagentIdentity, SubagentUpdateEvent } from 'librechat-data-provider';
import { askingSubagentName, captureSubagentIdentity } from './subagentIdentity';

const event = (overrides: Partial<SubagentUpdateEvent> = {}): SubagentUpdateEvent => ({
  runId: 'parent',
  subagentRunId: 'child',
  subagentType: 'agent-1',
  subagentKind: 'agent',
  subagentAgentId: 'agent-1',
  phase: 'start',
  timestamp: '',
  ...overrides,
});

describe('captureSubagentIdentity', () => {
  it('captures execution identity and retains it across frames with missing metadata', () => {
    const target: { subagentIdentity?: SubagentIdentity } = {};
    captureSubagentIdentity(target, event());
    const identity = target.subagentIdentity;
    expect(identity).toEqual({ subagentKind: 'agent', subagentAgentId: 'agent-1' });
    captureSubagentIdentity(target, event({ phase: 'stop', subagentKind: undefined }));
    captureSubagentIdentity(target, event());
    expect(target.subagentIdentity).toBe(identity);
  });
  it('keeps graph kind and execution subject separate from a colliding type/member ID', () => {
    const target: { subagentIdentity?: SubagentIdentity } = {};
    captureSubagentIdentity(
      target,
      event({ subagentKind: 'graph', subagentAgentId: 'graph:agent-1', memberAgentId: 'agent-1' }),
    );
    expect(target.subagentIdentity).toEqual({
      subagentKind: 'graph',
      subagentAgentId: 'graph:agent-1',
    });
  });
  it('does not invent identity from incomplete legacy events', () => {
    const target: { subagentIdentity?: SubagentIdentity } = {};
    captureSubagentIdentity(target, event({ subagentKind: undefined }));
    captureSubagentIdentity(target, event({ subagentAgentId: '' }));
    expect(target.subagentIdentity).toBeUndefined();
  });
});

describe('who asked', () => {
  const aggregators = new Map([
    [
      'toolu_parent',
      {
        contentParts: [undefined, { tool_call: { id: 'toolu_child_ask' } }],
        subagentIdentity: { subagentKind: 'agent' as const, subagentAgentId: 'agent_homes' },
      },
    ],
  ]);
  const agents = [{ id: 'agent_homes', name: 'Homes' }];

  it('is the subagent that made the call', () => {
    expect(askingSubagentName(aggregators, 'toolu_child_ask', agents)).toBe('Homes');
  });

  it('is the one still waiting, when a provider used the same call id before', () => {
    type Aggregator = NonNullable<ReturnType<Parameters<typeof askingSubagentName>[0]['get']>>;
    const reused = new Map<string, Aggregator>(aggregators);
    reused.set('toolu_earlier', {
      contentParts: [{ tool_call: { id: 'toolu_child_ask', output: 'answered' } }],
      subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_other' },
    });
    expect(askingSubagentName(reused, 'toolu_child_ask', agents)).toBe('Homes');
  });

  it('is nobody when the call is the parent’s own', () => {
    expect(askingSubagentName(aggregators, 'toolu_own', agents)).toBeUndefined();
  });
});
