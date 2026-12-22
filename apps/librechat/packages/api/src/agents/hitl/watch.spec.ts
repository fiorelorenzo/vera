import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createToolPolicyHook, executeHooks } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import {
  isToolApprovalPauseCapable,
  mapToolApprovalPolicy,
  matchesToolApprovalPatterns,
  resolveToolApprovalPolicy,
} from './policy';
import { isToolAllowAlwaysEligible } from './allow';
import { buildHITLRunWiring } from './runtime';
import { askCallRules } from './readCalls';
import { toolWatchAsks } from './watch';

/** The table the tenant renderer is held to as well. */
const CASES: { pattern: string; name: string; matches: boolean }[] = JSON.parse(
  readFileSync(
    path.resolve(__dirname, '../../../../../../../src/shared/tool-words.cases.json'),
    'utf8',
  ),
);

const RULES: TToolApprovalPolicy = {
  enabled: true,
  mode: 'bypass',
  ask: ['delete_*_mcp_linear', 'merge_diff_mcp_linear'],
  deny: ['purge_*_mcp_linear'],
  askCalls: [{ tool: 'save_issue_mcp_linear', when: [{ argument: 'state', oneOf: ['Canceled'] }] }],
};

async function decide(policy: TToolApprovalPolicy, toolName: string, toolInput = {}) {
  const wiring = buildHITLRunWiring(resolveToolApprovalPolicy({ endpoint: policy }));
  const result = await executeHooks({
    registry: wiring!.hooks,
    matchQuery: toolName,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'watch',
      toolName,
      toolInput,
      toolUseId: 'call-1',
    },
  });
  return result.decision ?? 'allow';
}

describe('a rule that asks or refuses covers a renamed tool', () => {
  test.each(CASES)('$pattern and $name: $matches', ({ pattern, name, matches }) => {
    expect(matchesToolApprovalPatterns([`${pattern}_mcp_linear`], `${name}_mcp_linear`)).toBe(
      matches,
    );
  });

  test('a grant is matched only as written, and another server is never matched', () => {
    expect(matchesToolApprovalPatterns(['get_*_mcp_linear'], 'GetIssue_mcp_linear', true)).toBe(
      false,
    );
    expect(matchesToolApprovalPatterns(['delete_*_mcp_linear'], 'DeleteIssue_mcp_github')).toBe(
      false,
    );
  });

  test.each([
    ['DeleteIssue_mcp_linear', 'ask'],
    ['MergeDiff_mcp_linear', 'ask'],
    ['PurgeTeam_mcp_linear', 'deny'],
    ['CreateIssue_mcp_linear', 'allow'],
  ])('the run decides %s: %s', async (toolName, decision) => {
    expect(await decide(RULES, toolName)).toBe(decision);
    const sdk = await createToolPolicyHook(mapToolApprovalPolicy(RULES, toolName) ?? {})(
      {
        hook_event_name: 'PreToolUse',
        runId: 'watch',
        toolName,
        toolInput: {},
        toolUseId: 'call-1',
      },
      new AbortController().signal,
    );
    expect(sdk.decision).toBe(decision);
  });

  test('an askCalls rule follows the renamed tool', async () => {
    expect(askCallRules(RULES, 'SaveIssue_mcp_linear')).toHaveLength(1);
    expect(await decide(RULES, 'SaveIssue_mcp_linear', { state: 'Canceled' })).toBe('ask');
    expect(await decide(RULES, 'SaveIssue_mcp_linear', { state: 'Done' })).toBe('allow');
  });
});

describe('the tools nobody has looked at', () => {
  let dir: string;
  let file: string;
  const write = (entry: object) =>
    writeFileSync(file, JSON.stringify({ version: 1, servers: { linear: entry } }));
  const policy = (): TToolApprovalPolicy => ({ ...RULES, allowAlways: true, watch: file });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tool-watch-'));
    file = path.join(dir, 'tool-watch.json');
    write({
      known: ['create_issue', 'delete_issue'],
      reads: ['search_issues'],
      hold: false,
      classified: { ask: ['delete_*'], read: ['get_*'] },
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('a tool added or renamed since the last look asks at its first call', async () => {
    expect(await decide(policy(), 'RemoveIssue_mcp_linear')).toBe('ask');
    expect(await decide(policy(), 'create_issue_mcp_linear')).toBe('allow');
    expect(await decide(policy(), 'CreateIssue_mcp_linear')).toBe('allow');
    expect(await decide(policy(), 'linear_create_issue_mcp_linear')).toBe('allow');
    expect(toolWatchAsks(policy(), 'search_issues_mcp_linear')).toBe(false);
    expect(toolWatchAsks(policy(), 'get_new_thing_mcp_linear')).toBe(false);
    expect(toolWatchAsks(policy(), 'RemoveIssue_mcp_github')).toBe(false);
  });

  test('a held server asks for every tool nobody sorted, and the file is read again when it changes', async () => {
    expect(await decide(policy(), 'create_issue_mcp_linear')).toBe('allow');
    write({
      known: ['create_issue'],
      reads: [],
      hold: true,
      classified: { ask: ['delete_*'], read: ['get_*'] },
    });
    expect(await decide(policy(), 'create_issue_mcp_linear')).toBe('ask');
    expect(toolWatchAsks(policy(), 'get_issue_mcp_linear')).toBe(false);
  });

  test('a tool that asks because nobody looked is never remembered, and may pause a run', () => {
    expect(isToolAllowAlwaysEligible(policy(), 'RemoveIssue_mcp_linear')).toBe(false);
    expect(isToolAllowAlwaysEligible(policy(), 'create_issue_mcp_linear')).toBe(true);
    expect(isToolApprovalPauseCapable(policy(), false, ['RemoveIssue_mcp_linear'])).toBe(true);
  });

  test('with no file nothing changes', async () => {
    rmSync(file);
    const absent: TToolApprovalPolicy = { ...RULES, watch: path.join(dir, 'none.json') };
    expect(await decide(absent, 'RemoveIssue_mcp_linear')).toBe('allow');
  });
});
