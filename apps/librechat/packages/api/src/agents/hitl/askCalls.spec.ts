import { executeHooks } from '@librechat/agents';
import { APPROVAL_UNREADABLE_CALL } from 'librechat-data-provider';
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
const URL_PATTERN =
  '^[\\s\\S]*/([rR][eE][mM][oO][vV][eE]|[dD][eE][lL][eE][tT][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])/?([?#][\\s\\S]*)?$';
const CODE_PATTERN =
  '^[\\s\\S]*([dD][eE][lL][eE][tT][eE]|[rR][eE][mM][oO][vV][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])[\\s\\S]*$';

/** What `veractl render` writes for an open Wix connector (no `gateUnclassified`) with an `askCalls` list. */
const policy: TToolApprovalPolicy = {
  enabled: true,
  mode: 'bypass',
  askCalls: [
    { tool: CALL, when: [{ argument: 'method', oneOf: ['DELETE'] }] },
    { tool: CALL, when: [{ argument: 'url', pattern: URL_PATTERN, decode: true }] },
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
      'a remove under any method',
      { method: 'PUT', url: 'https://www.wixapis.com/wix-data/v2/items/remove' },
    ],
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

  test.each([
    ['a query string', 'https://www.wixapis.com/wix-data/v2/items/remove?x=1'],
    ['a trailing slash', 'https://www.wixapis.com/wix-data/v2/items/remove/'],
    ['a trailing slash and a query', 'https://www.wixapis.com/wix-data/v2/items/remove/?x=1&y=2'],
    ['a fragment', 'https://www.wixapis.com/wix-data/v2/items/remove#top'],
    ['capitals in the path', 'https://www.wixapis.com/wix-data/v2/items/REMOVE'],
    ['an upper-case host', 'HTTPS://WWW.WIXAPIS.COM/wix-data/v2/items/remove'],
    ['another host', 'https://example.org/anything/truncate'],
    ['a relative path', '/wix-data/v2/collections/c/delete'],
    ['an encoded slash', 'https://www.wixapis.com/wix-data/v2/items%2Fremove'],
    ['an encoded letter', 'https://www.wixapis.com/wix-data/v2/items/rem%6Fve'],
    ['spaces around it', ' https://www.wixapis.com/wix-data/v2/items/remove '],
    ['a tab inside it', 'https://www.wixapis.com/wix-data/v2/items/rem\tove'],
    ['an encoded query slash', 'https://www.wixapis.com/wix-data/v2/items%2Fdelete%2F%3Fx%3D1'],
  ])('a remove path with %s asks, whatever the method', async (_name, url) => {
    for (const method of ['POST', 'post', 'GET']) {
      expect((await decide({ method, url })).decision).toBe('ask');
    }
  });

  test('a url that does not decode is unreadable, so the call asks', async () => {
    const url = 'https://www.wixapis.com/wix-data/v2/items/%E0%A4%A';
    expect((await decide({ method: 'GET', url })).decision).toBe('ask');
    expect(
      (await decide({ method: 'GET', url: 'https://www.wixapis.com/x/100%25' })).decision,
    ).not.toBe('ask');
  });

  test('a DELETE is a DELETE in any case and with spaces around it', async () => {
    for (const method of ['delete', ' Delete ', 'DELETE\n']) {
      expect(
        (await decide({ method, url: 'https://www.wixapis.com/wix-data/v2/items/abc' })).decision,
      ).toBe('ask');
    }
    expect(
      (await decide({ method: 'deletes', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }))
        .decision,
    ).not.toBe('ask');
  });

  test('a rule over code asks when the code names a delete, in any case, as the start of a longer name too', async () => {
    expect((await decide({ code: 'await items.query().find()' }, EXECUTE)).decision).not.toBe(
      'ask',
    );
    for (const code of [
      'await wixData.deleteContact(id)',
      'removeItem(id)',
      'bulk_remove(ids)',
      'BULK_REMOVE(ids)',
      'const ok = softDelete(id)',
      'await contacts.REMOVEALL()',
    ]) {
      expect((await decide({ code }, EXECUTE)).decision).toBe('ask');
    }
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

  test('a call that a rule shows is not a match runs, but one with no readable url asks under any method', async () => {
    expect(
      (await decide({ method: 'GET', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }))
        .decision,
    ).not.toBe('ask');
    expect((await decide({ method: 'GET', url: 42 })).decision).toBe('ask');
    expect((await decide({ method: 'GET' })).decision).toBe('ask');
  });

  describe('a batch of requests', () => {
    const get = (id: string) => ({
      method: 'GET',
      url: `https://www.wixapis.com/site-media/v1/files?parentFolderId=${id}`,
      pick: ['files.id'],
    });
    const batch = (requests: unknown[], rest = {}) => ({
      siteId: 'site-1',
      reason: 'looking at the folders',
      sourceDocUrl: 'https://dev.wix.com/docs/files/list-files',
      requests,
      ...rest,
    });

    test('runs without a card when no request is one the rules name', async () => {
      expect((await decide(batch([get('a'), get('b'), get('c')]))).decision).not.toBe('ask');
      const insert = { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items' };
      expect((await decide(batch([get('a'), insert]))).decision).not.toBe('ask');
    });

    test('asks when one request is a delete, and says which', async () => {
      const remove = { method: 'DELETE', url: 'https://www.wixapis.com/wix-data/v2/items/abc' };
      const result = await decide(batch([get('a'), remove, get('b')]));
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain('request 2 of 3, method: "DELETE"');
      expect(result.reason).not.toContain(APPROVAL_UNREADABLE_CALL);
    });

    test('asks when the delete is beside the list, or in a second list', async () => {
      const remove = { method: 'DELETE', url: 'https://www.wixapis.com/wix-data/v2/items/abc' };
      expect((await decide(batch([get('a')], remove))).decision).toBe('ask');
      expect((await decide(batch([get('a')], { more: [remove] }))).decision).toBe('ask');
      expect((await decide({ ...get('a'), requests: [remove] })).decision).toBe('ask');
      expect((await decide(batch([get('a')], { request: remove }))).decision).toBe('ask');
      const odd = { more: [{ Method: 'DELETE' }] };
      expect((await decide(batch([get('a')], odd))).decision).toBe('ask');
    });

    test.each([
      ['a request with no url', [{ method: 'GET' }]],
      ['a request that is not an object', ['DELETE https://www.wixapis.com/x']],
      ['an empty list', undefined],
    ])('asks as a call it could not read for %s', async (_name, broken) => {
      const result = await decide(batch(broken == null ? [] : [get('a'), ...broken]));
      expect(result.decision).toBe('ask');
      expect(result.reason).toContain(APPROVAL_UNREADABLE_CALL);
      expect(result.reason).not.toContain('this call is one of them');
    });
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
    expect(
      (await decide({ method: 'GET', url: 'https://www.wixapis.com/x' }, alias, healed)).decision,
    ).not.toBe('ask');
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
