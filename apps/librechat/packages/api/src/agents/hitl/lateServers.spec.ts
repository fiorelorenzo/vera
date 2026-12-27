import { lateServerAsk, noteLateServers } from './lateServers';
import { buildHITLRunWiring } from './runtime';

/** What the run's hooks decide for a tool call, folded as the SDK folds them. */
async function decision(known: object, toolName: string) {
  const wiring = buildHITLRunWiring(
    { enabled: true, mode: 'bypass' },
    { appConfig: { mcpConfig: known } as never },
  );
  const matchers = wiring?.hooks.getMatchers('PreToolUse') ?? [];
  const answers = await Promise.all(
    matchers
      .flatMap((matcher) => matcher.hooks)
      .map((hook) =>
        hook(
          { hook_event_name: 'PreToolUse', toolName, toolInput: {}, toolUseId: 'call' } as never,
          new AbortController().signal,
        ),
      ),
  );
  const decisions = answers.map((answer) => (answer as { decision?: string }).decision);
  return ['deny', 'ask', 'allow'].find((each) => decisions.includes(each));
}

describe('a connector added while a turn runs', () => {
  it('asks in a turn that started before it, and not in one that knows it', async () => {
    const before = { calendar: {} };
    await expect(decision(before, 'write_mcp_notes')).resolves.toBe('allow');
    noteLateServers(['notes']);
    await expect(decision(before, 'write_mcp_notes')).resolves.toBe('ask');
    await expect(decision(before, 'read_mcp_calendar')).resolves.toBe('allow');
    await expect(decision({ ...before, notes: {} }, 'write_mcp_notes')).resolves.toBe('allow');
    /* A person's own server was never an operator's, so nothing changes for it. */
    await expect(decision(before, 'write_mcp_mine')).resolves.toBe('allow');
    expect(lateServerAsk(undefined)('write_mcp_notes')).toMatchObject({ decision: 'ask' });
  });
});
