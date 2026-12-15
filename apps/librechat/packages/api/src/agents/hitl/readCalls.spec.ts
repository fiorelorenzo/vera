import { executeHooks } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { isToolAllowAlwaysEligible } from './allow';
import { buildHITLRunWiring } from './runtime';
import { healToolApprovalPolicy, isToolApprovalPauseCapable } from './policy';
import { isReadCall, readCallRules } from './readCalls';

const TOOL = 'CallWixSiteAPI_mcp_wix';
const API = 'https://www\\.wixapis\\.com';

/** What `veractl render` writes for a Wix connector that is `gateUnclassified` with a `readCalls` list. */
const policy: TToolApprovalPolicy = {
  enabled: true,
  mode: 'default',
  allow: [TOOL, 'tool_search'],
  readCalls: [
    { tool: TOOL, when: [{ argument: 'method', oneOf: ['GET', 'HEAD'] }] },
    {
      tool: TOOL,
      when: [
        { argument: 'method', oneOf: ['POST'] },
        {
          argument: 'url',
          pattern: `^${API}/(wix-data/v2/items|blog/v3/posts|site-media/v1/files)/(query|search)(\\?[^#]*)?$`,
        },
      ],
    },
  ],
};

async function decide(toolInput: unknown, toolName = TOOL, wired: TToolApprovalPolicy = policy) {
  const wiring = buildHITLRunWiring(wired);
  const result = await executeHooks({
    registry: wiring!.hooks,
    matchQuery: toolName,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'read-calls',
      toolName,
      toolInput: toolInput as Record<string, unknown>,
      toolUseId: 'call-1',
    },
  });
  return result;
}

describe('readCalls: a tool that reads or writes by what the call says', () => {
  test.each([
    ['a GET of anything', { method: 'GET', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    ['a HEAD', { method: 'HEAD', url: 'https://www.wixapis.com/anything' }],
    [
      'a query POST on items',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items/query', body: '{}' },
    ],
    [
      'a query POST with a query string',
      { method: 'POST', url: 'https://www.wixapis.com/blog/v3/posts/query?fieldsets=full' },
    ],
    [
      'a media search POST',
      { method: 'POST', url: 'https://www.wixapis.com/site-media/v1/files/search' },
    ],
  ])('%s runs without a card', async (_name, args) => {
    expect((await decide({ ...args, intent: 'looking something up' })).decision).not.toBe('ask');
  });

  test.each([
    [
      'an insert POST',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items', body: '{}' },
    ],
    ['a PUT', { method: 'PUT', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    ['a DELETE', { method: 'DELETE', url: 'https://www.wixapis.com/wix-data/v2/items/abc' }],
    [
      'a draft publish',
      { method: 'POST', url: 'https://www.wixapis.com/blog/v3/draft-posts/abc/publish' },
    ],
    [
      'a query-looking path on another host',
      { method: 'POST', url: 'https://evil.example/wix-data/v2/items/query' },
    ],
    [
      'a query path with something appended',
      { method: 'POST', url: 'https://www.wixapis.com/wix-data/v2/items/query/../../items' },
    ],
    ['a method in the wrong case', { method: 'get', url: 'https://www.wixapis.com/x' }],
  ])('%s asks, and says why', async (_name, args) => {
    const result = await decide(args);
    expect(result.decision).toBe('ask');
    expect(result.reason).toContain(TOOL);
    expect(result.reason).toContain('not one of them');
  });

  test.each([
    ['no arguments at all', null],
    ['arguments that are not an object', 'GET https://www.wixapis.com/x'],
    ['an array', [{ method: 'GET' }]],
    ['no method', { url: 'https://www.wixapis.com/wix-data/v2/items/query' }],
    ['a method that is not a text', { method: ['GET'] }],
    ['a url that is not a text', { method: 'POST', url: 42 }],
    ['an inherited property', Object.create({ method: 'GET' })],
    [
      'a url longer than a rule reads',
      { method: 'POST', url: `https://www.wixapis.com/${'a'.repeat(5000)}` },
    ],
  ])('malformed arguments (%s) ask', async (_name, args) => {
    expect((await decide(args)).decision).toBe('ask');
  });

  test('a rule whose pattern is not anchored matches nothing, so the call asks', async () => {
    const loose: TToolApprovalPolicy = {
      ...policy,
      readCalls: [
        { tool: TOOL, when: [{ argument: 'url', pattern: 'wix-data/v2/items/query' }] },
        { tool: TOOL, when: [{ argument: 'url', pattern: '^[a' }] },
        { tool: TOOL, when: [{ argument: 'url', pattern: '^https://a\\$' }] },
      ],
    };
    expect(
      (await decide({ method: 'POST', url: 'wix-data/v2/items/query' }, TOOL, loose)).decision,
    ).toBe('ask');
    expect((await decide({ method: 'POST', url: 'https://a$' }, TOOL, loose)).decision).toBe('ask');
  });

  test('a top-level alternation cannot leave one side open', () => {
    const rules = [
      { tool: TOOL, when: [{ argument: 'url', pattern: '^https://a\\.example/q|/other$' }] },
    ];
    expect(isReadCall(rules, { url: 'https://a.example/q' })).toBe(true);
    expect(isReadCall(rules, { url: '/other' })).toBe(true);
    expect(isReadCall(rules, { url: 'https://evil.example/other' })).toBe(false);
    expect(isReadCall(rules, { url: 'x/other' })).toBe(false);
  });

  test('a condition with both or neither of oneOf and pattern is never met', () => {
    const both = [{ tool: TOOL, when: [{ argument: 'method', oneOf: ['GET'], pattern: '^GET$' }] }];
    const neither = [{ tool: TOOL, when: [{ argument: 'method' }] }];
    expect(isReadCall(both, { method: 'GET' })).toBe(false);
    expect(isReadCall(neither, { method: 'GET' })).toBe(false);
  });

  test('another tool of the allow list is untouched, and a tool with no rules is left to the static lists', async () => {
    expect((await decide({ anything: 1 }, 'tool_search')).decision).toBe('allow');
    expect((await decide({ method: 'DELETE' }, 'other_tool_mcp_wix')).decision).toBe('ask');
  });

  test('a call the static policy already asks about still asks, whatever its arguments', async () => {
    const asked: TToolApprovalPolicy = { ...policy, ask: [TOOL] };
    expect(
      (await decide({ method: 'GET', url: 'https://www.wixapis.com/x' }, TOOL, asked)).decision,
    ).toBe('ask');
  });

  test('a rule written for one spelling of a tool reaches the other', async () => {
    const aliases = [{ name: TOOL, aliasName: 'CallWixSiteAPI_mcp_wix-site' }];
    const healed = healToolApprovalPolicy(
      { ...policy, allow: [TOOL, 'CallWixSiteAPI_mcp_wix-site'] },
      aliases,
    )!;
    const alias = 'CallWixSiteAPI_mcp_wix-site';
    expect(readCallRules(healed, alias)).toHaveLength(2);
    expect((await decide({ method: 'GET' }, alias, healed)).decision).not.toBe('ask');
    expect((await decide({ method: 'DELETE' }, alias, healed)).decision).toBe('ask');
  });

  test('the tool cannot be remembered with "Always allow", and the policy can pause for it', () => {
    const remembering: TToolApprovalPolicy = { ...policy, allowAlways: true };
    expect(isToolAllowAlwaysEligible(remembering, TOOL)).toBe(false);
    expect(isToolAllowAlwaysEligible(remembering, 'tool_search')).toBe(true);

    const onlyAllowed: TToolApprovalPolicy = { enabled: true, mode: 'dontAsk', allow: [TOOL] };
    expect(isToolApprovalPauseCapable(onlyAllowed, false, [TOOL])).toBe(false);
    expect(
      isToolApprovalPauseCapable({ ...onlyAllowed, readCalls: policy.readCalls }, false, [TOOL]),
    ).toBe(true);
  });

  test('a policy with no rules registers no extra hook', () => {
    const wiring = buildHITLRunWiring({ enabled: true, mode: 'default', allow: [TOOL] });
    expect(wiring?.hooks.getMatchers('PreToolUse')).toHaveLength(1);
  });
});
