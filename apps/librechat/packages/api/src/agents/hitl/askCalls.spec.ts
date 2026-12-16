import { executeHooks } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { isToolAllowAlwaysEligible } from './allow';
import { buildHITLRunWiring } from './runtime';
import {
  healToolApprovalPolicy,
  isToolApprovalPauseCapable,
  resolveToolApprovalPolicy,
} from './policy';
import {
  askCallRules,
  createAskCallsHook,
  isAskCall,
  readCallProblems,
  withCallRuleAllows,
} from './readCalls';

const CALL = 'CallWixSiteAPI_mcp_wix';
const EXECUTE = 'ExecuteWixAPI_mcp_wix';
const API = 'https://www\\.wixapis\\.com';
const CODE_PATTERN =
  '^[\\s\\S]*\\b([dD][eE][lL][eE][tT][eE]|[rR][eE][mM][oO][vV][eE]|[tT][rR][uU][nN][cC][aA][tT][eE]|bulk[rR]emove|bulk[dD]elete)\\b[\\s\\S]*$';

/** What `veractl render` writes for an open Wix connector (no `gateUnclassified`) with an `askCalls` list. */
const policy: TToolApprovalPolicy = {
  enabled: true,
  mode: 'bypass',
  askCalls: [
    { tool: CALL, when: [{ argument: 'method', oneOf: ['DELETE'] }] },
    {
      tool: CALL,
      when: [
        { argument: 'method', oneOf: ['POST'] },
        { argument: 'url', pattern: `^${API}/[^?#]*/(remove|bulk/items/remove|delete|truncate)$` },
      ],
    },
    { tool: EXECUTE, when: [{ argument: 'code', pattern: CODE_PATTERN }] },
  ],
};

async function decide(
  toolInput: unknown,
  toolName = CALL,
  wired: TToolApprovalPolicy = policy,
  executingAgentId?: string,
) {
  const wiring = buildHITLRunWiring(resolveToolApprovalPolicy({ endpoint: wired }));
  return executeHooks({
    registry: wiring!.hooks,
    matchQuery: toolName,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'ask-calls',
      toolName,
      toolInput: toolInput as Record<string, unknown>,
      toolUseId: 'call-1',
      ...(executingAgentId != null ? { executingAgentId } : {}),
    },
  });
}

describe('askCalls: a tool that runs free except for some calls', () => {
  test.each([
    ['a GET', { method: 'GET', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    ['an insert POST', { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items' }],
    ['a PUT', { method: 'PUT', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    ['a query POST', { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items/query' }],
    [
      'a POST whose path only mentions remove',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items/remove-me/abc' },
    ],
  ])('%s runs without a card', async (_name, args) => {
    expect((await decide(args)).decision).not.toBe('ask');
  });

  test.each([
    ['a DELETE', { method: 'DELETE', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    ['a remove POST', { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items/remove' }],
    [
      'a bulk remove POST',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/bulk/items/remove' },
    ],
    ['a delete POST', { method: 'POST', url: 'https://www.wixapis.com/stores/v1/products/delete' }],
    [
      'a truncate POST',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/collections/c/truncate' },
    ],
  ])('%s asks, and says why', async (_name, args) => {
    const result = await decide(args);
    expect(result.decision).toBe('ask');
    expect(result.reason).toContain(CALL);
    expect(result.reason).toContain('cannot be taken back');
  });

  test('a rule over code asks when the code names a delete, in any case and not as part of a longer word', async () => {
    expect((await decide({ code: 'await items.query().find()' }, EXECUTE)).decision).not.toBe(
      'ask',
    );
    expect((await decide({ code: 'const deleted = true;' }, EXECUTE)).decision).not.toBe('ask');
    for (const code of [
      'await wixData.remove("Items", id)',
      'await wixData.REMOVE("Items", id)',
      'fetch(url, { method: "DELETE" })',
      'await col.truncate()\n// done',
      'x\nitems.Delete(id)',
      'await wixData.bulkRemove("Items", ids)',
    ]) {
      expect((await decide({ code }, EXECUTE)).decision).toBe('ask');
    }
  });

  test.each([
    ['no arguments at all', null],
    ['arguments that are not an object', 'DELETE https://www.wixapis.com/x'],
    ['an array', [{ method: 'DELETE' }]],
    ['no method and no url', {}],
    ['a method that is not a text', { method: ['GET'] }],
    ['a url longer than a rule reads', { method: 'POST', url: `https://x/${'a'.repeat(5000)}` }],
  ])('a call that cannot be read (%s) asks', async (_name, args) => {
    expect((await decide(args)).decision).toBe('ask');
  });

  test('a call that a rule shows is not a match runs even when another argument is unreadable', async () => {
    expect((await decide({ method: 'GET', url: 42 })).decision).not.toBe('ask');
  });

  test('code longer than a rule reads asks, since a delete could sit past the cap', async () => {
    const code = `${'a'.repeat(5000)} remove(x)`;
    expect((await decide({ code }, EXECUTE)).decision).toBe('ask');
  });

  test('a rule whose pattern is not honoured counts as met, so the call asks', async () => {
    const evil: TToolApprovalPolicy = {
      ...policy,
      askCalls: [{ tool: CALL, when: [{ argument: 'url', pattern: '^(a+)+$' }] }],
    };
    expect(isAskCall(evil.askCalls!, { url: 'https://www.wixapis.com/x' })).toBe(true);
    const started = Date.now();
    expect((await decide({ url: `${'a'.repeat(29)}!` }, CALL, evil)).decision).toBe('ask');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(readCallProblems(evil)).toHaveLength(1);
  });

  test('another tool of the server is untouched, and a call the static policy asks about still asks', async () => {
    expect((await decide({ method: 'DELETE' }, 'other_mcp_wix')).decision).not.toBe('ask');
    const asked: TToolApprovalPolicy = { ...policy, ask: [CALL] };
    expect((await decide({ method: 'GET' }, CALL, asked)).decision).toBe('ask');
  });

  test('a subagent calls the tool through the same registry, and asks the same', async () => {
    expect((await decide({ method: 'DELETE' }, CALL, policy, 'subagent-1')).decision).toBe('ask');
    expect(
      (
        await decide(
          { method: 'GET', url: 'https://www.wixapis.com/x' },
          CALL,
          policy,
          'subagent-1',
        )
      ).decision,
    ).not.toBe('ask');
  });

  test('a rule written for one spelling of a tool reaches the other', async () => {
    const alias = 'CallWixSiteAPI_mcp_wix-site';
    const healed = healToolApprovalPolicy(resolveToolApprovalPolicy({ endpoint: policy }), [
      { name: CALL, aliasName: alias },
    ])!;
    expect(askCallRules(healed, alias)).toHaveLength(2);
    expect((await decide({ method: 'DELETE' }, alias, healed)).decision).toBe('ask');
    expect((await decide({ method: 'GET' }, alias, healed)).decision).not.toBe('ask');
  });

  test('a check that throws asks, instead of running the call', async () => {
    const broken = {
      ...policy,
      askCalls: [{ tool: CALL, when: null }],
    } as unknown as TToolApprovalPolicy;
    const signal = new AbortController().signal;
    expect(
      await createAskCallsHook(() => broken)(
        { toolName: CALL, toolInput: { method: 'GET' } } as never,
        signal,
      ),
    ).toMatchObject({ decision: 'ask' });
    expect(
      await createAskCallsHook(() => broken)(
        { toolName: 'other_mcp_wix', toolInput: {} } as never,
        signal,
      ),
    ).toEqual({});
    expect(
      await createAskCallsHook(() => {
        throw new Error('policy gone');
      })({ toolName: CALL, toolInput: {} } as never, signal),
    ).toMatchObject({ decision: 'ask' });
  });

  test('a guarded tool whose rules are gone from the policy asks, and an unguarded one does not', async () => {
    const signal = new AbortController().signal;
    const lost = createAskCallsHook(() => undefined, [CALL]);
    expect(
      await lost({ toolName: CALL, toolInput: { method: 'GET' } } as never, signal),
    ).toMatchObject({
      decision: 'ask',
    });
    expect(await lost({ toolName: 'tool_search', toolInput: {} } as never, signal)).toEqual({});
  });

  test('a policy with no askCalls registers no extra hook', () => {
    const wiring = buildHITLRunWiring({ enabled: true, mode: 'bypass' });
    expect(wiring?.hooks.getMatchers('PreToolUse')).toHaveLength(1);
    expect(buildHITLRunWiring({ ...policy })?.hooks.getMatchers('PreToolUse')).toHaveLength(2);
  });

  test('the tool is allowed by name from the rules, cannot be remembered, and the policy can pause for it', () => {
    const gated: TToolApprovalPolicy = {
      enabled: true,
      mode: 'default',
      allow: ['tool_search'],
      askCalls: policy.askCalls,
    };
    expect(withCallRuleAllows(gated)?.allow).toEqual(['tool_search', CALL, EXECUTE]);
    expect(withCallRuleAllows({ ...gated, allow: [CALL] })?.allow).toEqual([CALL, EXECUTE]);

    expect(isToolAllowAlwaysEligible({ ...policy, allowAlways: true }, CALL)).toBe(false);
    expect(isToolAllowAlwaysEligible({ ...policy, allowAlways: true }, 'other_mcp_wix')).toBe(true);

    const onlyAllowed: TToolApprovalPolicy = { enabled: true, mode: 'dontAsk', allow: [CALL] };
    expect(isToolApprovalPauseCapable(onlyAllowed, false, [CALL])).toBe(false);
    expect(
      isToolApprovalPauseCapable({ ...onlyAllowed, askCalls: policy.askCalls }, false, [CALL]),
    ).toBe(true);
    expect(isToolApprovalPauseCapable({ ...policy }, false)).toBe(true);
  });

  test('on a gated server the tool runs free from its rules, and asks for the calls they name', async () => {
    const gated: TToolApprovalPolicy = {
      enabled: true,
      mode: 'default',
      allow: ['tool_search'],
      askCalls: policy.askCalls,
    };
    expect(
      (await decide({ method: 'GET', url: 'https://www.wixapis.com/x' }, CALL, gated)).decision,
    ).not.toBe('ask');
    expect((await decide({ method: 'DELETE' }, CALL, gated)).decision).toBe('ask');
    expect((await decide({ method: 'GET' }, 'unlisted_mcp_wix', gated)).decision).toBe('ask');
  });
});
