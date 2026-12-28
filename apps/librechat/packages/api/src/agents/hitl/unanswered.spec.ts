import { executeHooks } from '@librechat/agents';
import { createUnansweredCallHook } from './unanswered';
import { buildHITLRunWiring } from './runtime';

const sentence = 'Company Mail does not answer now: this tool cannot be used in this run.';

it('denies a call of a tool that does not answer, where the policy would have asked', async () => {
  const unanswered = new Map([['send_mcp_mail', sentence]]);
  const wiring = buildHITLRunWiring(
    { enabled: true, mode: 'default', ask: ['send_mcp_mail', 'send_mcp_docs'] },
    {},
    [],
    [createUnansweredCallHook(unanswered)],
  );
  const decide = (toolName: string) =>
    executeHooks({
      registry: wiring!.hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        toolName,
        toolInput: {},
        toolUseId: 'call',
      },
      matchQuery: toolName,
    });

  await expect(decide('send_mcp_mail')).resolves.toMatchObject({
    decision: 'deny',
    reason: sentence,
  });
  await expect(decide('send_mcp_docs')).resolves.toMatchObject({ decision: 'ask' });
});
